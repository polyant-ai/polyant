// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import type { ExecutionContext } from "@nestjs/common";
import { ThrottlerStorageService, type ThrottlerStorage } from "@nestjs/throttler";
import { sql } from "drizzle-orm";
import { db } from "../database/client.js";

/**
 * Throttle buckets whose count every engine process shares, for the routes where
 * a limit that each process enforces on its own is no limit: the credential
 * routes (a password guessed five times a minute per process is guessed five
 * times a minute times the number of processes). Every other route keeps the
 * throttler's per-process counters, which cost nothing.
 *
 * A route opts in with `@Throttle({ default: { ..., generateKey: sharedThrottleKey } })`:
 * its keys carry {@link SHARED_THROTTLE_PREFIX}, and {@link SharedThrottlerStorage}
 * counts those in Postgres, one upsert per request on that route.
 */
export const SHARED_THROTTLE_PREFIX = "shared:";

/** The throttler's own key, marked as shared. */
export function sharedThrottleKey(context: ExecutionContext, tracker: string, throttlerName: string): string {
  const own = `${context.getClass().name}-${context.getHandler().name}-${throttlerName}-${tracker}`;
  return `${SHARED_THROTTLE_PREFIX}${createHash("sha256").update(own).digest("hex")}`;
}

interface SharedBucket {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

/**
 * Count one hit on a shared bucket, in one statement on the database clock: a
 * fixed window of `ttlMs`, blocked for `blockDurationMs` once the hits pass `limit`.
 * Times come back in seconds, as the throttler reports them.
 */
export async function incrementSharedBucket(
  key: string,
  ttlMs: number,
  limit: number,
  blockDurationMs: number,
): Promise<SharedBucket> {
  const ttl = sql`${ttlMs} * interval '1 millisecond'`;
  const block = sql`${blockDurationMs} * interval '1 millisecond'`;
  const nextHits = sql`CASE WHEN b.window_ends_at <= now() THEN 1 ELSE b.hits + 1 END`;
  const [row] = await db.execute<{ hits: number; ttl_s: number; blocked: boolean; block_s: number | null }>(sql`
    INSERT INTO throttle_buckets AS b (key, hits, window_ends_at, blocked_until)
    VALUES (${key}, 1, now() + ${ttl}, CASE WHEN 1 > ${limit}::int THEN now() + ${block} END)
    ON CONFLICT (key) DO UPDATE SET
      hits = ${nextHits},
      window_ends_at = CASE WHEN b.window_ends_at <= now() THEN now() + ${ttl} ELSE b.window_ends_at END,
      blocked_until = CASE
        WHEN b.blocked_until > now() THEN b.blocked_until
        WHEN ${nextHits} > ${limit}::int THEN now() + ${block}
        ELSE NULL
      END
    RETURNING hits,
      ceil(extract(epoch FROM window_ends_at - now()))::int AS ttl_s,
      coalesce(blocked_until > now(), false) AS blocked,
      ceil(extract(epoch FROM blocked_until - now()))::int AS block_s
  `);
  return {
    totalHits: row!.hits,
    timeToExpire: Math.max(0, row!.ttl_s),
    isBlocked: row!.blocked,
    timeToBlockExpire: row!.blocked ? Math.max(0, row!.block_s ?? 0) : 0,
  };
}

/** The throttler's storage: shared keys in Postgres, every other key in this process. */
export class SharedThrottlerStorage implements ThrottlerStorage {
  constructor(private readonly local: ThrottlerStorage = new ThrottlerStorageService()) {}

  increment(key: string, ttl: number, limit: number, blockDuration: number, throttlerName: string) {
    if (key.startsWith(SHARED_THROTTLE_PREFIX)) return incrementSharedBucket(key, ttl, limit, blockDuration);
    return this.local.increment(key, ttl, limit, blockDuration, throttlerName);
  }
}
