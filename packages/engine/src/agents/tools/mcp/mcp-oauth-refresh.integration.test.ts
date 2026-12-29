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
import { clearMcpSharedTokens, getMcpSharedTokens } from "../../../instances/mcp-servers.store.js";
import { getPrincipalSecret, setPrincipalSecret } from "../../../conversations/principal-secrets.store.js";
import { conversationRefreshClaimKey, sharedMcpRefreshClaimKey } from "../../../server/oauth/refresh-claim.js";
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
function renew(account: McpVaultOAuthProvider, refreshFetch: typeof mcpRefreshFetch = mcpRefreshFetch): Promise<string> {
  return auth(account, { serverUrl: SERVER_URL, fetchFn: refreshFetch(account, fakeNetwork) });
}

/** A second copy of the refreshing fetch: its own in-process single flight. */
const otherProcess = "./mcp-oauth-refresh.js?process=b";
const { mcpRefreshFetch: otherProcessRefreshFetch } = (await import(/* @vite-ignore */ otherProcess)) as typeof import("./mcp-oauth-refresh.js");


/** Until a session waits on a row lock of instance_mcp_servers: the clear has reached the server row. */
async function untilServerRowLockWaited(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await queryClient<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.wait_event_type = 'Lock' AND a.query ILIKE '%instance_mcp_servers%'`;
    if ((row?.n ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("the clear never waited on the server row");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
    await queryClient`DELETE FROM oauth_states WHERE conversation_id LIKE ${MARKER + "%"}`;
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

  it("two refreshers of a shared account make one provider call and both get the renewed token", async () => {
    const turn = () =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } });
    const [a, b] = [turn(), turn()];

    expect(await Promise.all([renew(a), renew(b, otherProcessRefreshFetch)])).toEqual(["AUTHORIZED", "AUTHORIZED"]);

    expect(provider.calls).toBe(1);
    expect((await a.tokens())?.access_token).toBe("at-2");
    expect(JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!).refresh_token).toBe(provider.currentRefresh);
  });

  const conversationAccount = () =>
    new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config, baseUrl: "http://localhost:4000" });
  const storedConversationTokens = async () => {
    const row = await getPrincipalSecret(CONVERSATION, `mcp_${SERVER}_tokens`);
    return row ? (JSON.parse(row.value) as OAuthTokens) : undefined;
  };

  it("removes a conversation's tokens when their refresh is refused, and offers the connect link", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    provider.currentRefresh = "rt-elsewhere";
    const account = conversationAccount();

    expect(await renew(account)).toBe("REDIRECT");

    expect(account.pendingAuthorizeUrl).toContain("https://mcp.example.com/authorize?");
    expect(provider.calls).toBe(1);
    expect(await storedConversationTokens()).toBeUndefined();
  });

  it("keeps tokens another process stored while the refused refresh was running", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const release = holdProvider();
    const refreshing = renew(conversationAccount());
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    await conversationAccount().saveTokens(storedTokens(9));
    provider.currentRefresh = "rt-9"; // the refresh token the running call sent is now refused
    release();

    // Not asked to connect again: the stored tokens are renewed instead.
    expect(await refreshing).toBe("AUTHORIZED");
    expect((await storedConversationTokens())?.refresh_token).toBe(provider.currentRefresh);
  });

  it("removes only the tokens that were refused, and none while a refresh holds the account's claim", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(2)));
    const refuse = (n: number) => conversationAccount().invalidateCredentials("tokens", { tokens: storedTokens(n) });
    await refuse(1);
    expect((await storedConversationTokens())?.refresh_token).toBe("rt-2");

    const claimKey = conversationRefreshClaimKey(CONVERSATION, `mcp_${SERVER}_tokens`);
    await queryClient`
      INSERT INTO oauth_refresh_claims (key, holder, expires_at)
      VALUES (${claimKey}, gen_random_uuid(), now() + interval '15 seconds')`;
    try {
      await refuse(2);
      expect((await storedConversationTokens())?.refresh_token).toBe("rt-2");
    } finally {
      await queryClient`DELETE FROM oauth_refresh_claims WHERE key = ${claimKey}`;
    }

    await refuse(2);
    expect(await storedConversationTokens()).toBeUndefined();
  });

  it.each([
    ["a 503", async () => new Response("unavailable", { status: 503 })],
    ["a network error", async (): Promise<Response> => { throw new TypeError("fetch failed"); }],
    ["a timeout", async (): Promise<Response> => { throw new DOMException("timed out", "TimeoutError"); }],
  ])("keeps a conversation's tokens when their refresh ends in %s", async (_label, tokenAnswer) => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const account = conversationAccount();
    const network: typeof fetch = async (input, init) =>
      String(input) === TOKEN_ENDPOINT ? tokenAnswer() : fakeNetwork(input, init);

    await auth(account, { serverUrl: SERVER_URL, fetchFn: mcpRefreshFetch(account, network) });

    expect((await storedConversationTokens())?.refresh_token).toBe("rt-1");
  });

  it("a delayed save by the SDK of a refresh's answer never puts back a refresh token a later refresh rotated", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    const first = conversationAccount();
    // The SDK saves the first refresh's answer late, after the refresh itself saved it.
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
    const refreshing = renew(conversationAccount());
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // the refresh waits on the provider

    // What the OAuth callback's `auth()` ends with: saving the new grant, at once.
    await conversationAccount().saveTokens(storedTokens(9));
    expect((await storedConversationTokens())?.access_token).toBe("at-9");
    release();

    // The provider renewed the old grant, but the refresh's late save writes nothing.
    expect(await refreshing).toBe("AUTHORIZED");
    expect(provider.issued).toBe(2);
    expect((await storedConversationTokens())?.access_token).toBe("at-9");
    expect((await storedConversationTokens())?.refresh_token).toBe("rt-9");
  });

  it("keeps a shared account's reconnection, and its disconnect, against a refresh still running", async () => {
    const shared = (mode: ConstructorParameters<typeof McpSharedOAuthProvider>[0]["mode"] = { kind: "turn" }) =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode });

    let release = holdProvider();
    let refreshing = renew(shared()).catch(() => undefined);
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    // The reconnection saves while the refresh waits on the provider, without waiting for it.
    await shared({ kind: "callback", actorUserId: null, codeVerifier: "v" }).saveTokens(storedTokens(9));
    release();
    await refreshing;
    expect(provider.issued).toBe(2);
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
    expect(await clearMcpSharedTokens(instanceId, SERVER)).toBe(true);
    release();
    await refreshing;

    expect(provider.issued).toBe(2);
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

  it("a delayed invalidation does not clear a shared account another refresh is renewing", async () => {
    const shared = () =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } });
    const release = holdProvider();
    const renewing = renew(shared());
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // holds the claim, at the provider

    // An earlier refresh of the same pair (stale client credentials) was refused; the SDK clears its tokens late.
    await shared().invalidateCredentials("tokens", { tokens: storedTokens(1) });
    expect(JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!).refresh_token).toBe("rt-1");
    release();

    expect(await renewing).toBe("AUTHORIZED");
    expect(JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!).access_token).toBe("at-2");
    // With no refresh running, the same invalidation clears what it refused.
    expect(await clearMcpSharedTokens(instanceId, SERVER, { access_token: "at-2", refresh_token: "rt-2" })).toBe(true);
  });

  it("a refresh that starts while an invalidation is clearing the account waits for it and calls no provider", async () => {
    // Hold the server row so the invalidation's clear blocks after its check, as a slow commit would.
    let releaseRow!: () => void;
    const rowHeld = new Promise<void>((resolve) => (releaseRow = resolve));
    let rowLocked!: () => void;
    const locked = new Promise<void>((resolve) => (rowLocked = resolve));
    const holder = queryClient.begin(async (tx) => {
      await tx`SELECT 1 FROM instance_mcp_servers WHERE instance_id = ${instanceId} AND slug = ${SERVER} FOR UPDATE`;
      rowLocked();
      await rowHeld;
    });
    await locked;
    const clearing = clearMcpSharedTokens(instanceId, SERVER, { access_token: "at-1", refresh_token: "rt-1" });
    // The clear has read the pair and waits on the row; a turn now refreshes the same pair.
    await untilServerRowLockWaited();
    const refreshing = renew(
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } }),
    ).catch(() => "FAILED");
    await new Promise((resolve) => setTimeout(resolve, 200));
    releaseRow();
    await holder;

    expect(await clearing).toBe(true);
    await refreshing;
    expect(provider.calls).toBe(0);
    expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
  });

  it("an invalidation blocked on the server row keeps the claim, so no refresh can take it over meanwhile", async () => {
    const claimKey = sharedMcpRefreshClaimKey(instanceId, SERVER);
    let releaseRow!: () => void;
    const rowHeld = new Promise<void>((resolve) => (releaseRow = resolve));
    let rowLocked!: () => void;
    const locked = new Promise<void>((resolve) => (rowLocked = resolve));
    const rowHolder = queryClient.begin(async (tx) => {
      await tx`SELECT 1 FROM instance_mcp_servers WHERE instance_id = ${instanceId} AND slug = ${SERVER} FOR UPDATE`;
      rowLocked();
      await rowHeld;
    });
    await locked;
    const clearing = clearMcpSharedTokens(instanceId, SERVER, { access_token: "at-1", refresh_token: "rt-1" });
    try {
      // The clear holds the claim and now waits on the server row.
      await untilServerRowLockWaited();

      // Another caller takes the claim over as if it had expired: it must wait for the clear to commit.
      const takeover = queryClient.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '300ms'`;
        await tx`
          INSERT INTO oauth_refresh_claims (key, holder, expires_at) VALUES (${claimKey}, gen_random_uuid(), now() + interval '15 seconds')
          ON CONFLICT (key) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at`;
      });
      await expect(takeover).rejects.toThrow(/lock timeout/);
    } finally {
      releaseRow();
      await rowHolder;
    }
    expect(await clearing).toBe(true);
    expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
    // The clear's claim went with its commit.
    expect(await queryClient`SELECT 1 FROM oauth_refresh_claims WHERE key = ${claimKey}`).toHaveLength(0);
  });

  it("a disconnect does not wait for a refresh that holds the shared account's claim", async () => {
    // Another caller holds the account's claim and waits on the provider.
    await queryClient`
      INSERT INTO oauth_refresh_claims (key, holder, expires_at)
      VALUES (${sharedMcpRefreshClaimKey(instanceId, SERVER)}, gen_random_uuid(), now() + interval '15 seconds')`;
    try {
      const startedAt = Date.now();
      expect(await clearMcpSharedTokens(instanceId, SERVER)).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
    } finally {
      await queryClient`DELETE FROM oauth_refresh_claims WHERE key = ${sharedMcpRefreshClaimKey(instanceId, SERVER)}`;
    }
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
