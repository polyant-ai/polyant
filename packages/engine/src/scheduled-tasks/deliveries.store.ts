// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The deliveries of scheduled runs: one per successful run that owes its outbound
 * target a message, created in the run's completion (claims.store).
 *
 * A delivery is held by whoever holds its lease (`lease_token`, live on the
 * database clock), and every transition checks it under the row lock. Lock
 * order: the delivery's task, then its run, then the delivery, then (to record
 * the message) the contact's conversation; the order of the run's own writes
 * (task, run, then the delivery its completion inserts, then a conversation).
 *
 * The promise, and nothing more: one delivery per run, never sent in full again
 * after an attempt whose outcome is unknown. On a channel that admits each chunk
 * (WhatsApp, Telegram) every chunk is admitted before it leaves, so a lost lease
 * or a failure stops the rest. On any other channel the delivery is admitted once,
 * before the adapter is called, and never retried by the engine: what the channel
 * client does inside that call (Slack's client retries a request on its own) is
 * the channel's. A send that threw before anything was admitted is retried.
 */

import { and, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { db, type DbTransaction } from "../database/client.js";
import {
  scheduledDeliveries,
  scheduledTaskRuns,
  scheduledTasks,
  type DeliveryState,
  type ScheduleConfig,
  type ScheduledDelivery,
} from "./schema.js";
import { racePoint } from "./race-points.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

/** Lines to log once a transaction commits: what it did must not be told if it rolls back. */
const afterCommit = new WeakMap<DbTransaction, string[]>();

/** `db.transaction`, logging what `endDelivery` queued only after the commit. */
async function deliveryTransaction<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const result = await db.transaction(async (tx) => {
    afterCommit.set(tx, lines);
    return work(tx);
  });
  for (const line of lines) log.info("scheduled-delivery", line);
  return result;
}

/** How long a delivery's lease lasts; its holder renews it at a quarter of it. */
export const DELIVERY_LEASE_MS = 60_000;

/** A delivery older than this when it could first be sent is not sent (`stale`). */
export const DELIVERY_STALE_MS = 30 * 60_000;

/** Sends that throw before anything was admitted, before the delivery fails. */
export const DELIVERY_MAX_ATTEMPTS = 3;

/** The wait after the n-th throw (1-based) before the next try. */
const RETRY_DELAYS_MS = [30_000, 120_000];

/** Terminal deliveries (their text and target) are kept this long, then deleted. */
export const DELIVERY_RETENTION_MS = 7 * 24 * 3_600_000;

const TERMINAL: DeliveryState[] = ["recorded", "unknown", "failed", "skipped", "stale"];

const clockPlus = (ms: number) => sql`clock_timestamp() + ${ms} * interval '1 millisecond'`;

/** Create the delivery a completing run owes, inside its transaction. */
export async function insertDelivery(
  tx: DbTransaction,
  values: {
    taskId: string;
    runId: string;
    instanceId: string;
    channel: string;
    target: string;
    text: string;
    deleteTaskAfter: boolean;
    taskSchedule: ScheduleConfig | null;
  },
): Promise<string> {
  const [row] = await tx.insert(scheduledDeliveries).values(values).returning({ id: scheduledDeliveries.id });
  return row.id;
}

/** A delivery held under `token`. */
export interface HeldDelivery {
  delivery: ScheduledDelivery;
  token: string;
}

/**
 * Take the lease of deliveries ready to go on: `pending` (to send) or `sent` (to
 * record), due, and not held by a live lease. `ids` narrows to those deliveries
 * (the completing process takes its own right after the commit).
 */
export async function claimDeliveries(opts: { limit: number; ids?: string[] }): Promise<HeldDelivery[]> {
  if (opts.limit <= 0 || opts.ids?.length === 0) return [];
  const ready = db
    .select({ id: scheduledDeliveries.id })
    .from(scheduledDeliveries)
    .where(and(
      inArray(scheduledDeliveries.state, ["pending", "sent"]),
      lte(scheduledDeliveries.runAfter, sql`clock_timestamp()`),
      or(isNull(scheduledDeliveries.leaseExpiresAt), lt(scheduledDeliveries.leaseExpiresAt, sql`clock_timestamp()`)),
      opts.ids ? inArray(scheduledDeliveries.id, opts.ids) : undefined,
    ))
    .orderBy(scheduledDeliveries.runAfter)
    .limit(opts.limit)
    .for("update", { skipLocked: true });
  // The rows and their token come from the claim's own UPDATE: a second read could
  // see the row after another process took it over, with that process's token.
  const claimed = await db
    .update(scheduledDeliveries)
    .set({ leaseToken: sql`gen_random_uuid()`, leaseExpiresAt: clockPlus(DELIVERY_LEASE_MS) })
    .where(inArray(scheduledDeliveries.id, ready))
    .returning();
  await racePoint("delivery-claim.updated", claimed.map((d) => d.id));
  return claimed.map((delivery) => ({ delivery, token: delivery.leaseToken! }));
}

/** The rows a delivery transition locks, in order, and whether `token` still holds the delivery. */
interface LockedDelivery {
  delivery: ScheduledDelivery;
  /** Absent when the task is gone (the delivery then goes with it). */
  task: typeof scheduledTasks.$inferSelect | undefined;
  held: boolean;
  stale: boolean;
}

/**
 * Lock the delivery's task, then its run, then the delivery, and read the lease
 * and the staleness on the database clock after the locks.
 */
async function lockDelivery(tx: DbTransaction, id: string, token: string | null): Promise<LockedDelivery | null> {
  const [ref] = await tx
    .select({ taskId: scheduledDeliveries.taskId, runId: scheduledDeliveries.runId })
    .from(scheduledDeliveries)
    .where(eq(scheduledDeliveries.id, id));
  if (!ref) return null;
  const [task] = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.id, ref.taskId)).for("update");
  await tx.select({ id: scheduledTaskRuns.id }).from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, ref.runId)).for("update");
  const [delivery] = await tx.select().from(scheduledDeliveries).where(eq(scheduledDeliveries.id, id)).for("update");
  if (!delivery) return null;
  const [state] = await tx.execute<{ held: boolean; stale: boolean }>(sql`
    SELECT
      coalesce(lease_token = ${token}::uuid AND lease_expires_at > clock_timestamp(), false) AS held,
      created_at < clock_timestamp() - ${DELIVERY_STALE_MS} * interval '1 millisecond' AS stale
    FROM scheduled_deliveries WHERE id = ${id}`);
  return { delivery, task, held: state.held, stale: state.stale };
}

