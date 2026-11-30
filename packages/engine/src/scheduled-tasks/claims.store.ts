// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The claim of a scheduled run, and every write that depends on it.
 *
 * A run holds its task while the task row says so: `last_run_status = 'running'`,
 * `current_run_id` names the run, `last_run_at` still equals the run's `started_at`,
 * the lease on the task row is live and the run's deadline (fixed at the claim) has
 * not passed, all on the database clock. `taskFence` checks exactly that, under the
 * task's row lock, and every admission of an effect, every save of the run's turn,
 * every renewal and every outcome goes through it.
 *
 * Lock order, for every path that touches these rows: the task row, then the run
 * row, then a delivery, then a conversation. The save of the run's turn fences
 * first in its transaction (task, run) and writes the conversation after; an
 * agent's deletion locks the agent's tasks before anything else (instances/store).
 * Nothing here takes a conversation before a task.
 *
 * A run's outcome follows the product rules:
 * - a run whose save committed is finalized from that save, never run again;
 * - a run that admitted a tool or hook (`point_of_no_return`) is never run again,
 *   whatever stopped it;
 * - a scheduled run interrupted before any of that is run again; a manual run is
 *   closed (the user runs it again);
 * - a run that threw before any of that is retried with today's backoff.
 */

import { randomUUID } from "node:crypto";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db, type DbTransaction } from "../database/client.js";
import { instances } from "../instances/schema.js";
import { conversations } from "../conversations/schema.js";
import {
  scheduledTaskRuns,
  scheduledTasks,
  type ScheduleConfig,
  type ScheduledTask,
  type ScheduledTaskRun,
  type TaskRunStatus,
  type ToolCallEntry,
  type TokenUsageEntry,
  type TriggerType,
} from "./schema.js";
import { computeNextRun, computeRetryDelay, MAX_CONSECUTIVE_ERRORS } from "./schedule-utils.js";
import { dueAt } from "./store.js";
import { insertDelivery } from "./deliveries.store.js";
import { racePoint } from "./race-points.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

/** `ms` from now on the database clock, read when the statement runs. */
const clockPlus = (ms: number) => sql`clock_timestamp() + ${ms} * interval '1 millisecond'`;

/** Postgres `text` refuses NUL. */
const stripNul = (s: string) => s.replaceAll("\u0000", "");

/** A run this process has just claimed. */
export interface ClaimedRun {
  /** The task row as the claim left it. */
  task: ScheduledTask;
  runId: string;
  trigger: TriggerType;
  /** The run's deadline, fixed at the claim. */
  maxRunMs: number;
  /**
   * What was left of the lease and of the deadline, read on the database clock
   * after the claim committed, and the local time the read was sent
   * (`measuredAt`): the database read its clock after that instant, so counting
   * the remainders from `measuredAt` never ends later than the database does.
   */
  leaseRemainingMs: number;
  deadlineRemainingMs: number;
  measuredAt: number;
}

/** A claimed run before its remainders are read (see `ClaimedRun`). */
type Claimed = Omit<ClaimedRun, "leaseRemainingMs" | "deadlineRemainingMs" | "measuredAt">;

/** Read, after the claim's commit, what is left of each run's lease and deadline. */
async function withRemainders(claimed: Claimed[]): Promise<ClaimedRun[]> {
  if (claimed.length === 0) return [];
  const measuredAt = Date.now();
  const rows = await db.execute<{ id: string; lease_ms: number; deadline_ms: number }>(sql`
    SELECT r.id,
      (EXTRACT(EPOCH FROM (t.lease_expires_at - clock_timestamp())) * 1000)::float8 AS lease_ms,
      (EXTRACT(EPOCH FROM (r.deadline_at - clock_timestamp())) * 1000)::float8 AS deadline_ms
    FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.task_id
    WHERE r.id IN (${sql.join(claimed.map((c) => sql`${c.runId}::uuid`), sql`, `)})`);
  const left = new Map(rows.map((r) => [r.id, r]));
  return claimed.map((c) => ({
    ...c,
    // A run whose task is gone already (deleted right after the claim) has nothing left.
    leaseRemainingMs: Number(left.get(c.runId)?.lease_ms ?? 0),
    deadlineRemainingMs: Number(left.get(c.runId)?.deadline_ms ?? 0),
    measuredAt,
  }));
}

