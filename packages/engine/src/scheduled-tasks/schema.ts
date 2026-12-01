// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { pgTable, uuid, varchar, text, timestamp, boolean, integer, jsonb, index } from "drizzle-orm/pg-core";

// --- Schedule config types ---

export type CronSchedule = { type: "cron"; expression: string; timezone?: string };
export type IntervalSchedule = { type: "interval"; everyMs: number; anchorAt?: string };
export type OneShotSchedule = { type: "one-shot"; runAt: string };

export type ScheduleConfig = CronSchedule | IntervalSchedule | OneShotSchedule;

/**
 * The outcome of a task's last run. `interrupted`: the run stopped without an
 * outcome of its own (its process died, or it lost its claim), see the run log.
 */
export type TaskRunStatus = "success" | "error" | "running" | "interrupted";

// --- DB table ---

export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instanceId: text("instance_id").notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(true),

    /** Discriminated union: { type: "cron" | "interval" | "one-shot", ... } */
    schedule: jsonb("schedule").$type<ScheduleConfig>().notNull(),

    /** The user-message prompt sent when the task fires */
    prompt: text("prompt").notNull(),

    // --- State tracking ---
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastRunStatus: varchar("last_run_status", { length: 20 }).$type<TaskRunStatus>(),
    lastError: text("last_error"),
    lastConversationId: text("last_conversation_id"),
    consecutiveErrors: integer("consecutive_errors").notNull().default(0),
    /**
     * While `running`: until when the run's process vouches for it, on the database
     * clock. The process renews it as the run goes on; past it, the run is taken as
     * interrupted. Null for a row claimed before leases existed.
     */
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /**
     * The run (`scheduled_task_runs.id`) that holds the task while it is `running`.
     * It holds it only while `last_run_at` still equals that run's `started_at`: a
     * release that does not know this column claims by `last_run_at` alone, and
     * leaves a pointer that is no longer the claim (see `store.taskFence`).
     */
    currentRunId: uuid("current_run_id"),
    /** The run that ended last; a one-shot is deleted only after its own run. */
    lastRunId: uuid("last_run_id"),
    totalRuns: integer("total_runs").notNull().default(0),

    // --- Outbound notification ---
    outboundChannel: varchar("outbound_channel", { length: 50 }),
    outboundTarget: text("outbound_target"),

    // --- Behavior ---
    /**
     * Deadline for a single run, in ms. NULL falls back to
     * the platform's default deadline.
     *
     * The reaper uses it to tell a slow-but-alive run from a run whose process is gone:
     * without a deadline there is no way to distinguish them, and the row would stay
     * `running` forever (which is exactly the bug this column exists to fix).
     */
    maxRunMs: integer("max_run_ms"),
    keepHistory: boolean("keep_history").notNull().default(false),
    deleteAfterRun: boolean("delete_after_run").notNull().default(false),
    maxRetries: integer("max_retries").notNull().default(3),

    // --- Metadata ---
    createdBy: text("created_by"), // "agent" | "api" | "admin"
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index("idx_scheduled_tasks_instance").on(table.instanceId),
    index("idx_scheduled_tasks_next_run").on(table.nextRunAt),
    // Partial index backing the reaper's per-tick scan for stuck `running` rows.
    // The WHERE clause is what makes it cheap — the whole point is to index only the
    // handful of rows that are currently running.
    index("idx_scheduled_tasks_running")
      .on(table.updatedAt)
      .where(sql`${table.lastRunStatus} = 'running'`),
  ],
);

export type ScheduledTask = typeof scheduledTasks.$inferSelect;
export type NewScheduledTask = typeof scheduledTasks.$inferInsert;

// --- Run log types ---

/** `interrupted`: the run ended without an outcome of its own; `error` says why. */
export type RunStatus = "running" | "success" | "error" | "interrupted";
export type TriggerType = "scheduled" | "manual";

export interface ToolCallEntry {
  name: string;
  args?: Record<string, unknown>;
  durationMs?: number;
}

export interface TokenUsageEntry {
  promptTokens?: number;
  completionTokens?: number;
}

// --- Run log table ---