/**
 * End a delivery in `state`, in the transaction holding its locks: the outcome is
 * copied onto its run, and a one-shot that waited for it is deleted here, in the
 * same commit, only if it is still the one-shot that ran: no claim on it, its last
 * run this delivery's, no next run, and the schedule it had when the run
 * completed (a one-shot moved to another time since is kept). Its runs go with it
 * (the run log's foreign key cascades, which the previous release relies on), so
 * the outcome is logged here.
 */
async function endDelivery(
  tx: DbTransaction,
  locked: LockedDelivery,
  state: DeliveryState,
  note: string | null,
  /** The note is the engine's own words (no channel error in it): it may go to the log. */
  noteIsOwn = true,
): Promise<void> {
  const { delivery, task } = locked;
  await tx
    .update(scheduledDeliveries)
    .set({ state, error: note, finishedAt: sql`clock_timestamp()`, leaseToken: null, leaseExpiresAt: null })
    .where(eq(scheduledDeliveries.id, delivery.id));
  await tx
    .update(scheduledTaskRuns)
    .set({ deliveryState: state, deliveryNote: note })
    .where(eq(scheduledTaskRuns.id, delivery.runId));
  if (delivery.deleteTaskAfter && task) {
    const deleted = await tx.execute(sql`
      DELETE FROM scheduled_tasks
      WHERE id = ${task.id}
        AND current_run_id IS NULL
        AND last_run_status IS DISTINCT FROM 'running'
        AND last_run_id = ${delivery.runId}::uuid
        AND schedule->>'type' = 'one-shot'
        AND delete_after_run
        AND next_run_at IS NULL
        AND schedule = ${JSON.stringify(delivery.taskSchedule ?? null)}::jsonb
      RETURNING id`);
    // The run and this delivery go with the task: their outcome is told here.
    if (deleted.length > 0) {
      afterCommit.get(tx)?.push(
        `one-shot task ${task.id} deleted after its run ${delivery.runId}; its message ended ${state}` +
          (note && noteIsOwn ? ` (${note})` : ""),
      );
    }
  }
}

