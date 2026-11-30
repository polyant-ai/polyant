// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and, lte, lt, or, isNull, count, sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { instances } from "../instances/schema.js";
import { scheduledTaskRuns, scheduledTasks, type ScheduledTask, type ScheduleConfig } from "./schema.js";
import { computeNextRun } from "./schedule-utils.js";
import { type InstanceSlug } from "../instances/identifiers.js";

export interface CreateTaskInput {
  instanceId: InstanceSlug;
  name: string;
  prompt: string;
  schedule: ScheduleConfig;
  description?: string;
  deleteAfterRun?: boolean;
  maxRetries?: number;
  createdBy?: string;
  outboundChannel?: string | null;
  outboundTarget?: string | null;
  keepHistory?: boolean;
  /**
   * Defaults to true. Pass false to create a task that exists but does not fire,
   * so a schedule can be reviewed before it starts writing to a live system —
   * previously only reachable as create-then-disable, which leaves a window in
   * which the cron can tick.
   */
  enabled?: boolean;
  /** Per-run deadline in ms; null/undefined → the platform's default deadline. */
  maxRunMs?: number | null;
}

export interface UpdateTaskInput {
  name?: string;
  description?: string;
  prompt?: string;
  schedule?: ScheduleConfig;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  maxRetries?: number;
  outboundChannel?: string | null;
  outboundTarget?: string | null;
  keepHistory?: boolean;
  maxRunMs?: number | null;
}

/** Options for `listByInstance`. All fields optional — defaults preserve the
 *  previous unbounded behaviour from the API's perspective except for the
 *  built-in `limit = 100` safety cap.
 *
 *  The cap is a defence against unbounded payloads on instances that
 *  accumulate many tasks (cron + one-shot). Callers that genuinely need to
 *  paginate the full set should pass `limit` + `offset` explicitly. The
 *  underlying ordering (`createdAt ASC`) is stable across pages. */
export interface ListByInstanceOptions {
  limit?: number;
  offset?: number;
  enabledOnly?: boolean;
}

/** Default cap applied when no `limit` is passed. Tuned to cover ~99% of
 *  realistic per-instance task counts while protecting against runaway
 *  payloads in tool responses and admin list pages. */
export const LIST_BY_INSTANCE_DEFAULT_LIMIT = 100;

/** List tasks for an instance, ordered by creation time ascending.
 *  Paginates with `limit` (default 100) + `offset` (default 0). The
 *  single-arg signature `listByInstance(slug)` is preserved for
 *  backward-compatibility — existing callers transparently pick up the
 *  default cap. */
export async function listByInstance(
  instanceId: InstanceSlug,
  options: ListByInstanceOptions = {},
): Promise<ScheduledTask[]> {
  const limit = options.limit ?? LIST_BY_INSTANCE_DEFAULT_LIMIT;
  const offset = options.offset ?? 0;

  const whereClause = options.enabledOnly
    ? and(eq(scheduledTasks.instanceId, instanceId), eq(scheduledTasks.enabled, true))
    : eq(scheduledTasks.instanceId, instanceId);

  return db
    .select()
    .from(scheduledTasks)
    .where(whereClause)
    .orderBy(scheduledTasks.createdAt)
    .limit(limit)
    .offset(offset);
}

/** Get a single task by ID */
export async function getById(id: string): Promise<ScheduledTask | undefined> {
  const rows = await db
    .select()
    .from(scheduledTasks)
    .where(eq(scheduledTasks.id, id))
    .limit(1);
  return rows[0];
}

/** Create a new scheduled task */
export async function create(input: CreateTaskInput): Promise<ScheduledTask> {
  const nextRunAt = computeNextRun(input.schedule);

  const rows = await db
    .insert(scheduledTasks)
    .values({
      instanceId: input.instanceId,
      name: input.name,
      prompt: input.prompt,
      schedule: input.schedule,
      description: input.description ?? null,
      deleteAfterRun: input.deleteAfterRun ?? false,
      maxRetries: input.maxRetries ?? 3,
      createdBy: input.createdBy ?? null,
      outboundChannel: input.outboundChannel ?? null,
      outboundTarget: input.outboundTarget ?? null,
      keepHistory: input.keepHistory ?? false,
      enabled: input.enabled ?? true,
      maxRunMs: input.maxRunMs ?? null,
      nextRunAt,
    })
    .returning();

  return rows[0];
}

