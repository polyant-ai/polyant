// SPDX-License-Identifier: AGPL-3.0-or-later

import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The A2A tasks, so `tasks/get`, `tasks/list`, `tasks/cancel` and a follow-up
 * message find a task after a restart too. Keyed like the store's scope: the agent slug, the A2A tenant and the
 * owner the SDK resolves, then the task id.
 *
 * A row lives `TASK_TTL_MS` past its last write; reads skip an expired row,
 * every new task drops the expired rows and the oldest past the cap, and the
 * daily housekeeping drops what is left.
 */
export const a2aTasks = pgTable(
  "a2a_tasks",
  {
    slug: text("slug").notNull(),
    tenant: text("tenant").notNull(),
    owner: text("owner").notNull(),
    taskId: text("task_id").notNull(),
    contextId: text("context_id").notNull(),
    /** The engine conversation can be renamed independently of the public A2A context. */
    conversationId: text("conversation_id").notNull(),
    /** The task's `TaskState`: `ListTasks` filters on it and a finished task is never overwritten by another state. */
    state: integer("state").notNull(),
    /** Execution ownership is distinct from the caller's A2A owner. */
    runnerId: uuid("runner_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** The task in the SDK's JSON form (`Task.toJSON`). */
    task: jsonb("task").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set from the database clock at every write. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.slug, table.tenant, table.owner, table.taskId] }),
    // Expiry and the cap both drop the rows written longest ago.
    index("idx_a2a_tasks_expires").on(table.expiresAt),
  ],
);