export interface ClaimOptions {
  leaseTtlMs: number;
  /** The deadline of a task that declares none. */
  defaultMaxRunMs: number;
}

/**
 * Claim the task locked in `tx` for a new run: the run row, with the task's
 * destination and deadline as they are now, and the task's claim, in one commit.
 */
async function claimLocked(
  tx: DbTransaction,
  taskId: string,
  trigger: TriggerType,
  opts: ClaimOptions,
): Promise<Claimed> {
  const runId = randomUUID();
  // The claim's identity is this instant, on the task (`last_run_at`) and on the
  // run (`started_at`): a release that does not know `current_run_id` moves
  // `last_run_at` when it claims, and the pointer then no longer holds.
  const claimAt = new Date();
  const [task] = await tx
    .update(scheduledTasks)
    .set({
      lastRunStatus: "running",
      lastRunAt: claimAt,
      updatedAt: claimAt,
      leaseExpiresAt: clockPlus(opts.leaseTtlMs),
      currentRunId: runId,
    })
    .where(eq(scheduledTasks.id, taskId))
    .returning();
  const maxRunMs = task.maxRunMs ?? opts.defaultMaxRunMs;
  await tx.insert(scheduledTaskRuns).values({
    id: runId,
    taskId,
    instanceId: task.instanceId,
    status: "running",
    triggerType: trigger,
    startedAt: claimAt,
    deadlineAt: clockPlus(maxRunMs),
    outboundChannel: task.outboundChannel,
    outboundTarget: task.outboundTarget,
    claimedSchedule: task.schedule,
  });
  return { task, runId, trigger, maxRunMs };
}

/**
 * Claim up to `limit` due tasks, the longest overdue first, one run each. Rows
 * another replica is claiming are skipped rather than waited for. `skip` names
 * the tasks still executing in this process.
 */
export async function claimDueTasks(
  now: Date,
  limit: number,
  opts: ClaimOptions & { skip: string[] },
): Promise<ClaimedRun[]> {
  if (limit <= 0) return [];
  const claimed = await db.transaction(async (tx) => {
    const due = await tx
      .select({ id: scheduledTasks.id })
      .from(scheduledTasks)
      .innerJoin(instances, eq(instances.slug, scheduledTasks.instanceId))
      .where(and(dueAt(now), opts.skip.length > 0 ? notInArray(scheduledTasks.id, opts.skip) : undefined))
      .orderBy(scheduledTasks.nextRunAt)
      .limit(limit)
      .for("update", { of: scheduledTasks, skipLocked: true });
    await racePoint("claim-due.locked", due.map((d) => d.id));
    const runs: Claimed[] = [];
    for (const { id } of due) runs.push(await claimLocked(tx, id, "scheduled", opts));
    return runs;
  });
  return withRemainders(claimed);
}

export type ManualClaim =
  | { status: "claimed"; claimed: ClaimedRun }
  | { status: "not_found" | "inactive" | "running" | "disabled" };

/**
 * Claim a task for a manual run (Run Now). Refused while another run holds it,
 * while its agent is not active, or while the task is disabled: a disabled task
 * delivers nothing, so a run of it would end without its message.
 */
