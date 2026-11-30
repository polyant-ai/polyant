// SPDX-License-Identifier: AGPL-3.0-or-later

import { customType, index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * The bytes of `ctx.artifacts` handoffs when the deployment keeps them in
 * Postgres (`ARTIFACT_STORE=postgres`), so a handle produced on one engine
 * process is taken on another. Rows live at most ten minutes; a `take` deletes
 * its row.
 */
export const toolArtifacts = pgTable(
  "tool_artifacts",
  {
    handle: text("handle").primaryKey(),
    /** The agent and conversation that may take it back (`artifactBinding`). */
    binding: text("binding").notNull(),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    bytes: bytea("bytes").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("tool_artifacts_binding_idx").on(table.binding),
    index("tool_artifacts_expires_at_idx").on(table.expiresAt),
  ],
);