/** Why an admission was refused. `ended`: the refusal ended the delivery (disabled, stale). */
export type Admission = "admitted" | "lost" | "ended";

/**
 * Admit a send of the delivery, right before it leaves. Every admission, each
 * chunk's and each retry's included, checks the task under its lock: still there,
 * enabled, and the delivery not stale. Refused before anything left, the delivery
 * ends `skipped` or `stale`; refused mid-send, `unknown` (a prefix may have
 * reached the contact). `perChunk`: the channel admits each chunk, each admission
 * counted. `signal`: the holder's own view of its lease; once it aborted, nothing is
 * admitted, though the row may still show the token held.
 */
export async function admitDelivery(id: string, token: string, perChunk: boolean, signal?: AbortSignal): Promise<Admission> {
  return deliveryTransaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held || !locked.task || signal?.aborted) return "lost";
    const { delivery, task } = locked;
    if (delivery.state !== "pending" && (delivery.state !== "attempting" || !perChunk)) return "lost";
    const refusal = !task.enabled ? "task disabled" : locked.stale ? "older than 30 minutes" : null;
    if (refusal) {
      if (delivery.state === "pending") {
        await endDelivery(tx, locked, task.enabled ? "stale" : "skipped", `${task.enabled ? "stale" : "skipped"}: ${refusal} when it could be sent`);
      } else {
        await endDelivery(tx, locked, "unknown", `unknown: ${refusal} after ${delivery.chunksAttempted} chunk admission(s), the rest not sent`);
      }
      return "ended";
    }
    await tx
      .update(scheduledDeliveries)
      .set({
        state: "attempting",
        ...(perChunk ? { chunksAttempted: sql`${scheduledDeliveries.chunksAttempted} + 1` } : {}),
      })
      .where(eq(scheduledDeliveries.id, id));
    await tx.update(scheduledTaskRuns).set({ deliveryState: "attempting" }).where(eq(scheduledTaskRuns.id, delivery.runId));
    return "admitted";
  });
}

/**
 * The channel took the message. False when the lease was lost meanwhile, in the
 * database or in the holder's own view (`signal`): the delivery then stays
 * `attempting` and ends `unknown` when its lease expires.
 */
export async function markDeliverySent(
  id: string,
  token: string,
  adapterChannelId: string | null,
  signal?: AbortSignal,
): Promise<boolean> {
  return deliveryTransaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held || signal?.aborted || (locked.delivery.state !== "attempting" && locked.delivery.state !== "pending")) return false;
    await tx
      .update(scheduledDeliveries)
      .set({ state: "sent", adapterChannelId })
      .where(eq(scheduledDeliveries.id, id));
    await tx.update(scheduledTaskRuns).set({ deliveryState: "sent" }).where(eq(scheduledTaskRuns.id, locked.delivery.runId));
    return true;
  });
}

/** The record's final check failed: its transaction rolls back, the append with it. */
class RecordRefused extends Error {}

/**
 * Record a sent delivery in the contact's conversation: `write` appends the
 * message inside the transaction that also moves the delivery to `recorded`.
 * State, token and lease are checked under the lock before the write, and again
 * after it, on the database clock: the write may have waited for the
 * conversation's lock past the lease. Either both commit or neither does. False
 * when the lease was lost or the delivery is no longer `sent`.
 */
export async function recordDelivery(
  id: string,
  token: string,
  write: (tx: DbTransaction, delivery: ScheduledDelivery) => Promise<void>,
): Promise<boolean> {
  try {
    return await deliveryTransaction(async (tx) => {
      const locked = await lockDelivery(tx, id, token);
      if (!locked?.held || locked.delivery.state !== "sent") return false;
      await write(tx, locked.delivery);
      await racePoint("record.written", id);
      const [still] = await tx.execute<{ held: boolean }>(sql`
        SELECT coalesce(state = 'sent' AND lease_token = ${token}::uuid AND lease_expires_at > clock_timestamp(), false) AS held
        FROM scheduled_deliveries WHERE id = ${id}`);
      if (!still?.held) throw new RecordRefused();
      await endDelivery(tx, locked, "recorded", null);
      return true;
    });
  } catch (err) {
    if (err instanceof RecordRefused) return false;
    throw err;
  }
}