export async function claimManualRun(taskId: string, opts: ClaimOptions): Promise<ManualClaim> {
  const claim = await db.transaction(async (tx): Promise<{ status: "claimed"; claimed: Claimed } | { status: "not_found" | "inactive" | "running" | "disabled" }> => {
    const [row] = await tx
      .select({ status: scheduledTasks.lastRunStatus, enabled: scheduledTasks.enabled, agentStatus: instances.status })
      .from(scheduledTasks)
      .leftJoin(instances, eq(instances.slug, scheduledTasks.instanceId))
      .where(eq(scheduledTasks.id, taskId))
      .for("update", { of: scheduledTasks });
    if (!row) return { status: "not_found" };
    if (row.agentStatus !== "active") return { status: "inactive" };
    if (!row.enabled) return { status: "disabled" };
    if (row.status === "running") return { status: "running" };
    await racePoint("claim-manual.locked", taskId);
    return { status: "claimed", claimed: await claimLocked(tx, taskId, "manual", opts) };
  });
  if (claim.status !== "claimed") return claim;
  const [claimed] = await withRemainders([claim.claimed]);
  return { status: "claimed", claimed };
}

/** The task and run rows of a run, locked in that order, and what the claim's state is now. */
interface LockedRun {
  task: ScheduledTask;
  run: ScheduledTaskRun;
  /** The task row still names this run as its claim, and the run is open. */
  holds: boolean;
  leaseLive: boolean;
  beforeDeadline: boolean;
}

/**
 * Lock the run's task, then the run, and read the claim on the database clock
 * AFTER both locks: a predicate evaluated before waiting for a lock could pass a
 * lease that expired during the wait. Null when the run or its task is gone.
 */
async function lockRun(tx: DbTransaction, runId: string): Promise<LockedRun | null> {
  const [ref] = await tx
    .select({ taskId: scheduledTaskRuns.taskId })
    .from(scheduledTaskRuns)
    .where(eq(scheduledTaskRuns.id, runId));
  if (!ref?.taskId) return null;
  const [task] = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.id, ref.taskId)).for("update");
  if (!task) return null;
  const [run] = await tx.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, runId)).for("update");
  if (!run || run.taskId !== task.id) return null;
  const [state] = await tx.execute<{ holds: boolean; lease_live: boolean; before_deadline: boolean }>(sql`
    SELECT
      coalesce(t.current_run_id = r.id
        AND t.last_run_status = 'running'
        AND r.status = 'running'
        AND date_trunc('milliseconds', t.last_run_at) = date_trunc('milliseconds', r.started_at), false) AS holds,
      coalesce(t.lease_expires_at > clock_timestamp(), false) AS lease_live,
      coalesce(r.deadline_at > clock_timestamp(), false) AS before_deadline
    FROM scheduled_tasks t, scheduled_task_runs r
    WHERE t.id = ${task.id} AND r.id = ${runId}`);
  return { task, run, holds: state.holds, leaseLive: state.lease_live, beforeDeadline: state.before_deadline };
}

/**
 * The run's fence, inside `tx`: the task and run rows locked (task first), and the
 * claim still held, with a live lease and before the deadline, on the database
 * clock. Null: the run must not act.
 */
export async function taskFence(tx: DbTransaction, runId: string): Promise<LockedRun | null> {
  const locked = await lockRun(tx, runId);
  return locked?.holds && locked.leaseLive && locked.beforeDeadline ? locked : null;
}

/**
 * Admit an effect of the run. A tool or a hook marks the point of no return under
 * the task's lock, so a recovery deciding at the same instant either sees it or
 * comes after a refusal.
 */
export async function admitRunEffect(runId: string, pointOfNoReturn: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await taskFence(tx, runId);
    if (!locked) return false;
    await racePoint("admit.fenced", runId);
    if (pointOfNoReturn && !locked.run.pointOfNoReturn) {
      await tx.update(scheduledTaskRuns).set({ pointOfNoReturn: true }).where(eq(scheduledTaskRuns.id, runId));
    }
    return true;
  });
}

/**
 * Fence a write of the run's turn inside its transaction. `checkpoint` set: the
 * write is the turn's save, and the run records in the same commit what it saved,
 * so a run that stops after it is finalized from the save, never run again.
 */
