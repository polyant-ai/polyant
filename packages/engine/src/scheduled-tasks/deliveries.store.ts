// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The deliveries of scheduled runs: one per successful run that owes its outbound
 * target a message, created in the run's completion (claims.store).
 *
 * A delivery is held by whoever holds its lease (`lease_token`, live on the
 * database clock), and every transition checks it under the row lock. Lock
 * order: the delivery's task, then the delivery, then its run, then (to record
 * the message) the contact's conversation; the same order as the run's own
 * writes (task, run, conversation), so the two never wait on each other in a
 * cycle.
 *
 * The promise, and nothing more: one delivery per run, never sent in full again
 * after an attempt whose outcome is unknown. On a channel that admits each chunk
 * (WhatsApp, Telegram) every chunk is admitted before it leaves, so a lost lease
 * or a failure stops the rest. On any other channel the delivery is admitted once,
 * before the adapter is called, and never retried by the engine: what the channel
 * client does inside that call (Slack's client retries a request on its own) is
 * the channel's. A send that threw before anything was admitted is retried.
 */

import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db, type DbTransaction } from "../database/client.js";
import { scheduledDeliveries, scheduledTaskRuns, scheduledTasks, type DeliveryState, type ScheduledDelivery } from "./schema.js";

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
  const only = opts.ids ? sql`AND id IN (${sql.join(opts.ids.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``;
  const rows = await db.execute<{ id: string }>(sql`
    UPDATE scheduled_deliveries
    SET lease_token = gen_random_uuid(), lease_expires_at = ${clockPlus(DELIVERY_LEASE_MS)}
    WHERE id IN (
      SELECT id FROM scheduled_deliveries
      WHERE state IN ('pending', 'sent') AND run_after <= clock_timestamp()
        AND (lease_expires_at IS NULL OR lease_expires_at < clock_timestamp()) ${only}
      ORDER BY run_after
      LIMIT ${opts.limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  if (rows.length === 0) return [];
  const found = await db
    .select()
    .from(scheduledDeliveries)
    .where(inArray(scheduledDeliveries.id, rows.map((r) => r.id)));
  return found.map((delivery) => ({ delivery, token: delivery.leaseToken! }));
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
 * Lock the delivery's task, then the delivery, then its run, and read the lease
 * and the staleness on the database clock after the locks.
 */
async function lockDelivery(tx: DbTransaction, id: string, token: string | null): Promise<LockedDelivery | null> {
  const [ref] = await tx.select({ taskId: scheduledDeliveries.taskId }).from(scheduledDeliveries).where(eq(scheduledDeliveries.id, id));
  if (!ref) return null;
  const [task] = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.id, ref.taskId)).for("update");
  const [delivery] = await tx.select().from(scheduledDeliveries).where(eq(scheduledDeliveries.id, id)).for("update");
  if (!delivery) return null;
  await tx.select({ id: scheduledTaskRuns.id }).from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, delivery.runId)).for("update");
  const [state] = await tx.execute<{ held: boolean; stale: boolean }>(sql`
    SELECT
      coalesce(lease_token = ${token}::uuid AND lease_expires_at > clock_timestamp(), false) AS held,
      created_at < clock_timestamp() - ${DELIVERY_STALE_MS} * interval '1 millisecond' AS stale
    FROM scheduled_deliveries WHERE id = ${id}`);
  return { delivery, task, held: state.held, stale: state.stale };
}

/**
 * End a delivery in `state`, in the transaction holding its locks: the outcome is
 * copied onto its run, which outlives it, and a one-shot that waited for it is
 * deleted here, in the same commit, if it is still the one-shot that ran, holds
 * no claim, and its last run is this delivery's.
 */
async function endDelivery(tx: DbTransaction, locked: LockedDelivery, state: DeliveryState, note: string | null): Promise<void> {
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
    await tx.execute(sql`
      DELETE FROM scheduled_tasks
      WHERE id = ${task.id}
        AND current_run_id IS NULL
        AND last_run_status IS DISTINCT FROM 'running'
        AND last_run_id = ${delivery.runId}::uuid
        AND schedule->>'type' = 'one-shot'
        AND delete_after_run`);
  }
}

/** Why an admission was refused. `ended`: the refusal ended the delivery (disabled, stale). */
export type Admission = "admitted" | "lost" | "ended";

/**
 * Admit a send of the delivery, right before it leaves. The first admission is the
 * delivery's point of no return: the task must still exist and be enabled, and the
 * delivery not stale; otherwise it ends `skipped` or `stale` and nothing leaves.
 * `perChunk`: the channel admits each chunk, each admission counted.
 */
export async function admitDelivery(id: string, token: string, perChunk: boolean): Promise<Admission> {
  return db.transaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held) return "lost";
    const { delivery, task } = locked;
    if (delivery.state === "pending") {
      if (!task) return "lost";
      if (!task.enabled) {
        await endDelivery(tx, locked, "skipped", "skipped: task disabled");
        return "ended";
      }
      if (locked.stale) {
        await endDelivery(tx, locked, "stale", "stale: older than 30 minutes when it could be sent");
        return "ended";
      }
    } else if (delivery.state !== "attempting" || !perChunk) {
      return "lost";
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

/** The channel took the message. False when the lease was lost meanwhile. */
export async function markDeliverySent(id: string, token: string, adapterChannelId: string | null): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held || (locked.delivery.state !== "attempting" && locked.delivery.state !== "pending")) return false;
    await tx
      .update(scheduledDeliveries)
      .set({ state: "sent", adapterChannelId })
      .where(eq(scheduledDeliveries.id, id));
    await tx.update(scheduledTaskRuns).set({ deliveryState: "sent" }).where(eq(scheduledTaskRuns.id, locked.delivery.runId));
    return true;
  });
}

/**
 * Record a sent delivery in the contact's conversation: `write` appends the
 * message inside the transaction that also moves the delivery to `recorded`,
 * after the lease and the state are checked under the lock. Either both commit or
 * neither does. False when the lease was lost or the delivery is no longer `sent`.
 */
export async function recordDelivery(
  id: string,
  token: string,
  write: (tx: DbTransaction, delivery: ScheduledDelivery) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held || locked.delivery.state !== "sent") return false;
    await write(tx, locked.delivery);
    await endDelivery(tx, locked, "recorded", null);
    return true;
  });
}

/**
 * A send threw. `suppressed`: the contact opted out, which the channel decided
 * before sending anything. Nothing admitted yet: retried after a backoff, then
 * `failed`. Something admitted: `unknown`, never sent again.
 */
export async function deliveryThrew(id: string, token: string, error: string, suppressed: boolean): Promise<DeliveryState | null> {
  return db.transaction(async (tx) => {
    const locked = await lockDelivery(tx, id, token);
    if (!locked?.held) return null;
    const { delivery } = locked;
    if (suppressed && delivery.state !== "sent") {
      await endDelivery(tx, locked, "skipped", "skipped: the contact opted out");
      return "skipped";
    }
    if (delivery.state === "attempting") {
      await endDelivery(tx, locked, "unknown", `unknown: ${error} (after ${delivery.chunksAttempted} chunk admission(s))`);
      return "unknown";
    }
    if (delivery.state !== "pending") return null;
    const attempts = delivery.attempts + 1;
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      await tx.update(scheduledDeliveries).set({ attempts }).where(eq(scheduledDeliveries.id, id));
      await endDelivery(tx, locked, "failed", `failed: ${error}`);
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
  return db.transaction(async (tx) => {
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
    const done = await db.transaction(async (tx) => {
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
