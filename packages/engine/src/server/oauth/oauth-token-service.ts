// SPDX-License-Identifier: AGPL-3.0-or-later

// Server-side refresh-aware access-token accessor. Reads the encrypted vault,
// returns a valid access token, and transparently refreshes an expired one using
// the stored refresh token. Lives server-side (NOT on ctx) because refresh needs
// the client_secret (via resolveOAuthCredentials → getSecret) + a vault write —
// neither of which may enter tool/LLM context.

import type { InstanceSlug } from "../../instances/identifiers.js";
import {
  getPrincipalSecret,
  getStoredPrincipalSecret,
  setPrincipalSecrets,
  updatePrincipalSecretsIfUnchanged,
} from "../../conversations/principal-secrets.store.js";
import { conversationRefreshClaimKey, withRefreshClaim, type RefreshReading } from "./refresh-claim.js";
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
 * uses: the expired access token it read, saved together with its refresh token so
 * it names the pair being refreshed, and the client id and secret. A caller that
 * finds one joins it and gets its outcome, a token or null, so a burst on one
 * account makes one refresh, and one poller while another process holds the
 * account's claim. A caller with other credentials (an older pair, a corrected
 * client secret) runs its own refresh, and a caller arriving once a refresh has
 * settled starts a new one.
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
 * refreshes made with the same refresh token, so the refresh runs under the
 * account's refresh claim (see `withRefreshClaim`): the second caller waits,
 * holding no database connection, and uses the token the first one saved.
 * Callers in one process share one refresh before reaching the claim. No
 * connection is held while the provider answers (bounded by the token endpoint's
 * timeout). The new access token, its expiry and the rotated refresh token are
 * saved in one transaction, and only while the stored pair is still the one the
 * refresh started from: a failed refresh writes nothing, a reconnection that
 * landed meanwhile is kept, and credentials deleted meanwhile (the agent deleted)
 * stay deleted.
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
  type Pair = { access: { cipher: string }; refresh: { value: string; cipher: string } };
  // What is stored now: a token still valid (renewed by another caller), nothing to refresh, or the pair to refresh.
  const read = async (): Promise<RefreshReading<Pair, string | null>> => {
    const current = await getStoredPrincipalSecret(conversationId, accessKey);
    if (!current) return { settled: null };
    if (!needsRefresh(current.expiresAt, Date.now())) return { settled: current.value };
    const stored = await getStoredPrincipalSecret(conversationId, refreshKey);
    if (!stored) return { settled: null };
    return { start: { access: current, refresh: stored } };
  };
  const refreshClaimed = (): Promise<string | null> =>
    withRefreshClaim(conversationRefreshClaimKey(conversationId, accessKey), read, async (pair, finish) => {
      const res = await refreshAccessToken(provider, creds, pair.refresh.value);
      const expiresAt = res.expiresIn ? new Date(Date.now() + res.expiresIn * 1000) : null;
      // Google may omit refresh_token on refresh — only overwrite when present so
      // the original long-lived refresh token isn't clobbered with undefined.
      const written = await finish((tx) =>
        updatePrincipalSecretsIfUnchanged(
          conversationId,
          [{ key: accessKey, cipher: pair.access.cipher }, { key: refreshKey, cipher: pair.refresh.cipher }],
          [
            { key: accessKey, value: res.accessToken, expiresAt },
            ...(res.refreshToken ? [{ key: refreshKey, value: res.refreshToken, expiresAt: null }] : []),
          ],
          tx,
        ),
      );
      if (written > 0) return res.accessToken;
      // A reconnection (or another process's refresh) saved a pair meanwhile: that one stands.
      const after = await read();
      return "settled" in after ? after.settled : null;
    }).catch(() => null);

  // An in-memory key, deleted when the flight settles: never logged, never stored.
  const flightKey = JSON.stringify([conversationId, accessKey, access.value, creds.clientId, creds.clientSecret]);
  const running = refreshing.get(flightKey);
  if (running) return running;
  const flight = refreshClaimed();
  refreshing.set(flightKey, flight);
  void flight.then(() => {
    if (refreshing.get(flightKey) === flight) refreshing.delete(flightKey);
  });
  return flight;
}

/**
 * Save the tokens a (re)connection just obtained, at once: a refresh of the
 * previous grant still waiting on the provider then finds the pair changed and
 * writes nothing. The access token and the refresh token are saved in one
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
  await setPrincipalSecrets(conversationId, slug, [
    { key: accessKey, value: tokens.accessToken, expiresAt: tokens.expiresAt },
    ...(tokens.refreshToken ? [{ key: refreshKey, value: tokens.refreshToken, expiresAt: null }] : []),
  ]);
}