export async function fenceRunWrite(
  tx: DbTransaction,
  runId: string,
  checkpoint: { reply: string; conversationId: string; refusal?: string } | null,
): Promise<boolean> {
  const locked = await taskFence(tx, runId);
  if (!locked) return false;
  if (checkpoint) {
    await tx
      .update(scheduledTaskRuns)
      .set({
        savedAt: sql`clock_timestamp()`,
        savedReply: stripNul(checkpoint.reply),
        savedRefusal: checkpoint.refusal ? stripNul(checkpoint.refusal) : null,
        conversationId: checkpoint.conversationId,
      })
      .where(eq(scheduledTaskRuns.id, runId));
    await racePoint("save.fenced", runId);
  }
  return true;
}

/**
 * Extend the lease of the run, checked under the task's lock on the database clock:
 * a lease that expired, or a deadline that passed, is not brought back.
 */
export async function renewRunLease(runId: string, leaseTtlMs: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await taskFence(tx, runId);
    if (!locked) return false;
    await tx
      .update(scheduledTasks)
      .set({ leaseExpiresAt: clockPlus(leaseTtlMs) })
      .where(eq(scheduledTasks.id, locked.task.id));
    return true;
  });
}

// --- Outcomes ---

/** What the run produced, when it returned. */
export interface RunResult {
  text: string;
  conversationId: string;
  toolCalls?: ToolCallEntry[];
  tokenUsage?: TokenUsageEntry;
}

/** How the run ended, as its process saw it. */
export type RunEnd =
  | { kind: "completed"; result: RunResult }
  | { kind: "failed"; error: string; conversationId: string }
  /**
   * The turn was refused instead of answered (`OutgoingMessage.refusedBecause`):
   * an error, even when the turn saved the refusal's text, and nothing is sent.
   */
  | { kind: "refused"; error: string; conversationId: string }
  /** The run stopped without an outcome of its own: its authority was lost or aborted locally. */
  | { kind: "interrupted"; cause: "aborted" | "deadline"; conversationId: string };

/** Why a recovery takes a run as ended. */
type InterruptCause = "expired" | "deadline" | "aborted";

export type SettleResult =
  /** The outcome is recorded; `deliveryId` is the message the run owes, if any. */
  | { status: "settled"; runStatus: ScheduledTaskRun["status"]; deliveryId?: string }
  /** Another claim holds the task (or nothing does): this run's outcome is not the task's. */
  | { status: "lost" };

/** JSON with sorted keys, so two equal schedules compare equal whatever their key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The task's schedule was edited while the run ran: the edit already set the
 * task's next run from the new schedule, and the run's outcome leaves it there
 * (a new time that came due during the run then runs). A run without the
 * snapshot (claimed by an earlier build) counts as unchanged.
 */
function rescheduledDuringRun(task: ScheduledTask, run: ScheduledTaskRun): boolean {
  return run.claimedSchedule != null && canonical(task.schedule) !== canonical(run.claimedSchedule);
}

function safeNextRun(schedule: ScheduleConfig, now: Date): { next: Date | null; broken: boolean } {
  try {
    return { next: computeNextRun(schedule, now), broken: false };
  } catch {
    return { next: null, broken: true };
  }
}

/**
 * The run's duration in ms, for the run log's `integer` column: computed as a
 * bigint and capped, so a run older than 24.8 days (a claim a previous release
 * left behind) cannot overflow it and fail the statement that closes it.
 */
const durationMs = sql`LEAST((EXTRACT(EPOCH FROM (clock_timestamp() - ${scheduledTaskRuns.startedAt})) * 1000)::bigint, 2147483647)::integer`;

/**
 * `conversationId` when that conversation still exists, else null. Read last, as
 * the lock order goes, with a key-share lock kept until the commit: a deletion
 * either committed already (null) or waits for this one. A run finalized after
 * its conversation was deleted links to nothing.
 */
