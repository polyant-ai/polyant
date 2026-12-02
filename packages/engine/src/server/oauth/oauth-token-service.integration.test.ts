// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two callers refreshing one expired OAuth token at the same time, on a real
 * database.
 *
 * A provider that rotates refresh tokens accepts each refresh token once: the
 * second of two concurrent refreshes made with the same one is rejected, and if
 * both got through, the account would keep whichever refresh token was saved
 * last. Only a real database shows whether the lock makes the second caller
 * wait and reuse the first caller's token. Self-skips without one;
 * CI_REQUIRE_DB makes an absent database a failure there.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { getPrincipalSecret, setPrincipalSecret } from "../../conversations/principal-secrets.store.js";
import type { InstanceSlug } from "../../instances/identifiers.js";

// The provider, stubbed: one valid refresh token at a time, rotated on every
// successful refresh, a reused one rejected. Slow enough for two calls to overlap.
const provider = vi.hoisted(() => ({ calls: 0, currentRefresh: "", issued: 0, gate: null as Promise<void> | null }));

vi.mock("./oauth-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth-providers.js")>()),
  getOAuthProvider: () => ({ name: "rotating", authorizeUrl: "https://a", tokenUrl: "https://t", scope: "", extraAuthorizeParams: {}, pkce: false }),
  resolveOAuthCredentials: async () => ({ clientId: "cid", clientSecret: "csecret" }),
  refreshAccessToken: async (_p: unknown, _c: unknown, refreshToken: string) => {
    provider.calls += 1;
    if (provider.gate) await provider.gate;
    else await new Promise((resolve) => setTimeout(resolve, 150));
    if (refreshToken !== provider.currentRefresh) throw new Error("invalid_grant");
    provider.issued += 1;
    provider.currentRefresh = `rt-${provider.issued + 1}`;
    return { accessToken: `at-${provider.issued + 1}`, refreshToken: provider.currentRefresh, expiresIn: 3600 };
  },
}));

const { getValidAccessToken, saveConnectedTokens } = await import("./oauth-token-service.js");

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-oauth-refresh";
const CONVERSATION = `${MARKER}-conv`;
const SLUG = "agent" as InstanceSlug;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM principal_secrets WHERE scope_key LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("OAuth token refresh under concurrency (integration)", () => {
  beforeEach(async () => {
    await teardown();
    Object.assign(provider, { calls: 0, currentRefresh: "rt-1", issued: 0, gate: null });
    await setPrincipalSecret(CONVERSATION, SLUG, "rotating_oauth_token", "at-1", new Date(Date.now() - 1_000));
    await setPrincipalSecret(CONVERSATION, SLUG, "rotating_oauth_refresh", "rt-1", null);
  });
  afterAll(teardown);

  it("refreshes once and gives both callers the renewed token", async () => {
    const [a, b] = await Promise.all([
      getValidAccessToken(SLUG, CONVERSATION, "rotating"),
      getValidAccessToken(SLUG, CONVERSATION, "rotating"),
    ]);

    expect(provider.calls).toBe(1);
    expect(a).toBe("at-2");
    expect(b).toBe("at-2");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe(provider.currentRefresh);
    const access = await getPrincipalSecret(CONVERSATION, "rotating_oauth_token");
    expect(access?.value).toBe("at-2");
    expect(access?.expiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps the stored tokens when the provider rejects the refresh", async () => {
    provider.currentRefresh = "rt-elsewhere";

    expect(await getValidAccessToken(SLUG, CONVERSATION, "rotating")).toBeNull();

    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_token"))?.value).toBe("at-1");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-1");
  });

  it("keeps the tokens of a reconnection that lands while a refresh of the previous grant is running", async () => {
    let finishRefresh!: () => void;
    provider.gate = new Promise<void>((resolve) => (finishRefresh = resolve));
    const refreshing = getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // the refresh holds the account's lock

    const reconnecting = saveConnectedTokens(CONVERSATION, SLUG, "rotating", null, {
      accessToken: "at-reconnected",
      refreshToken: "rt-reconnected",
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    // The reconnection is waiting on the account's lock before the refresh may finish.
    const lockKey = `principal-secret:conversation:${CONVERSATION}:rotating_oauth_token`;
    await vi.waitFor(async () => {
      const [{ waiting }] = await queryClient<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND classid::bigint = (hashtextextended(${lockKey}, 0) >> 32) & 4294967295
          AND objid::bigint = hashtextextended(${lockKey}, 0) & 4294967295`;
      expect(waiting).toBe(1);
    });
    finishRefresh();
    await Promise.all([refreshing, reconnecting]);

    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_token"))?.value).toBe("at-reconnected");
    expect((await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh"))?.value).toBe("rt-reconnected");
  });

  it("does not bring back the credentials of an agent deleted while its refresh was running", async () => {
    let finishRefresh!: () => void;
    provider.gate = new Promise<void>((resolve) => (finishRefresh = resolve));
    const refreshing = getValidAccessToken(SLUG, CONVERSATION, "rotating");
    await vi.waitFor(() => expect(provider.calls).toBe(1)); // the refresh read the credentials

    // What deleting the agent does to its conversations' credentials, committed meanwhile.
    await queryClient`DELETE FROM principal_secrets WHERE instance_id = ${SLUG} AND scope_key = ${CONVERSATION}`;
    finishRefresh();

    expect(await refreshing).toBeNull();
    expect(await getPrincipalSecret(CONVERSATION, "rotating_oauth_token")).toBeUndefined();
    expect(await getPrincipalSecret(CONVERSATION, "rotating_oauth_refresh")).toBeUndefined();
  });
});
