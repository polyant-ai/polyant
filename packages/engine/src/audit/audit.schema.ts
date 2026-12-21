// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
import { sql } from "drizzle-orm";
import { pgTable, uuid, text, varchar, boolean, jsonb, integer, timestamp, index } from "drizzle-orm/pg-core";

export const toolAuditLogs = pgTable(
  "tool_audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id").notNull().references(() => agentIdentities.id),
    conversationId: text("conversation_id"),
    toolName: varchar("tool_name", { length: 100 }).notNull(),
    action: varchar("action", { length: 100 }).notNull(),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    success: boolean("success").notNull().default(true),
    error: text("error"),
    durationMs: integer("duration_ms"),
    output: text("output"),
    /** The hook run that recorded the row (`hook_executions.id`); null for a tool call. */
    hookRunId: uuid("hook_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_tool_audit_agent_created").on(table.agentId, table.createdAt.desc()),
    index("idx_tool_audit_tool_created").on(table.toolName, table.createdAt),
    index("idx_tool_audit_conversation").on(table.conversationId),
    // The cleanup deletes by age.
    index("idx_tool_audit_created").on(table.createdAt),
    // A hook row in the panel reads what its run recorded.
    index("idx_tool_audit_hook_run").on(table.hookRunId).where(sql`${table.hookRunId} IS NOT NULL`),
  ],
);