async function liveConversationId(tx: DbTransaction, conversationId: string | null | undefined): Promise<string | null> {
  if (!conversationId) return null;
  const [row] = await tx
    .select({ id: conversations.conversationId })
    .from(conversations)
    .where(eq(conversations.conversationId, conversationId))
    .for("key share");
  return row ? conversationId : null;
}

/** The task's claim ends: whatever the outcome, the task no longer runs. */
function releasedTask(runId: string, now: Date) {
  return {
    lastRunAt: now,
    updatedAt: now,
    leaseExpiresAt: null,
    currentRunId: null,
    lastRunId: runId,
  };
}

/**
 * Finalize a run as a success, in the transaction that holds its task: the task's
 * schedule moves on, and the run's message becomes a delivery, created here and
 * nowhere else, with the destination taken at the claim. A disabled task owes no
 * message. A one-shot that owes none is deleted here; one that does is deleted
 * when its delivery ends.
 */
async function finalizeSuccess(
  tx: DbTransaction,
  { task, run }: LockedRun,
  result: RunResult,
  note?: string,
): Promise<SettleResult> {
  const now = new Date();
  const schedule = task.schedule as ScheduleConfig;
  const { next } = safeNextRun(schedule, now);
  const deleteOneShot = schedule.type === "one-shot" && task.deleteAfterRun;
  const text = result.text;
  const owesMessage = Boolean(run.outboundChannel && run.outboundTarget && text);

  let deliveryId: string | undefined;
  let deliveryNote: string | null = null;
  if (owesMessage && task.enabled) {
    deliveryId = await insertDelivery(tx, {
      taskId: task.id,
      runId: run.id,
      instanceId: task.instanceId,
      channel: run.outboundChannel!,
      target: run.outboundTarget!,
      text: stripNul(text),
      deleteTaskAfter: deleteOneShot,
      // The schedule the run was claimed with: a one-shot moved meanwhile is kept.
      taskSchedule: run.claimedSchedule ?? null,
    });
  } else if (owesMessage) {
    deliveryNote = "skipped: task disabled";
  }
  // Last, as the lock order goes: task, run, delivery, conversation.
  const conversationId = await liveConversationId(tx, result.conversationId);

  await tx
    .update(scheduledTasks)
    .set({
      ...releasedTask(run.id, now),
      lastRunStatus: "success",
      lastError: null,
      lastConversationId: conversationId,
      consecutiveErrors: 0,
      totalRuns: sql`${scheduledTasks.totalRuns} + 1`,
      ...(rescheduledDuringRun(task, run) ? {} : { nextRunAt: next }),
    })
    .where(eq(scheduledTasks.id, task.id));
  await tx
    .update(scheduledTaskRuns)
    .set({
      status: "success",
      completedAt: now,
      durationMs,
      output: text || null,
      toolCalls: result.toolCalls ?? [],
      tokenUsage: result.tokenUsage ?? {},
      conversationId,
      outcomeNote: note ?? null,
      deliveryState: deliveryId ? "pending" : owesMessage ? "skipped" : null,
      deliveryNote,
    })
    .where(eq(scheduledTaskRuns.id, run.id));

  // Only the one-shot that ran: moved to another time during the run, it stays.
  if (deleteOneShot && !deliveryId) {
    await tx.execute(sql`
      DELETE FROM scheduled_tasks
      WHERE id = ${task.id} AND schedule = ${JSON.stringify(run.claimedSchedule ?? null)}::jsonb`);
  }
  return { status: "settled", runStatus: "success", ...(deliveryId ? { deliveryId } : {}) };
}

/**
 * End a run with an error or an interruption. `countFailure` counts it towards the
 * retries and `MAX_CONSECUTIVE_ERRORS`; `next` is where the schedule goes on
 * (`"unchanged"`: as it was, so a scheduled run is run again by the next tick).
 */
