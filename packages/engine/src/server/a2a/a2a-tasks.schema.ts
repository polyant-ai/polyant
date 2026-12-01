// SPDX-License-Identifier: AGPL-3.0-or-later

import { bigint, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { instances } from "../../instances/schema.js";

/**
 * The A2A tasks every engine process reads and writes, so `tasks/get`, a
 * follow-up and `tasks/cancel` find a task whichever process answers them, and
 * after a restart.
 *
 * Keyed by the agent's id, never its slug: a slug can be reused by another
 * agent, and deleting the agent deletes its tasks. Within an agent the SDK's
 * owner scoping applies; the A2A `tenant` a caller sends is not a partition,
 * since the agent's key authorizes the whole agent.
 *
 * `version` makes every write conditional on the version the writer read.
 * `holder` and `lease_expires_at` name the process running the task's turn,
 * renewed while it runs: a task whose lease lapsed has no turn left to stop.
 */
export const a2aTasks = pgTable(
  "a2a_tasks",
  {
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    owner: text("owner").notNull(),
    taskId: text("task_id").notNull(),
    contextId: text("context_id").notNull(),
    /** The task's `TaskState`, for `ListTasks` filters and the write rules. */
    state: integer("state").notNull(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    /** The task in the SDK's JSON form (`Task.toJSON`). */
    task: jsonb("task").notNull(),
    /** The engine process running the task's turn; null when none runs it. */
    holder: text("holder"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.instanceId, table.owner, table.taskId] }),
    index("a2a_tasks_expires_at_idx").on(table.expiresAt),
  ],
);
