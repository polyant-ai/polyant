// SPDX-License-Identifier: AGPL-3.0-or-later

import { index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The A2A tasks every engine process reads and writes, so `tasks/get`, a
 * follow-up and `tasks/cancel` find a task whichever process answers them, and
 * after a restart. A task is ephemeral: each save pushes `expires_at` forward
 * and an expired row is never read.
 *
 * Keyed like the SDK's own scoping (tenant, owner) plus the agent's slug, which
 * is what isolates agents while the endpoint mounts no authenticated user.
 */
export const a2aTasks = pgTable(
  "a2a_tasks",
  {
    agentSlug: text("agent_slug").notNull(),
    tenant: text("tenant").notNull(),
    owner: text("owner").notNull(),
    taskId: text("task_id").notNull(),
    contextId: text("context_id").notNull(),
    /** The task's `TaskState`, for `ListTasks` filters. */
    state: integer("state").notNull(),
    /** The task in the SDK's JSON form (`Task.toJSON`). */
    task: jsonb("task").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.agentSlug, table.tenant, table.owner, table.taskId] }),
    index("a2a_tasks_expires_at_idx").on(table.expiresAt),
  ],
);
