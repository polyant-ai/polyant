// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { db, type DbTransaction } from "../database/client.js";
import { createLogger } from "../utils/create-logger.js";
import { errMsg } from "../utils/error.js";

const log = createLogger();

/**
 * How long a lease outlives its last renewal. The holder renews at a quarter of it,
 * so a live holder loses its lease only when it cannot reach the database for the
 * whole span; a dead one frees its work within it.
 */
export const WORK_LEASE_TTL_MS = 5 * 60_000;

/** A lease being kept alive: `signal` aborts when it is lost; `stop` ends the renewals. */
export interface LeaseHold {
  readonly signal: AbortSignal;
  stop(): void;
}

/**
 * Renew a lease every quarter of `ttlMs` until `stop` is called, so a live holder
 * keeps it and a dead one loses it within `ttlMs`. The one renewal loop for every
 * lease the engine holds. The lease is lost, and `signal` aborts, when `renew`
 * resolves false (the lease expired or was taken) or when no renewal was confirmed
 * for a whole `ttlMs` since the last one (or since `acquiredAt`): past that the
 * database may already have handed the work to another process. A renewal that
 * throws is logged and the next one tried. The holder passes `signal` into its work
 * and writes nothing once it has aborted.
 */
export function keepLeaseAlive(
  ttlMs: number,
  renew: () => Promise<boolean>,
  logs: { scope: string; onLost: string; onError: (err: unknown) => string },
  acquiredAt: number = Date.now(),
): LeaseHold {
  const controller = new AbortController();
  let confirmedAt = acquiredAt;
  const lose = (why: string) => {
    if (controller.signal.aborted) return;
    log.warn(logs.scope, `${logs.onLost} (${why})`);
    controller.abort(new Error(`${logs.onLost} (${why})`));
  };
  const heartbeat = setInterval(() => {
    if (controller.signal.aborted) return;
    if (Date.now() - confirmedAt >= ttlMs) return lose("no renewal confirmed for a whole lease");
    const sentAt = Date.now();
    renew()
      .then((held) => {
        if (held) confirmedAt = Math.max(confirmedAt, sentAt);
        else lose("renewal refused");
      })
      .catch((err) => log.warn(logs.scope, logs.onError(err)));
  }, ttlMs / 4);
  heartbeat.unref();
  return {
    signal: controller.signal,
    stop: () => {
      clearInterval(heartbeat);
      // Stopped by its holder: anything still listening is done with the lease too.
      if (!controller.signal.aborted) controller.abort(new Error("lease released"));
    },
  };
}

/**
 * Take the lease on `key` when nobody holds a live one and, for a periodic job
 * (`everyMs`), when its last completed run is at least that old. Returns the token
 * that owns the lease, or null. Every time is read from the database clock, so
 * replicas whose clocks disagree still agree on who holds what.
 */
export async function acquireLease(key: string, opts: { everyMs?: number } = {}): Promise<string | null> {
  const owner = randomUUID();
  const rows = await db.execute<{ key: string }>(sql`
    INSERT INTO work_leases (key, owner, expires_at)
    VALUES (${key}, ${owner}, now() + ${WORK_LEASE_TTL_MS} * interval '1 millisecond')
    ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
    WHERE (work_leases.expires_at IS NULL OR work_leases.expires_at <= now())
      AND (${opts.everyMs ?? null}::bigint IS NULL OR work_leases.last_done_at IS NULL
        OR work_leases.last_done_at <= now() - ${opts.everyMs ?? null}::bigint * interval '1 millisecond')
    RETURNING key
  `);
  return rows.length > 0 ? owner : null;
}

/**
 * Lock the row of the lease `owner` holds on `key`, inside `tx`, and say whether it is
 * still live by the database clock read once the lock is held. `clock_timestamp()`,
 * not `now()`: `now()` is the time the transaction started, before any wait for the
 * lock, so a lease that expired during that wait would still read as live.
 */
async function lockLiveLease(tx: DbTransaction, key: string, owner: string): Promise<boolean | null> {
  const locked = await tx.execute<{ key: string }>(sql`
    SELECT key FROM work_leases WHERE key = ${key} AND owner = ${owner} FOR UPDATE`);
  if (locked.length === 0) return null;
  const [state] = await tx.execute<{ live: boolean }>(sql`
    SELECT coalesce(expires_at > clock_timestamp(), false) AS live FROM work_leases WHERE key = ${key}`);
  return state.live;
}