/**
 * A send threw. `suppressed`: the contact opted out, which the channel decided
 * before sending anything. Nothing admitted yet: retried after a backoff, then
 * `failed`. Something admitted: `unknown`, never sent again.
 */
export async function deliveryThrew(
  id: string,
  token: string,
  error: string,
  suppressed: boolean,
  signal?: AbortSignal,
): Promise<DeliveryState | null> {
  return deliveryTransaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    // A holder that lost its lease records nothing: the expiry sweep decides.
    if (!locked?.held || signal?.aborted) return null;
    const { delivery } = locked;
    if (suppressed && delivery.state !== "sent") {
      await endDelivery(tx, locked, "skipped", "skipped: the contact opted out");
      return "skipped";
    }
    if (delivery.state === "attempting") {
      await endDelivery(tx, locked, "unknown", `unknown: ${error} (after ${delivery.chunksAttempted} chunk admission(s))`, false);
      return "unknown";
    }
    if (delivery.state !== "pending") return null;
    const attempts = delivery.attempts + 1;
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      await tx.update(scheduledDeliveries).set({ attempts }).where(eq(scheduledDeliveries.id, id));
      await endDelivery(tx, locked, "failed", `failed: ${error}`, false);
      return "failed";
    }
    await tx
      .update(scheduledDeliveries)
      .set({
        attempts,
        error,
        runAfter: clockPlus(RETRY_DELAYS_MS[attempts - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]),
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(eq(scheduledDeliveries.id, id));
    return "pending";
  });
}

/** Extend the delivery's lease, checked under its lock on the database clock. */
export async function renewDeliveryLease(id: string, token: string): Promise<boolean> {
  return deliveryTransaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held) return false;
    await tx.update(scheduledDeliveries).set({ leaseExpiresAt: clockPlus(DELIVERY_LEASE_MS) }).where(eq(scheduledDeliveries.id, id));
    return true;
  });
}

/**
 * Deliveries whose send was admitted by a process that stopped holding them: what
 * reached the contact is not known, so they end `unknown` and are never sent
 * again. Each is decided under its locks after reading the lease again.
 */
export async function expireAttempts(): Promise<number> {
  const candidates = await db
    .select({ id: scheduledDeliveries.id })
    .from(scheduledDeliveries)
    .where(and(eq(scheduledDeliveries.state, "attempting"), lt(scheduledDeliveries.leaseExpiresAt, sql`clock_timestamp()`)));
  let ended = 0;
  for (const { id } of candidates) {
    const done = await deliveryTransaction(async (tx) => {
      const locked = await lockDelivery(tx, id, null);
      if (!locked || locked.delivery.state !== "attempting") return false;
      const [expired] = await tx.execute<{ expired: boolean }>(sql`
        SELECT coalesce(lease_expires_at < clock_timestamp(), true) AS expired FROM scheduled_deliveries WHERE id = ${id}`);
      if (!expired?.expired) return false;
      await endDelivery(
        tx,
        locked,
        "unknown",
        `unknown: the send was cut off after ${locked.delivery.chunksAttempted} chunk admission(s)`,
      );
      return true;
    });
    if (done) ended++;
  }
  return ended;
}

/** Delete terminal deliveries (their text and target) past their retention. */
export async function deleteOldDeliveries(): Promise<number> {
  const rows = await db
    .delete(scheduledDeliveries)
    .where(and(
      inArray(scheduledDeliveries.state, TERMINAL),
      lt(scheduledDeliveries.finishedAt, sql`clock_timestamp() - ${DELIVERY_RETENTION_MS} * interval '1 millisecond'`),
    ))
    .returning({ id: scheduledDeliveries.id });
  return rows.length;
}

/** A delivery by id, for tests and diagnostics. */
export async function getDelivery(id: string): Promise<ScheduledDelivery | undefined> {
  const [row] = await db.select().from(scheduledDeliveries).where(eq(scheduledDeliveries.id, id));
  return row;
}