async function endRun(
  tx: DbTransaction,
  { task, run }: LockedRun,
  opts: {
    runStatus: "error" | "interrupted";
    error: string;
    countFailure: boolean;
    next: Date | null | "unchanged";
    disable?: boolean;
  },
): Promise<SettleResult> {
  const now = new Date();
  const taskStatus: TaskRunStatus = opts.runStatus;
  const conversationId = await liveConversationId(tx, run.conversationId);
  await tx
    .update(scheduledTasks)
    .set({
      ...releasedTask(run.id, now),
      lastRunStatus: taskStatus,
      lastError: opts.error,
      lastConversationId: run.conversationId ? conversationId : task.lastConversationId,
      ...(opts.countFailure
        ? {
            consecutiveErrors: sql`${scheduledTasks.consecutiveErrors} + 1`,
            totalRuns: sql`${scheduledTasks.totalRuns} + 1`,
          }
        : {}),
      ...(opts.disable ? { enabled: false } : {}),
      ...(opts.next === "unchanged" || (rescheduledDuringRun(task, run) && !opts.disable)
        ? {}
        : { nextRunAt: opts.next }),
    })
    .where(eq(scheduledTasks.id, task.id));
  await tx
    .update(scheduledTaskRuns)
    .set({ status: opts.runStatus, completedAt: now, durationMs, error: opts.error, conversationId })
    .where(eq(scheduledTaskRuns.id, run.id));
  return { status: "settled", runStatus: opts.runStatus };
}

/**
 * A run that failed. Consumed (`point_of_no_return`): the error is counted and the
 * schedule moves to its next slot, never a retry. Otherwise today's policy: a
 * retry after a backoff while retries remain, then the next slot.
 */
async function failLocked(tx: DbTransaction, locked: LockedRun, error: string, consumed: boolean): Promise<SettleResult> {
  const { task } = locked;
  const newConsecutive = task.consecutiveErrors + 1;
  const now = new Date();
  // A stored schedule no next run can be computed from (written before the writers
  // validated it) disables the task: retrying it would fail the same way.
  const { next: scheduledNext, broken } = safeNextRun(task.schedule as ScheduleConfig, now);
  const disable = broken || newConsecutive >= MAX_CONSECUTIVE_ERRORS;
  let next: Date | null;
  if (disable) next = null;
  else if (!consumed && newConsecutive <= task.maxRetries) next = new Date(now.getTime() + computeRetryDelay(newConsecutive - 1));
  else next = scheduledNext;
  return endRun(tx, locked, {
    runStatus: "error",
    error: consumed ? `${error} (a tool or hook had started: not retried)` : error,
    countFailure: true,
    next,
    disable,
  });
}

const CAUSE_TEXT: Record<InterruptCause, string> = {
  expired: "interrupted: the process running this task stopped renewing its lease",
  deadline: "orphaned: the run passed its deadline",
  aborted: "interrupted: the run lost its claim in its own process",
};

/**
 * A run that stopped without an outcome of its own, decided under its task's lock.
 * A save wins: the run is finalized from it. A run past its point of no return is
 * consumed. A manual run is closed. A scheduled run that admitted nothing is run
 * again, or, past its deadline, failed and retried as today.
 */
async function interruptLocked(tx: DbTransaction, locked: LockedRun, cause: InterruptCause): Promise<SettleResult> {
  const { task, run } = locked;
  // A saved refusal is the run's outcome: an error, its text sent to no one.
  if (run.savedAt && run.savedRefusal) return failLocked(tx, locked, run.savedRefusal, run.pointOfNoReturn);
  if (run.savedAt) {
    return finalizeSuccess(
      tx,
      locked,
      { text: run.savedReply ?? "", conversationId: run.conversationId ?? task.lastConversationId ?? "" },
      `${CAUSE_TEXT[cause]}; finalized from its saved turn`,
    );
  }
  const counted = cause === "deadline";
  if (run.pointOfNoReturn || run.triggerType === "manual") {
    const consumed = run.pointOfNoReturn
      ? "a tool or hook had started: not run again"
      : "a manual run is not run again";
    const now = new Date();
    const next = run.triggerType === "manual" ? "unchanged" : safeNextRun(task.schedule as ScheduleConfig, now).next;
    const disable = counted && task.consecutiveErrors + 1 >= MAX_CONSECUTIVE_ERRORS;
    return endRun(tx, locked, {
      runStatus: "interrupted",
      error: `${CAUSE_TEXT[cause]}; ${consumed}`,
      countFailure: counted,
      next: disable ? null : next,
      disable,
    });
  }
  if (counted) return failLocked(tx, locked, CAUSE_TEXT[cause], false);
  return endRun(tx, locked, {
    runStatus: "interrupted",
    error: `${CAUSE_TEXT[cause]}; nothing had started, it runs again`,
    countFailure: false,
    next: "unchanged",
  });
}