/**
 * Extend a lease `owner` holds by `ttlMs`. False when it was lost: it expired (taken
 * or not: an expired lease is never extended, since another process may already have
 * acted on its expiry), or it was taken. Expiry is judged after the row lock is held
 * (`lockLiveLease`). A lease whose holder takes it elsewhere (a scheduled task's run
 * lease is taken with its claim) passes its own TTL.
 */
export async function renewLease(key: string, owner: string, ttlMs = WORK_LEASE_TTL_MS): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT key FROM work_leases WHERE key = ${key} AND owner = ${owner} FOR UPDATE`);
    // One statement judges and extends, with the row already locked: no reader that
    // locks the row (the Room requeue) can see the lease expire between the two.
    const rows = await tx.execute<{ key: string }>(sql`
      UPDATE work_leases SET expires_at = clock_timestamp() + ${ttlMs} * interval '1 millisecond'
      WHERE key = ${key} AND owner = ${owner} AND expires_at > clock_timestamp()
      RETURNING key`);
    return rows.length > 0;
  });
}

/**
 * Free a lease `owner` holds; `done` records a completed run of a periodic job, but
 * only while the lease is still live by the database clock: a run that finished after
 * its lease expired may have been overlapped by another, and is not recorded.
 */
export async function releaseLease(key: string, owner: string, opts: { done?: boolean } = {}): Promise<void> {
  await db.transaction(async (tx) => {
    const live = await lockLiveLease(tx, key, owner);
    if (live === null) return;
    await tx.execute(sql`
      UPDATE work_leases
      SET owner = NULL, expires_at = NULL,
          last_done_at = CASE WHEN ${(opts.done ?? false) && live}::boolean THEN clock_timestamp() ELSE last_done_at END
      WHERE key = ${key}`);
  });
}

/**
 * The SQL condition "`owner` still holds a live lease on `key`", for a write that must
 * not land once the lease was taken: it locks the lease row (`FOR SHARE`), so the
 * process taking the lease waits for the write's transaction and its own writes come
 * after.
 */
export function leaseStillHeld(key: string, owner: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM work_leases
    WHERE key = ${key} AND owner = ${owner} AND expires_at > clock_timestamp()
    FOR SHARE)`;
}

/**
 * Remove the lease `owner` holds on `key`, row and all: for a key per unit of work
 * (one per scheduled task) that would otherwise leave a row behind for every unit.
 */
export async function dropLease(key: string, owner: string): Promise<void> {
  await db.execute(sql`DELETE FROM work_leases WHERE key = ${key} AND owner = ${owner}`);
}

/**
 * Run `body` while holding the lease on `key`, renewing it every quarter of its TTL.
 * Returns false, without running `body`, when the lease is held elsewhere (or, for a
 * periodic job, its interval has not elapsed). `body` gets the lease's owner token and
 * a signal that aborts when the lease is lost (`keepLeaseAlive`); it passes the signal
 * into its work and stops writing once it aborts. A periodic job is recorded as done
 * when `body` settles either way, unless its lease was lost: a failed run waits for
 * the next interval like a good one.
 */
export async function withLease(
  key: string,
  opts: { everyMs?: number },
  body: (owner: string, signal: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const acquiredAt = Date.now();
  const owner = await acquireLease(key, opts);
  if (!owner) return false;
  const hold = keepLeaseAlive(WORK_LEASE_TTL_MS, () => renewLease(key, owner), {
    scope: "work-lease",
    onLost: `lease ${key} lost while its work was still running`,
    onError: (err) => `lease ${key} renewal failed: ${errMsg(err)}`,
  }, acquiredAt);
  try {
    await body(owner, hold.signal);
  } finally {
    const wasLost = hold.signal.aborted;
    hold.stop();
    await releaseLease(key, owner, { done: opts.everyMs !== undefined && !wasLost }).catch((err) =>
      log.warn("work-lease", `lease ${key} release failed, it frees itself on expiry: ${errMsg(err)}`),
    );
  }
  return true;
}
