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

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { auth, type OAuthTokens } from "@ai-sdk/mcp";
import { and, eq } from "drizzle-orm";

import { db, queryClient } from "../../../database/client.js";
import { resolveDatabaseAvailability } from "../../../database/test-db.js";
import { encrypt } from "../../../crypto/index.js";
import { workspaces } from "../../../organizations/organization.schema.js";
import { instances } from "../../../instances/schema.js";
import { instanceMcpServers } from "../../../instances/mcp-servers.schema.js";
import {
  clearMcpSharedTokens,
  getMcpSharedTokens,
  saveMcpSharedTokens,
  withMcpSharedTokensLock,
} from "../../../instances/mcp-servers.store.js";
import { getPrincipalSecret, setPrincipalSecret } from "../../../conversations/principal-secrets.store.js";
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
const provider = { calls: 0, currentRefresh: "rt-1", issued: 1 };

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
    await new Promise((resolve) => setTimeout(resolve, 150));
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
    Object.assign(provider, { calls: 0, currentRefresh: "rt-1", issued: 1 });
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

  it("does not let the SDK's save after a refresh put back tokens a disconnect removed", async () => {
    const account = new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } });
    await account.tokens();
    const response = await mcpRefreshFetch(account, SERVER_URL, fakeNetwork)(TOKEN_ENDPOINT, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt-1" }),
    });
    const answered = (await response.json()) as OAuthTokens;

    // An admin disconnects the account before the SDK saves what the refresh returned.
    await clearMcpSharedTokens(instanceId, SERVER);
    await account.saveTokens({ ...answered, issuer: ISSUER, authorization_server: SERVER_URL, token_endpoint: TOKEN_ENDPOINT } as OAuthTokens);

    expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
  });

  describe("while a refresh waits for the account's lock", () => {
    const sharedTurn = () =>
      new McpSharedOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, serverSlug: SERVER, config, baseUrl: "http://localhost:4000", mode: { kind: "turn" } });
    const refreshWith = (account: McpSharedOAuthProvider) =>
      mcpRefreshFetch(account, SERVER_URL, fakeNetwork)(TOKEN_ENDPOINT, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt-1" }),
      });

    /** Hold the account's lock, start the refresh behind it, and run `change` before letting it through. */
    async function behindTheLock(account: McpSharedOAuthProvider, change: (tx: never) => Promise<unknown>): Promise<Response> {
      let refreshing!: Promise<Response>;
      await withMcpSharedTokensLock(instanceId, SERVER, async (tx) => {
        refreshing = refreshWith(account);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await change(tx as never);
      });
      return refreshing;
    }

    it("answers with the reconnected account's own pair, and the SDK's save keeps it", async () => {
      const account = sharedTurn();
      await account.tokens();
      const reconnected = { access_token: "at-new", token_type: "Bearer", issuer: ISSUER, authorization_server: SERVER_URL, token_endpoint: TOKEN_ENDPOINT };

      const response = await behindTheLock(account, (tx) =>
        saveMcpSharedTokens(instanceId, SERVER, JSON.stringify(reconnected), { by: null }, tx),
      );
      const answered = (await response.json()) as OAuthTokens;
      // What the SDK saves next: the answer completed with the refresh token it sent.
      await account.saveTokens({ refresh_token: "rt-1", ...answered, issuer: ISSUER, authorization_server: SERVER_URL, token_endpoint: TOKEN_ENDPOINT } as OAuthTokens);

      expect(provider.calls).toBe(0);
      expect(answered.access_token).toBe("at-new");
      const stored = JSON.parse((await getMcpSharedTokens(instanceId, SERVER))!) as OAuthTokens;
      expect(stored.access_token).toBe("at-new");
      expect(stored.refresh_token).toBeUndefined();
    });

    it("fails the refresh of an account disconnected meanwhile, without calling the provider", async () => {
      const account = sharedTurn();
      await account.tokens();

      const response = await behindTheLock(account, (tx) =>
        (tx as unknown as typeof db)
          .update(instanceMcpServers)
          .set({ sharedTokens: null })
          .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, SERVER))),
      );

      expect(response.ok).toBe(false);
      expect(provider.calls).toBe(0);
      expect(await getMcpSharedTokens(instanceId, SERVER)).toBeNull();
    });
  });

  it("writes nothing when the provider refuses the refresh", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, `mcp_${SERVER}_tokens`, JSON.stringify(storedTokens(1)));
    provider.currentRefresh = "rt-elsewhere";
    const account = new McpVaultOAuthProvider({ instanceUuid: instanceId, instanceSlug: SLUG, conversationId: CONVERSATION, serverSlug: SERVER, config, baseUrl: "http://localhost:4000" });

    await renew(account).catch(() => undefined);

    expect(JSON.parse((await getPrincipalSecret(CONVERSATION, `mcp_${SERVER}_tokens`))!.value).refresh_token).toBe("rt-1");
  });
});
