// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * One OAuth token refresh per account across engine processes, without holding a
 * database connection while the provider answers.
 *
 * A provider that rotates refresh tokens accepts each one once, so two processes
 * that find the same token expired must not both send it. A refresh first takes
 * the account's claim, a row in `oauth_refresh_claims`, in one short statement,
 * and lets the connection go. It calls the provider with no connection held, then
 * saves and deletes the claim in one short transaction. A process that finds the
 * claim held polls, a short query at a time, until the stored token changes (the
 * holder saved it) or the claim is free (the holder failed, or crashed and its
 * claim expired), and then takes it itself.
 *
 * The claim only saves provider calls. What keeps the stored tokens right is the
 * save, which writes only while the stored tokens are still the ones the refresh
 * started from: a reconnection, a disconnect or a deletion that lands while the
 * provider answers wins, and the refresh writes nothing.
 */

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db, type DbExecutor, type DbTransaction } from "../../database/client.js";

/** How long a claim stands: above the 10-second token endpoint timeout, so a live holder keeps it. */
export const REFRESH_CLAIM_TTL_MS = 15_000;

/** The claim key of an account stored in a conversation's secrets under `tokenKey`. */
export function conversationRefreshClaimKey(conversationId: string, tokenKey: string): string {
  return JSON.stringify(["conversation", conversationId, tokenKey]);
}

/** The claim key of an MCP server's shared account. */
export function sharedMcpRefreshClaimKey(instanceId: string, serverSlug: string): string {
  return JSON.stringify(["shared", instanceId, serverSlug]);
}

/** What the stored tokens say: settled (renewed meanwhile, or removed), or what a refresh starts from. */
export type RefreshReading<S, T> = { settled: T } | { start: S };

/** First and longest pause between two polls of a caller waiting on another process's claim. */
const FIRST_POLL_MS = 50;
const MAX_POLL_MS = 500;

/**
 * Close a refresh: run `save` and release the claim in one transaction, only
 * while the claim is still this refresh's and live. Resolves to whether `save`
 * wrote; false without running it when the claim expired (another process may
 * be spending the same refresh token now: a save would race it).
 */
export type FinishRefresh = (save: (tx: DbTransaction) => Promise<boolean>) => Promise<boolean>;

/**
 * Run `refresh` for the account `key` once across processes. `read` reads the
 * stored tokens: once before the first attempt at the claim (a caller that only
 * finds tokens saved since then knows another refresh saved them), then after
 * every attempt; it says whether there is still something to refresh. `refresh`
 * gets what `read` started from and a `finish` for its save; the claim is
 * released in any case once taken, whatever throws.
 */
export async function withRefreshClaim<S, T>(
  key: string,
  read: () => Promise<RefreshReading<S, T>>,
  refresh: (start: S, finish: FinishRefresh) => Promise<T>,
): Promise<T> {
  const before = await read();
  if ("settled" in before) return before.settled;
  let pause = FIRST_POLL_MS;
  const holder = randomUUID();
  // Past three claims' worth of waiting, the account is busier than a refresh should keep it.
  const deadline = Date.now() + 3 * REFRESH_CLAIM_TTL_MS;

  for (;;) {
    if (await takeClaim(key, holder)) {
      let released = false;
      const finish: FinishRefresh = async (save) => {
        const saved = await db.transaction(async (tx) => {
          const live = await tx.execute(sql`
            select 1 from oauth_refresh_claims
            where key = ${key} and holder = ${holder} and expires_at > now()
            for update`);
          if (live.length === 0) return false;
          const wrote = await save(tx);
          await releaseClaim(key, holder, tx);
          return wrote;
        });
        released = true;
        return saved;
      };
      try {
        // Read after taking the claim: a holder that saved just before must not be refreshed over.
        const reading = await read();
        if ("settled" in reading) return reading.settled;
        return await refresh(reading.start, finish);
      } finally {
        if (!released) await releaseClaim(key, holder).catch(() => undefined);
      }
    }
    const reading = await read();
    if ("settled" in reading) return reading.settled;
    if (Date.now() >= deadline) throw new Error("OAuth token refresh: the account's refresh claim stayed busy");
    await new Promise((resolve) => setTimeout(resolve, pause));
    pause = Math.min(pause * 2, MAX_POLL_MS);
  }
}

/** Take the account's claim when it is free or expired; true when this holder has it. */
async function takeClaim(key: string, holder: string): Promise<boolean> {
  const rows = await db.execute<{ holder: string }>(sql`
    insert into oauth_refresh_claims as c (key, holder, expires_at)
    values (${key}, ${holder}, now() + ${REFRESH_CLAIM_TTL_MS} * interval '1 millisecond')
    on conflict (key) do update set holder = excluded.holder, expires_at = excluded.expires_at
      where c.expires_at <= now() or c.holder = excluded.holder
    returning holder`);
  return rows.length > 0;
}

async function releaseClaim(key: string, holder: string, executor: DbExecutor = db): Promise<void> {
  await executor.execute(sql`delete from oauth_refresh_claims where key = ${key} and holder = ${holder}`);
}

/** Drop the claims past their expiry, left by refreshes that crashed (daily housekeeping). */
export async function deleteExpiredRefreshClaims(): Promise<number> {
  const result = await db.execute(sql`delete from oauth_refresh_claims where expires_at < now()`);
  return result.count ?? 0;
}
