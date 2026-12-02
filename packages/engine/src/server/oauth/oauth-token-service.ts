// SPDX-License-Identifier: AGPL-3.0-or-later

// Server-side refresh-aware access-token accessor. Reads the encrypted vault,
// returns a valid access token, and transparently refreshes an expired one using
// the stored refresh token. Lives server-side (NOT on ctx) because refresh needs
// the client_secret (via resolveOAuthCredentials → getSecret) + a vault write —
// neither of which may enter tool/LLM context.

import { createHash } from "node:crypto";
import type { InstanceSlug } from "../../instances/identifiers.js";
import {
  getPrincipalSecret,
  setPrincipalSecrets,
  updatePrincipalSecrets,
  withPrincipalSecretLock,
} from "../../conversations/principal-secrets.store.js";
import {
  getOAuthProvider,
  resolveOAuthCredentials,
  refreshAccessToken,
  oauthTokenStateKey,
  oauthRefreshStateKey,
  type OAuthProviderScope,
} from "./oauth-providers.js";

// Refresh a bit BEFORE expiry so an in-flight call doesn't race the deadline.
const EXPIRY_SKEW_MS = 60_000;

/** True when a token with the given expiry should be refreshed now. A null
 *  expiry means "never expires" (e.g. GitHub) → never refresh. */
export function needsRefresh(expiresAt: Date | null, now: number, skewMs = EXPIRY_SKEW_MS): boolean {
  if (!expiresAt) return false;
  return expiresAt.getTime() - skewMs <= now;
}

/**
 * Refreshes going on in this process, by account and by the credentials the caller
 * uses (hashed): the expired access token it read, saved together with its refresh
 * token so it names the pair being refreshed, and the client id and secret. A
 * caller that finds one joins it and gets its outcome, a token or null, instead of
 * queueing on the database lock: each waiter there holds a pool connection, so a
 * burst on one account could tie up the pool. A caller with other credentials (an
 * older pair, a corrected client secret) runs its own refresh, and a caller arriving
 * once a refresh has settled starts a new one.
 */
const refreshing = new Map<string, Promise<string | null>>();

/**
 * A valid access token for the provider on this conversation, refreshing if
 * needed. Returns null when there is no token, or when a needed refresh is not
 * possible/failed — the caller then surfaces a fresh connect link. `scope` is
 * the provider registry the token belongs to (null: the shared one).
 *
 * Two callers may find the same token expired at once, in one process or in
 * several. A provider that rotates refresh tokens accepts only the first of two
 * refreshes made with the same refresh token, so the refresh runs under a lock
 * on this account: the second caller waits, rereads, and uses the token the
 * first one saved. Callers in one process share one refresh before reaching the
 * lock. The lock covers only the reread, the provider call (bounded by the token
 * endpoint's timeout) and the save; the new access token, its expiry and the
 * rotated refresh token are saved in one transaction. A failed refresh writes
 * nothing, so it never replaces a token another caller saved, and the save only
 * overwrites tokens still stored: credentials deleted while the provider answered
 * (the agent deleted) stay deleted.
 */
export async function getValidAccessToken(
  slug: InstanceSlug,
  conversationId: string,
  providerName: string,
  scope: OAuthProviderScope = null,
): Promise<string | null> {
  const accessKey = oauthTokenStateKey(providerName, scope);
  const access = await getPrincipalSecret(conversationId, accessKey);
  if (!access) return null;
  if (!needsRefresh(access.expiresAt, Date.now())) return access.value;

  const provider = getOAuthProvider(providerName, scope);
  if (!provider) return null;
  const creds = await resolveOAuthCredentials(providerName, slug);
  if (!creds.clientId || !creds.clientSecret) return null;

  const refreshKey = oauthRefreshStateKey(providerName, scope);
  const flightKey = createHash("sha256")
    .update(JSON.stringify([conversationId, accessKey, access.value, creds.clientId, creds.clientSecret]))
    .digest("hex");
  const refreshUnderLock = (): Promise<string | null> =>
    withPrincipalSecretLock(conversationId, accessKey, async (tx) => {
      // Another caller may have renewed the token while this one waited.
      const current = await getPrincipalSecret(conversationId, accessKey, tx);
      if (!current) return null;
      if (!needsRefresh(current.expiresAt, Date.now())) return current.value;

      const stored = await getPrincipalSecret(conversationId, refreshKey, tx);
      if (!stored) return null;

      const res = await refreshAccessToken(provider, creds, stored.value);
      const expiresAt = res.expiresIn ? new Date(Date.now() + res.expiresIn * 1000) : null;
      // Google may omit refresh_token on refresh — only overwrite when present so
      // the original long-lived refresh token isn't clobbered with undefined.
      const written = await updatePrincipalSecrets(conversationId, [
        { key: accessKey, value: res.accessToken, expiresAt },
        ...(res.refreshToken ? [{ key: refreshKey, value: res.refreshToken, expiresAt: null }] : []),
      ], tx);
      return written > 0 ? res.accessToken : null;
    }).catch(() => null);

  const running = refreshing.get(flightKey);
  if (running) return running;
  const flight = refreshUnderLock();
  refreshing.set(flightKey, flight);
  void flight.then(() => {
    if (refreshing.get(flightKey) === flight) refreshing.delete(flightKey);
  });
  return flight;
}

/**
 * Save the tokens a (re)connection just obtained, under the same per-account lock
 * as a refresh: a refresh of the previous grant that is still running finishes
 * first and the new pair is saved after it, or it waits, rereads, and finds the
 * new token valid. The access token and the refresh token are saved in one
 * statement; a grant without a refresh token keeps the stored one, as a refresh does.
 */
export async function saveConnectedTokens(
  conversationId: string,
  slug: InstanceSlug,
  providerName: string,
  scope: OAuthProviderScope,
  tokens: { accessToken: string; refreshToken?: string; expiresAt: Date | null },
): Promise<void> {
  const accessKey = oauthTokenStateKey(providerName, scope);
  const refreshKey = oauthRefreshStateKey(providerName, scope);
  await withPrincipalSecretLock(conversationId, accessKey, (tx) =>
    setPrincipalSecrets(conversationId, slug, [
      { key: accessKey, value: tokens.accessToken, expiresAt: tokens.expiresAt },
      ...(tokens.refreshToken ? [{ key: refreshKey, value: tokens.refreshToken, expiresAt: null }] : []),
    ], tx),
  );
}