/** Close a run row whose claim is gone, unless something already closed it. */
async function closeLostRun(tx: DbTransaction, runId: string, error: string): Promise<SettleResult> {
  await tx
    .update(scheduledTaskRuns)
    .set({ status: "interrupted", completedAt: new Date(), durationMs, error })
    .where(and(eq(scheduledTaskRuns.id, runId), eq(scheduledTaskRuns.status, "running")));
  return { status: "lost" };
}

/**
 * Record how the run ended, under its task's lock. When the claim is no longer
 * live but still the task's (its lease expired, or its deadline passed, and no
 * recovery has run yet), this IS the recovery: the run's checkpoint decides, as
 * the reaper would. When another claim holds the task, nothing of the task is
 * touched and the run row is closed.
 */
export async function settleRun(runId: string, end: RunEnd): Promise<SettleResult> {
  return db.transaction(async (tx) => {
    const locked = await lockRun(tx, runId);
    if (!locked) return closeLostRun(tx, runId, "interrupted: its task was deleted while it ran");
    if (!locked.holds) return closeLostRun(tx, runId, "error: lost its claim");
    if (!locked.beforeDeadline) return interruptLocked(tx, locked, "deadline");
    if (!locked.leaseLive) return interruptLocked(tx, locked, "expired");
    // A saved refusal is the run's outcome whatever its process reported.
    if (locked.run.savedAt && locked.run.savedRefusal && end.kind !== "refused") {
      return failLocked(tx, locked, locked.run.savedRefusal, locked.run.pointOfNoReturn);
    }
    switch (end.kind) {
      case "completed":
        // The text saved is the text the run answered with; without a save (a turn
        // that keeps nothing), the text it returned.
        return finalizeSuccess(tx, locked, locked.run.savedAt
          ? { ...end.result, text: locked.run.savedReply ?? "" }
          : end.result);
      case "failed":
        if (locked.run.savedAt) {
          return finalizeSuccess(
            tx,
            locked,
            { text: locked.run.savedReply ?? "", conversationId: locked.run.conversationId ?? end.conversationId },
            `${end.error}; finalized from its saved turn`,
          );
        }
        return failLocked(tx, locked, end.error, locked.run.pointOfNoReturn);
      case "refused":
        // Its saved turn is the refusal's text, never a message for the contact.
        return failLocked(tx, locked, end.error, locked.run.pointOfNoReturn);
      case "interrupted":
        return interruptLocked(tx, locked, end.cause);
    }
  });
}

// --- Recovery ---

/** The claim on `t` is the run `r` it points at (see `taskFence`). */
const claimIsRun = sql`r.id = t.current_run_id AND r.status = 'running'
  AND date_trunc('milliseconds', r.started_at) = date_trunc('milliseconds', t.last_run_at)`;

/**
 * Runs whose claim is still on their task but no longer live: the lease expired
 * (the process is gone, or cannot reach the database) or the deadline passed (the
 * run hangs). Each is decided in a transaction of its own, under the task's lock,
 * after reading the claim again on the database clock: a run that renewed in
 * between is left alone. Returns the runs recovered.
 */
