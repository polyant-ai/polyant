// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two turns renewing one MCP OAuth account at the same time, through the
 * SDK's own `auth()` and a real database.
 *
 * The provider rotates refresh tokens: each one is accepted once, and the
 * second of two refreshes made with the same one is refused. Both turns must
 * end with the renewed token after a single call to the provider, for a
 * conversation's account and for a server's shared account. Self-skips
 * without a database.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auth, type OAuthTokens } from "@ai-sdk/mcp";
import { and, eq } from "drizzle-orm";

import { db, queryClient } from "../../../database/client.js";
import { resolveDatabaseAvailability } from "../../../database/test-db.js";
import { encrypt } from "../../../crypto/index.js";
import { workspaces } from "../../../organizations/organization.schema.js";
import { instances } from "../../../instances/schema.js";
import { instanceMcpServers } from "../../../instances/mcp-servers.schema.js";
import { clearMcpSharedTokens, getMcpSharedTokens, mcpSharedTokensLockPending } from "../../../instances/mcp-servers.store.js";
import { getPrincipalSecret, principalSecretLockPending, setPrincipalSecret } from "../../../conversations/principal-secrets.store.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../../../instances/identifiers.js";
import { McpVaultOAuthProvider } from "./mcp-oauth-provider.js";
import { McpSharedOAuthProvider } from "./mcp-shared-oauth-provider.js";
import { mcpRefreshFetch } from "./mcp-oauth-refresh.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-mcp-refresh-${Date.now()}`;
const SLUG = asInstanceSlug(MARKER);
const CONVERSATION = `${MARKER}-conv`;
const SERVER = "rotating";
const SERVER_URL = "https://mcp.example.com/mcp";
const ISSUER = SERVER_URL;
const TOKEN_ENDPOINT = "https://mcp.example.com/token";

/** The provider: discovery metadata, and a token endpoint that rotates refresh tokens. */
const provider = { calls: 0, currentRefresh: "rt-1", issued: 1, gate: null as Promise<void> | null };

/** Hold the provider's next answers until the returned function is called. */
function holdProvider(): () => void {
  let release!: () => void;
  provider.gate = new Promise<void>((resolve) => (release = resolve));
  return release;
}

