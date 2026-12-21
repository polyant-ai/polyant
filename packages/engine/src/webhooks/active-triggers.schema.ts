// SPDX-License-Identifier: AGPL-3.0-or-later

import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Where a contact's reply to a webhook trigger goes: the conversation the trigger
 * opened, by the contact's conversation key (`<agent>:<channel>:<contact>`), until
 * `expires_at`. In the database so a reply that reaches a fresh in-process state, or
 * arrives after a restart, still continues the trigger's conversation.
 */
export const activeTriggers = pgTable(
  "active_triggers",
  {
    contactKey: text("contact_key").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    /** Set from the database clock; a row past it routes nothing. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  // The daily housekeeping drops the expired rows by age.
  (table) => [
    index("idx_active_triggers_conversation").on(table.conversationId),
    index("idx_active_triggers_expires").on(table.expiresAt),
  ],
);
