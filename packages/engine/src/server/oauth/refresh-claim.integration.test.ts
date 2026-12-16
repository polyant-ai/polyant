// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The OAuth refresh claim on a real database: what a refresh holds while the
 * provider answers, and what two callers do with one expired token.
 *
 * The pool of this file has ONE connection, so a refresh that kept a connection
 * while it waited on the provider would block every other query of the process.
 * A second refresher is a second copy of the refreshing module (its own
 * in-memory single flight) over the same database. Self-skips without a
 * database; CI_REQUIRE_DB makes an absent database a failure there.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.POSTGRES_POOL_MAX = "1";
});

import { sql } from "drizzle-orm";
import type { OAuthTokens } from "@ai-sdk/mcp";
import { db, queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { getPrincipalSecret, setPrincipalSecret } from "../../conversations/principal-secrets.store.js";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";
import { McpVaultOAuthProvider } from "../../agents/tools/mcp/mcp-oauth-provider.js";
import { conversationRefreshClaimKey, deleteExpiredRefreshClaims, withRefreshClaim } from "./refresh-claim.js";

// One valid refresh token at a time, rotated unless the provider omits it.
// Hold the response while `gate` is set.
const provider = vi.hoisted(() => ({ calls: 0, currentRefresh: "", issued: 0, gate: null as Promise<void> | null, omitRefresh: false }));

/** The token endpoint refuses a refresh token that has already rotated. */
async function rotate(refreshToken: string): Promise<{ accessToken: string; refreshToken: string } | null> {
  provider.calls += 1;
  if (provider.gate) await provider.gate;
  else await new Promise((resolve) => setTimeout(resolve, 150));
  if (refreshToken !== provider.currentRefresh) return null;
  provider.issued += 1;
  if (!provider.omitRefresh) provider.currentRefresh = `rt-${provider.issued + 1}`;
  return { accessToken: `at-${provider.issued + 1}`, refreshToken: provider.currentRefresh };
}

vi.mock("./oauth-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth-providers.js")>()),
  getOAuthProvider: () => ({ name: "rotating", authorizeUrl: "https://a", tokenUrl: "https://t", scope: "", extraAuthorizeParams: {}, pkce: false }),
  resolveOAuthCredentials: async () => ({ clientId: "cid", clientSecret: "csecret" }),
  refreshAccessToken: async (_p: unknown, _c: unknown, refreshToken: string) => {
    const renewed = await rotate(refreshToken);
    if (!renewed) throw new Error("invalid_grant");
    return { ...renewed, ...(provider.omitRefresh ? { refreshToken: undefined } : {}), expiresIn: 3600 };
  },
}));

type TokenService = typeof import("./oauth-token-service.js");
/** One copy of the token service, and a second one: each with its own single flight. */
const processA: TokenService = await import("./oauth-token-service.js");
const otherProcess = "./oauth-token-service.js?process=b";
const processB = (await import(/* @vite-ignore */ otherProcess)) as TokenService;

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-refresh-claim";
const CONVERSATION = `${MARKER}-conv`;
const SLUG = asInstanceSlug("agent");
const ACCESS_KEY = "rotating_oauth_token";
const CLAIM_KEY = conversationRefreshClaimKey(CONVERSATION, ACCESS_KEY);

/** Hold the provider's answers until the returned function is called. */
function holdProvider(): () => void {
  let release!: () => void;
  provider.gate = new Promise<void>((resolve) => (release = resolve));
  return release;
}