export async function recoverExpiredRuns(): Promise<Array<{ runId: string; taskId: string; outcome: SettleResult }>> {
  const candidates = await db.execute<{ run_id: string; task_id: string }>(sql`
    SELECT r.id AS run_id, t.id AS task_id
    FROM scheduled_tasks t JOIN scheduled_task_runs r ON ${claimIsRun}
    WHERE t.last_run_status = 'running'
      AND (t.lease_expires_at <= clock_timestamp() OR r.deadline_at <= clock_timestamp())`);
  const recovered: Array<{ runId: string; taskId: string; outcome: SettleResult }> = [];
  for (const { run_id: runId, task_id: taskId } of candidates) {
    // Each run on its own: one that cannot be closed must not hold the others back.
    try {
      const outcome = await db.transaction(async (tx) => {
        const locked = await lockRun(tx, runId);
        if (!locked?.holds || (locked.leaseLive && locked.beforeDeadline)) return null;
        await racePoint("recover.locked", runId);
        return interruptLocked(tx, locked, locked.beforeDeadline ? "expired" : "deadline");
      });
      if (outcome) recovered.push({ runId, taskId, outcome });
    } catch (err) {
      log.error("scheduled-tasks", `recovery of run ${runId} (task ${taskId}) failed, tried again next tick`, err);
    }
  }
  return recovered;
}

/**
 * Claims a previous release left behind: `running` rows whose claim is not a run of
 * this release (no pointer, or a pointer `last_run_at` no longer matches), once
 * their lease expired. A row claimed before leases existed (no lease at all)
 * counts as expired after `graceMs` from its claim. Whether such a run had already
 * acted cannot be told, so it is closed as interrupted and never run again: the
 * schedule moves to its next slot. Returns the tasks closed.
 */
export async function closeLegacyClaims(graceMs: number): Promise<string[]> {
  const legacy = sql`t.last_run_status = 'running'
    AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs r WHERE ${claimIsRun})
    AND (t.lease_expires_at < clock_timestamp()
      OR (t.lease_expires_at IS NULL AND t.updated_at < clock_timestamp() - ${graceMs} * interval '1 millisecond'))`;
  const candidates = await db.execute<{ id: string }>(sql`SELECT t.id FROM scheduled_tasks t WHERE ${legacy}`);
  const closed: string[] = [];
  const error = "interrupted (unknown): claimed by a previous release that stopped renewing it; not run again";
  for (const { id } of candidates) {
    // Each row on its own: one that cannot be closed must not hold the others back.
    try {
      await racePoint("legacy.row", id);
      const done = await db.transaction(async (tx) => {
        const [task] = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)).for("update");
        if (!task) return false;
        const still = await tx.execute(sql`SELECT 1 FROM scheduled_tasks t WHERE t.id = ${id} AND ${legacy}`);
        if (still.length === 0) return false;
        const now = new Date();
        await tx
          .update(scheduledTasks)
          .set({
            lastRunStatus: "interrupted",
            lastError: error,
            updatedAt: now,
            leaseExpiresAt: null,
            currentRunId: null,
            nextRunAt: safeNextRun(task.schedule as ScheduleConfig, now).next,
          })
          .where(eq(scheduledTasks.id, id));
        await tx
          .update(scheduledTaskRuns)
          .set({ status: "interrupted", completedAt: now, durationMs, error })
          .where(and(eq(scheduledTaskRuns.taskId, id), eq(scheduledTaskRuns.status, "running")));
        return true;
      });
      if (done) closed.push(id);
    } catch (err) {
      log.error("scheduled-tasks", `closing the legacy claim of task ${id} failed, tried again next tick`, err);
    }
  }
  return closed;
}

/** The runs of these tasks still open, for tests and diagnostics. */
export async function openRuns(taskIds: string[]): Promise<ScheduledTaskRun[]> {
  if (taskIds.length === 0) return [];
  return db
    .select()
    .from(scheduledTaskRuns)
    .where(and(inArray(scheduledTaskRuns.taskId, taskIds), eq(scheduledTaskRuns.status, "running")));
}