export const scheduledTaskRuns = pgTable(
  "scheduled_task_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id").notNull().references(() => scheduledTasks.id, { onDelete: "cascade" }),
    instanceId: text("instance_id").notNull(),
    status: varchar("status", { length: 20 }).$type<RunStatus>().notNull(),
    triggerType: varchar("trigger_type", { length: 20 }).$type<TriggerType>().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
    output: text("output"),
    error: text("error"),
    toolCalls: jsonb("tool_calls").$type<ToolCallEntry[]>().default([]),
    tokenUsage: jsonb("token_usage").$type<TokenUsageEntry>().default({}),
    conversationId: text("conversation_id"),

    // --- The claim (see store.taskFence) ---
    /** When the run must have ended, on the database clock, fixed at its claim. */
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    /** Where the run's reply goes, as the task said at the claim. */
    outboundChannel: varchar("outbound_channel", { length: 50 }),
    outboundTarget: text("outbound_target"),
    /**
     * Set before the run's first tool or hook starts: from then on the run is never
     * run again, whatever becomes of it.
     */
    pointOfNoReturn: boolean("point_of_no_return").notNull().default(false),
    /**
     * Written by the save of the run's turn, in its transaction: a run that saved
     * is finalized from here, never run again.
     */
    savedAt: timestamp("saved_at", { withTimezone: true }),
    savedReply: text("saved_reply"),
    /** Set when the saved turn is a refusal, not an answer: why. Recovered as an error, never delivered. */
    savedRefusal: text("saved_refusal"),
    /**
     * The task's schedule when the run was claimed: a one-shot is deleted after its
     * run only while it still has it (one moved to another time meanwhile is kept).
     */
    claimedSchedule: jsonb("claimed_schedule").$type<ScheduleConfig>(),
    /** How a successful run was reached, when not by its own completion (finalized from its save). */
    outcomeNote: text("outcome_note"),
    /** What became of the run's message (`DeliveryState`), and why when it did not go. */
    deliveryState: varchar("delivery_state", { length: 20 }).$type<DeliveryState>(),
    deliveryNote: text("delivery_note"),
  },
  (table) => [
    index("idx_task_runs_instance_started").on(table.instanceId, table.startedAt),
    index("idx_task_runs_task_started").on(table.taskId, table.startedAt),
    // The cleanup deletes by age.
    index("idx_task_runs_started").on(table.startedAt),
  ],
);

export type ScheduledTaskRun = typeof scheduledTaskRuns.$inferSelect;
export type NewScheduledTaskRun = typeof scheduledTaskRuns.$inferInsert;

// --- Deliveries ---

/**
 * - `pending`: nothing admitted yet; may be sent, or retried after a throw.
 * - `attempting`: a send was admitted; never sent again.
 * - `sent`: the channel took it; still to be written in the contact's conversation.
 * - `recorded`: sent and written (terminal).
 * - `unknown`: a send was admitted and its outcome is not known; part of it may have
 *   reached the contact (`chunks_attempted`) (terminal).
 * - `failed`: nothing was ever admitted and the retries ran out (terminal).
 * - `skipped`: not sent: the contact opted out, or the task was disabled (terminal).
 * - `stale`: not sent: too old when it could be (terminal).
 */
export type DeliveryState = "pending" | "attempting" | "sent" | "recorded" | "unknown" | "failed" | "skipped" | "stale";

/**
 * The message one successful run owes its outbound target. Created by the run's
 * completion, in its transaction, and sent by whichever process holds its lease.
 * It goes with its task: a deleted task (or agent) sends nothing more.
 */
export const scheduledDeliveries = pgTable(
  "scheduled_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id").notNull().references(() => scheduledTasks.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().unique(),
    instanceId: text("instance_id").notNull(),
    channel: varchar("channel", { length: 50 }).notNull(),
    target: text("target").notNull(),
    text: text("text").notNull(),
    state: varchar("state", { length: 20 }).$type<DeliveryState>().notNull().default("pending"),
    /** Sends that threw before anything was admitted. */
    attempts: integer("attempts").notNull().default(0),
    /**
     * Admissions of a chunk on a channel that admits each one: a chunk retried, or
     * sent again as plain text, counts again. Not the number of chunks delivered.
     */
    chunksAttempted: integer("chunks_attempted").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** Delete the (one-shot) task once this delivery ends. */
    deleteTaskAfter: boolean("delete_task_after").notNull().default(false),
    /** The task's schedule when its run completed: a one-shot rescheduled since is not deleted. */
    taskSchedule: jsonb("task_schedule").$type<ScheduleConfig>(),
    /** The contact's channel id the adapter reported. */
    adapterChannelId: text("adapter_channel_id"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_scheduled_deliveries_due")
      .on(table.runAfter)
      .where(sql`${table.state} = ANY (ARRAY['pending', 'sent', 'attempting'])`),
    index("idx_scheduled_deliveries_task").on(table.taskId),
    index("idx_scheduled_deliveries_finished").on(table.finishedAt),
  ],
);

export type ScheduledDelivery = typeof scheduledDeliveries.$inferSelect;