/** A query of this process, which the pool's one connection has to serve within a second. */
async function poolAnswers(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), 1_000)));
  try {
    return await Promise.race([db.execute(sql`select 1`).then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM principal_secrets WHERE scope_key LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM oauth_refresh_claims WHERE key LIKE ${"%" + MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("OAuth refresh claim (integration)", () => {
  beforeEach(async () => {
    await teardown();
    Object.assign(provider, { calls: 0, currentRefresh: "rt-1", issued: 0, gate: null, omitRefresh: false });
    await setPrincipalSecret(CONVERSATION, SLUG, ACCESS_KEY, "at-1", new Date(Date.now() - 1_000));
    await setPrincipalSecret(CONVERSATION, SLUG, "rotating_oauth_refresh", "rt-1", null);
  });
  afterAll(teardown);

  it("a tool token refresh holds no database connection while the provider answers", async () => {
    const release = holdProvider();
    const refreshing = processA.getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1));

    // The pool's only connection is free: the claim is taken and let go before the call.
    expect(await poolAnswers()).toBe(true);
    const [{ claims }] = await queryClient<{ claims: number }[]>`
      SELECT count(*)::int AS claims FROM oauth_refresh_claims WHERE key = ${CLAIM_KEY}`;
    expect(claims).toBe(1);

    release();
    expect(await refreshing).toBe("at-2");
    const [{ left }] = await queryClient<{ left: number }[]>`
      SELECT count(*)::int AS left FROM oauth_refresh_claims WHERE key = ${CLAIM_KEY}`;
    expect(left).toBe(0);
  });

  it("an MCP token refresh holds no database connection while the provider answers", async () => {
    const tokenEndpoint = "https://mcp.example.com/token";
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com/mcp", authorization_server: "https://mcp.example.com/mcp", token_endpoint: tokenEndpoint } as OAuthTokens;
    await setPrincipalSecret(CONVERSATION, SLUG, "mcp_rotating_tokens", JSON.stringify(stored));
    const account = new McpVaultOAuthProvider({
      instanceUuid: asInstanceUuid("00000000-0000-0000-0000-000000000000"),
      instanceSlug: SLUG,
      conversationId: CONVERSATION,
      serverSlug: "rotating",
      config: {} as never,
      baseUrl: "http://localhost:4000",
    });
    const { mcpRefreshFetch } = await import("../../agents/tools/mcp/mcp-oauth-refresh.js");
    const network = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      const renewed = await rotate(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
      return renewed
        ? Response.json({ access_token: renewed.accessToken, token_type: "Bearer", refresh_token: renewed.refreshToken })
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const release = holdProvider();
    const refreshing = mcpRefreshFetch(account, "https://mcp.example.com/mcp", network)(tokenEndpoint, {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt-1" }),
    });
    await vi.waitFor(() => expect(provider.calls).toBe(1));

    expect(await poolAnswers()).toBe(true);

    release();
    expect(await (await refreshing).json()).toMatchObject({ access_token: "at-2", refresh_token: "rt-2" });
    expect(JSON.parse((await getPrincipalSecret(CONVERSATION, "mcp_rotating_tokens"))!.value)).toMatchObject({ access_token: "at-2", refresh_token: "rt-2" });
  });

  it("two refreshers of one account make one provider call and both get the renewed token", async () => {
    const [a, b] = await Promise.all([
      processA.getValidAccessToken(SLUG, CONVERSATION, "rotating"),
      processB.getValidAccessToken(SLUG, CONVERSATION, "rotating"),
    ]);

    expect(provider.calls).toBe(1);
    expect([a, b]).toEqual(["at-2", "at-2"]);
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-2");
  });

  it("takes over the claim a crashed refresh left, once it expires", async () => {
    // A process took the claim and died before saving or releasing it.
    await queryClient`
      INSERT INTO oauth_refresh_claims (key, holder, expires_at)
      VALUES (${CLAIM_KEY}, gen_random_uuid(), now() + interval '1500 milliseconds')`;
    const startedAt = Date.now();

    const refreshing = processA.getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(provider.calls).toBe(0); // still waiting: the claim stands until it expires

    expect(await refreshing).toBe("at-2");
    expect(provider.calls).toBe(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_400);
  });

  it("a holder past its claim's expiry that nobody took over still saves the token it spent", async () => {
    const release = holdProvider();
    const refreshing = processA.getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    // The provider was slow: the claim lapsed, but no other caller took it.
    await queryClient`UPDATE oauth_refresh_claims SET expires_at = now() - interval '1 second' WHERE key = ${CLAIM_KEY}`;
    release();

    expect(await refreshing).toBe("at-2");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-2");
  });

  it("a refresh whose claim was taken over saves nothing, and waits for the new holder's token", async () => {
    const release = holdProvider();
    const refreshing = processA.getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1));
    // The claim lapsed while this refresh waited on the provider, and another caller took it.
    await queryClient`
      UPDATE oauth_refresh_claims SET holder = gen_random_uuid(), expires_at = now() + interval '15 seconds'
      WHERE key = ${CLAIM_KEY}`;
    release();
    await vi.waitFor(() => expect(provider.issued).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Its answer was not saved; it waits while the other claim is live.
    expect((await getPrincipalSecret(CONVERSATION, ACCESS_KEY))?.value).toBe("at-1");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-1");

    // The other caller saves its renewal and releases the claim.
    await setPrincipalSecret(CONVERSATION, SLUG, ACCESS_KEY, "at-other", new Date(Date.now() + 3_600_000));
    await setPrincipalSecret(CONVERSATION, SLUG, "rotating_oauth_refresh", "rt-other", null);
    await queryClient`DELETE FROM oauth_refresh_claims WHERE key = ${CLAIM_KEY}`;

    expect(await refreshing).toBe("at-other");
    expect(provider.calls).toBe(1); // no second provider call from the caller that lost its claim
  });

  it("a caller whose claim was taken over uses a renewal saved between its last read and its liveness check", async () => {
    let lost = false;
    let renewed = false;
    const read = async (): Promise<{ settled: string } | { start: string }> => {
      if (renewed) return { settled: "renewed" };
      if (lost) {
        // This read still finds the old token; right after it, the new holder saves and releases.
        renewed = true;
        await queryClient`DELETE FROM oauth_refresh_claims WHERE key = ${CLAIM_KEY}`;
      }
      return { start: "rt-1" };
    };
    const refresh = async (_spent: string, finish: (save: () => Promise<boolean>) => Promise<boolean>) => {
      // Another caller took the claim over while the provider answered.
      await queryClient`
        UPDATE oauth_refresh_claims SET holder = gen_random_uuid(), expires_at = now() + interval '15 seconds'
        WHERE key = ${CLAIM_KEY}`;
      lost = true;
      return (await finish(async () => true)) ? "saved over the new holder" : "not saved";
    };

    expect(await withRefreshClaim(CLAIM_KEY, read, refresh, () => "connect link")).toBe("renewed");
  });

  it("keeps the refresh token when refreshing the same grant without rotation", async () => {
    provider.omitRefresh = true;

    expect(await processA.getValidAccessToken(SLUG, CONVERSATION, "rotating")).toBe("at-2");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-1");
  });

  it("a reconnect without a refresh token cannot renew with the previous grant", async () => {
    await setPrincipalSecret(CONVERSATION, SLUG, "other:rotating_oauth_refresh", "other-grant");
    await processA.saveConnectedTokens(CONVERSATION, SLUG, "rotating", null, {
      accessToken: "at-reconnected",
      expiresAt: new Date(Date.now() - 1_000),
    });

    expect((await getPrincipalSecret(CONVERSATION, ACCESS_KEY))?.value).toBe("at-reconnected");
    expect(await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh")).toBeUndefined();
    expect((await getPrincipalSecret(CONVERSATION, "other:rotating_oauth_refresh"))?.value).toBe("other-grant");
    expect(await processA.getValidAccessToken(SLUG, CONVERSATION, "rotating")).toBeNull();
    expect(provider.calls).toBe(0);
  });

  it.each([true, false])("a late refresh cannot overwrite an access-only reconnect (omitRefresh=%s)", async (omitRefresh) => {
    provider.omitRefresh = omitRefresh;
    const release = holdProvider();
    const refreshing = processA.getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // rt-1 is being spent
    await processA.saveConnectedTokens(CONVERSATION, SLUG, "rotating", null, {
      accessToken: "at-reconnected",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    release();

    expect(await refreshing).toBe("at-reconnected");
    expect(await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh")).toBeUndefined();
    expect((await getPrincipalSecret(CONVERSATION, ACCESS_KEY))?.value).toBe("at-reconnected");
  });

  it("releases the claim when a read after taking it throws", async () => {
    let reads = 0;
    const read = async (): Promise<{ start: string }> => {
      reads += 1;
      if (reads > 1) throw new Error("connection reset");
      return { start: "rt-1" };
    };

    await expect(withRefreshClaim(CLAIM_KEY, read, async () => "unreached", () => "lost")).rejects.toThrow("connection reset");

    const [{ claims }] = await queryClient<{ claims: number }[]>`
      SELECT count(*)::int AS claims FROM oauth_refresh_claims WHERE key = ${CLAIM_KEY}`;
    expect(claims).toBe(0);
  });

  it("an MCP waiter uses a renewal saved right after its first failed attempt at the claim", async () => {
    const key = "mcp_rotating_tokens";
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" } as OAuthTokens;
    await setPrincipalSecret(CONVERSATION, SLUG, key, JSON.stringify(stored));
    const claimKey = conversationRefreshClaimKey(CONVERSATION, key);
    // Another caller holds the claim, and saves (keeping the refresh token) once this caller tried it.
    await queryClient`
      INSERT INTO oauth_refresh_claims (key, holder, expires_at) VALUES (${claimKey}, gen_random_uuid(), now() + interval '15 seconds')`;
    let attempted = false;
    let saved = false;
    const execute = db.execute.bind(db);
    const spy = vi.spyOn(db, "execute").mockImplementation(((query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const text = (query.queryChunks ?? []).map((c) => c.value?.join("") ?? "").join("");
      if (text.includes("insert into oauth_refresh_claims")) attempted = true;
      return execute(query as never);
    }) as never);
    class Account extends McpVaultOAuthProvider {
      override async readStored() {
        if (attempted && !saved) {
          saved = true;
          await setPrincipalSecret(CONVERSATION, SLUG, key, JSON.stringify({ ...stored, access_token: "at-2" }));
          await queryClient`DELETE FROM oauth_refresh_claims WHERE key = ${claimKey}`;
        }
        return super.readStored();
      }
    }
    const account = new Account({
      instanceUuid: asInstanceUuid("00000000-0000-0000-0000-000000000000"),
      instanceSlug: SLUG,
      conversationId: CONVERSATION,
      serverSlug: "rotating",
      config: {} as never,
      baseUrl: "http://localhost:4000",
    });
    const network = vi.fn(async () => Response.json({ access_token: "at-x", token_type: "Bearer" }));
    const { mcpRefreshFetch } = await import("../../agents/tools/mcp/mcp-oauth-refresh.js");
    try {
      const response = await mcpRefreshFetch(account, "https://mcp.example.com/mcp", network)("https://mcp.example.com/token", {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt-1" }),
      });
      expect(saved).toBe(true);
      expect(network).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({ access_token: "at-2", refresh_token: "rt-1" });
    } finally {
      spy.mockRestore();
    }
  });

  it("the daily housekeeping drops expired claims and keeps live ones", async () => {
    const expired = `${CLAIM_KEY}:expired`;
    const live = `${CLAIM_KEY}:live`;
    await queryClient`
      INSERT INTO oauth_refresh_claims (key, holder, expires_at) VALUES
        (${expired}, gen_random_uuid(), now() - interval '2 hours'),
        (${live}, gen_random_uuid(), now() + interval '1 minute')`;

    await deleteExpiredRefreshClaims();

    // Only this test's rows: another suite's housekeeping may run at the same time.
    const rows = await queryClient<{ key: string }[]>`SELECT key FROM oauth_refresh_claims WHERE key IN (${expired}, ${live})`;
    expect(rows.map((r) => r.key)).toEqual([live]);
  });
});