/** Update an existing task (partial) */
export async function update(id: string, input: UpdateTaskInput): Promise<ScheduledTask | undefined> {
  const sets: Record<string, unknown> = { updatedAt: new Date() };

  if (input.name !== undefined) sets.name = input.name;
  if (input.description !== undefined) sets.description = input.description;
  if (input.prompt !== undefined) sets.prompt = input.prompt;
  if (input.enabled !== undefined) sets.enabled = input.enabled;
  if (input.deleteAfterRun !== undefined) sets.deleteAfterRun = input.deleteAfterRun;
  if (input.maxRetries !== undefined) sets.maxRetries = input.maxRetries;
  if (input.outboundChannel !== undefined) sets.outboundChannel = input.outboundChannel;
  if (input.outboundTarget !== undefined) sets.outboundTarget = input.outboundTarget;
  if (input.keepHistory !== undefined) sets.keepHistory = input.keepHistory;
  if (input.maxRunMs !== undefined) sets.maxRunMs = input.maxRunMs;

  if (input.schedule !== undefined) {
    sets.schedule = input.schedule;
    sets.nextRunAt = computeNextRun(input.schedule);
  }

  // If re-enabling, reset error state and recompute next run. A run still holding
  // the task keeps it: clearing `running` would let the tick start the task a second
  // time next to it. The run's own outcome replaces the status when it ends.
  if (input.enabled === true) {
    sets.consecutiveErrors = 0;
    sets.lastError = null;
    sets.lastRunStatus = sql`CASE WHEN ${scheduledTasks.lastRunStatus} = 'running' THEN 'running' ELSE NULL END`;
    // Recompute nextRunAt from current schedule if not already being changed
    if (input.schedule === undefined) {
      const existing = await getById(id);
      if (existing) {
        sets.nextRunAt = computeNextRun(existing.schedule as ScheduleConfig);
      }
    }
  }

  const rows = await db
    .update(scheduledTasks)
    .set(sets)
    .where(eq(scheduledTasks.id, id))
    .returning();

  return rows[0];
}

/**
 * Delete a task. Its runs stay in the log (their task becomes null); a message one
 * of them still owed goes with the task, and its run says so.
 */
export async function remove(id: string): Promise<void> {
  await db.transaction(async (tx) => {
    // The task first, as every writer of these rows takes it (claims.store).
    const [task] = await tx.select({ id: scheduledTasks.id }).from(scheduledTasks).where(eq(scheduledTasks.id, id)).for("update");
    if (!task) return;
    await tx
      .update(scheduledTaskRuns)
      .set({ deliveryState: "skipped", deliveryNote: "skipped: task deleted" })
      .where(and(eq(scheduledTaskRuns.taskId, id), eq(scheduledTaskRuns.deliveryState, "pending")));
    // Already admitted: the channel may still be sending it.
    await tx
      .update(scheduledTaskRuns)
      .set({ deliveryState: "unknown", deliveryNote: "unknown: task deleted while its message was being sent" })
      .where(and(eq(scheduledTaskRuns.taskId, id), eq(scheduledTaskRuns.deliveryState, "attempting")));
    await tx.delete(scheduledTasks).where(eq(scheduledTasks.id, id));
  });
}

/**
 * Due for execution: enabled, not running, `next_run_at` reached, and the parent
 * instance active. The instance join is a security guard: an operator disabling an
 * instance immediately silences its scheduled jobs without touching the `enabled` flag
 * on each task.
 */
export function dueAt(now: Date) {
  return and(
    eq(scheduledTasks.enabled, true),
    eq(instances.status, "active"),
    lte(scheduledTasks.nextRunAt, now),
    or(isNull(scheduledTasks.lastRunStatus), sql`${scheduledTasks.lastRunStatus} != 'running'`),
  );
}

/** How many tasks are due at `now`. For the warning when no slot is free. */
export async function countDueTasks(now: Date): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(scheduledTasks)
    .innerJoin(instances, eq(instances.slug, scheduledTasks.instanceId))
    .where(dueAt(now));
  return rows[0]?.n ?? 0;
}

/**
 * Tasks stuck in `running` since before `since`, for the health metric. `updated_at`
 * is the run's claim while the row is `running`, unless an edit moved it since.
 */
export async function countStuckRunning(since: Date): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(scheduledTasks)
    .where(and(eq(scheduledTasks.lastRunStatus, "running"), lt(scheduledTasks.updatedAt, since)));
  return rows[0]?.n ?? 0;
}

/** Disable a task */
export async function disableTask(id: string): Promise<void> {
  await db
    .update(scheduledTasks)
    .set({ enabled: false, updatedAt: new Date() })
    .where(eq(scheduledTasks.id, id));
}