async function fakeNetwork(input: Request | URL | string, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
    return Response.json({
      issuer: ISSUER,
      authorization_endpoint: "https://mcp.example.com/authorize",
      token_endpoint: TOKEN_ENDPOINT,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url.href === TOKEN_ENDPOINT) {
    provider.calls += 1;
    const sent = new URLSearchParams(String(init?.body)).get("refresh_token");
    if (provider.gate) await provider.gate;
    else await new Promise((resolve) => setTimeout(resolve, 150));
    if (sent !== provider.currentRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
    provider.issued += 1;
    provider.currentRefresh = `rt-${provider.issued}`;
    return Response.json({ access_token: `at-${provider.issued}`, token_type: "Bearer", expires_in: 3600, refresh_token: provider.currentRefresh });
  }
  return new Response("not found", { status: 404 });
}

/** Tokens as the SDK stores them: pinned to the authorization server that issued them. */
const storedTokens = (n: number): OAuthTokens => ({
  access_token: `at-${n}`,
  token_type: "Bearer",
  refresh_token: `rt-${n}`,
  issuer: ISSUER,
  authorization_server: SERVER_URL,
  token_endpoint: TOKEN_ENDPOINT,
} as OAuthTokens);

const config = { dcrClient: { client_id: "cid" } } as never;

/** What a turn's transport does on a 401: run the SDK's `auth()` with the refreshing fetch. */
function renew(account: McpVaultOAuthProvider): Promise<string> {
  return auth(account, { serverUrl: SERVER_URL, fetchFn: mcpRefreshFetch(account, SERVER_URL, fakeNetwork) });
}

describe.skipIf(!DB_AVAILABLE)("MCP OAuth refresh under concurrency (integration)", () => {
  let instanceId: InstanceUuid;

  beforeEach(async () => {
    Object.assign(provider, { calls: 0, currentRefresh: "rt-1", issued: 1, gate: null });
    await queryClient`DELETE FROM principal_secrets WHERE scope_key LIKE ${MARKER + "%"}`;
    if (!instanceId) {
      const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
      const [row] = await db.insert(instances).values({ slug: SLUG, name: "itest mcp refresh", workspaceId: ws!.id }).returning({ id: instances.id });
      instanceId = asInstanceUuid(row!.id);
      await db.insert(instanceMcpServers).values({
        instanceId, slug: SERVER, name: "Rotating", url: SERVER_URL, authMode: "oauth", config: encrypt(JSON.stringify(config)),
      });
    }
    await db
      .update(instanceMcpServers)
      .set({ sharedTokens: encrypt(JSON.stringify(storedTokens(1))) })
      .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, SERVER)));
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await queryClient`DELETE FROM principal_secrets WHERE scope_key LIKE ${MARKER + "%"}`;
    if (instanceId) await db.delete(instances).where(eq(instances.id, instanceId));
  });

  it("refreshes a conversation's account once and gives both turns the renewed token", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const turn = () =>
      new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config, baseUrl: "http://localhost:4000" });
    const [a, b] = [turn(), turn()];

    expect(await Promise.all([renew(a), renew(b)])).toEqual(["AUTHORIZED", "AUTHORIZED"]);

    expect(provider.calls).toBe(1);
    expect((await a.tokens())?.access_token).toBe("at-2");
    expect((await b.tokens())?.access_token).toBe("at-2");
    const saved = JSON.parse((await getPrincipalSecret(CONVERSATION, `mcp_${SERVER}_tokens`))!.value) as OAuthTokens;
    expect(saved.refresh_token).toBe(provider.currentRefresh);
    expect((saved as Record<string, unknown>).token_endpoint).toBe(TOKEN_ENDPOINT);
  });

  it("refreshes a server's shared account once and gives both turns the renewed token", async () => {
    const turn = () =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } });

    expect(await Promise.all([renew(turn()), renew(turn())])).toEqual(["AUTHORIZED", "AUTHORIZED"]);

    expect(provider.calls).toBe(1);
    const saved = JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!) as OAuthTokens;
    expect(saved.access_token).toBe("at-2");
    expect(saved.refresh_token).toBe(provider.currentRefresh);
  });

  it("writes nothing when the provider refuses the refresh", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    provider.currentRefresh = "rt-elsewhere";
    const account = new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config, baseUrl: "http://localhost:4000" });

    await renew(account).catch(() => undefined);

    expect(provider.calls).toBeGreaterThan(0); // the refresh was sent, and refused
    expect(JSON.parse((await getPrincipalSecret(CONVERSATION, `mcp_${SERVER}_tokens`))!.value).refresh_token).toBe("rt-1");
  });

  const conversationAccount = () =>
    new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config, baseUrl: "http://localhost:4000" });
  const storedConversationTokens = async () => {
    const row = await getPrincipalSecret(CONVERSATION, `mcp_${SERVER}_tokens`);
    return row ? (JSON.parse(row.value) as OAuthTokens) : undefined;
  };

  it("a delayed save by the SDK of a refresh's answer never puts back a refresh token a later refresh rotated", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const first = conversationAccount();
    // The SDK saves the first refresh's answer late, after the lock is released.
    let releaseSave!: () => void;
    const saveHeld = new Promise<void>((resolve) => (releaseSave = resolve));
    const save = first.saveTokens.bind(first);
    vi.spyOn(first, "saveTokens").mockImplementation(async (tokens) => {
      await saveHeld;
      return save(tokens);
    });

    const firstRenewal = renew(first);
    await vi.waitFor(async () => expect((await storedConversationTokens())?.refresh_token).toBe("rt-2"));
    // A second rotation, by another turn, before the first turn's save lands.
    expect(await renew(conversationAccount())).toBe("AUTHORIZED");
    expect((await storedConversationTokens())?.refresh_token).toBe("rt-3");
    releaseSave();
    expect(await firstRenewal).toBe("AUTHORIZED");

    expect(provider.calls).toBe(2);
    expect((await storedConversationTokens())?.access_token).toBe("at-3");
    expect((await storedConversationTokens())?.refresh_token).toBe("rt-3");
  });

  it("keeps a conversation's reconnection that lands while a refresh of the previous grant is running", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const release = holdProvider();
    const refreshing = renew(conversationAccount()).catch(() => undefined);
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // the refresh holds the account's lock

    // What the OAuth callback's `auth()` ends with: saving the new grant.
    const reconnecting = conversationAccount().saveTokens(storedTokens(9));
    // The reconnection waits for the account's lock, held by the refresh.
    await vi.waitFor(() => expect(principalSecretLockPending(CONVERSATION, `mcp_${SERVER}_tokens`)).toBe(2));
    release();
    await Promise.all([refreshing, reconnecting]);

    expect((await storedConversationTokens())?.access_token).toBe("at-9");
    expect((await storedConversationTokens())?.refresh_token).toBe("rt-9");
  });

  it("keeps a shared account's reconnection, and its disconnect, against a refresh still running", async () => {
    const shared = (mode: ConstructorParameters<typeof McpSharedOAuthProvider>[0]["mode"] = { kind: "turn" }) =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode });

    let release = holdProvider();
    let refreshing = renew(shared()).catch(() => undefined);
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    const reconnecting = shared({ kind: "callback", actorUserId: null, codeVerifier: "v" }).saveTokens(storedTokens(9));
    await vi.waitFor(() => expect(mcpSharedTokensLockPending(instanceId, SERVER)).toBe(2));
    release();
    await Promise.all([refreshing, reconnecting]);
    expect(JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!).refresh_token).toBe("rt-9");

    // Back to the first grant, then a disconnect while its refresh is running.
    await db
      .update(instanceMcpServers)
      .set({ sharedTokens: encrypt(JSON.stringify(storedTokens(1))) })
      .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, SERVER)));
    Object.assign(provider, { calls: 0, currentRefresh: "rt-1", issued: 1 });
    release = holdProvider();
    refreshing = renew(shared()).catch(() => undefined);
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    const disconnecting = clearMcpSharedTokens(instanceId, SERVER);
    await vi.waitFor(() => expect(mcpSharedTokensLockPending(instanceId, SERVER)).toBe(2));
    release();
    await Promise.all([refreshing, disconnecting]);

    expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
  });

  it("does not bring back a conversation's tokens deleted with its agent while their refresh was running", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const account = conversationAccount();
    const release = holdProvider();
    const refreshing = renew(account).catch(() => undefined);
    await vi.waitFor(() => expect(provider.calls).toBe(1));

    // What deleting the agent does to its conversations' credentials, committed meanwhile.
    await queryClient`DELETE FROM principal_secrets WHERE instance_id = ${SLUG} AND scope_key = ${CONVERSATION}`;
    release();
    await refreshing;

    expect(await storedConversationTokens()).toBeUndefined();
  });

  it("puts at most one waiter per shared account in Postgres from this process", async () => {
    // Another process holds the account's lock.
    const lockKey = `mcp-shared-tokens:${instanceId}:${SERVER}`;
    let releaseHolder!: () => void;
    const held = new Promise<void>((resolve) => (releaseHolder = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const holder = queryClient.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))`;
      locked();
      await held;
    });
    await lockTaken;

    const disconnects = [clearMcpSharedTokens(instanceId, SERVER), clearMcpSharedTokens(instanceId, SERVER), clearMcpSharedTokens(instanceId, SERVER)];
    const waitingInPostgres = async () => {
      const [{ waiting }] = await queryClient<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid::bigint = (hashtextextended(${lockKey}, 0) >> 32) & 4294967295
          AND objid::bigint = hashtextextended(${lockKey}, 0) & 4294967295`;
      return waiting;
    };
    await vi.waitFor(async () => expect(await waitingInPostgres()).toBeGreaterThan(0));
    // The three are all started; the two behind the first wait in memory, without a connection.
    expect(mcpSharedTokensLockPending(instanceId, SERVER)).toBe(3);
    expect(await waitingInPostgres()).toBe(1);

    releaseHolder();
    await holder;
    expect(await Promise.all(disconnects)).toEqual([true, false, false]);
  });

  it("pins the refreshed tokens of a conversation stored before the SDK pinned them", async () => {
    const unpinned = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" };
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(unpinned));
    const pinnedConfig = { dcrClient: { client_id: "cid" }, authServerInfo: { issuer: ISSUER, authorizationServerUrl: SERVER_URL, tokenEndpoint: TOKEN_ENDPOINT } } as never;
    const account = new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config: pinnedConfig, baseUrl: "http://localhost:4000" });

    expect(await renew(account)).toBe("AUTHORIZED");

    const saved = (await storedConversationTokens()) as Record<string, unknown>;
    expect(saved.access_token).toBe("at-2");
    expect(saved.authorization_server).toBe(SERVER_URL);
    expect(saved.token_endpoint).toBe(TOKEN_ENDPOINT);
    // The next refresh is checked against that pin, and goes through.
    expect(await renew(account)).toBe("AUTHORIZED");
    expect((await storedConversationTokens())?.access_token).toBe("at-3");
  });
});
