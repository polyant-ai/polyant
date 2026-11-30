// SPDX-License-Identifier: AGPL-3.0-or-later

import { customType, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { instances } from "../../instances/schema.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * The bytes of `ctx.artifacts` handoffs when the deployment keeps them in
 * Postgres (`ARTIFACT_STORE=postgres`), so a handle produced on one engine
 * process is taken on another. Bound to the agent's id, never its slug, and to
 * the conversation; deleting the agent deletes them. Rows live at most ten
 * minutes; a `take` deletes its row.
 */
export const toolArtifacts = pgTable(
  "tool_artifacts",
  {
    handle: text("handle").primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    /** Null for a turn without a conversation (a scheduled task, a webhook trigger). */
    conversationId: text("conversation_id"),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    bytes: bytea("bytes").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("tool_artifacts_owner_idx").on(table.instanceId, table.conversationId),
    index("tool_artifacts_expires_at_idx").on(table.expiresAt),
  ],
);
