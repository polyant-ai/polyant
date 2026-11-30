// SPDX-License-Identifier: AGPL-3.0-or-later

import { pgTable, varchar, timestamp, index } from "drizzle-orm/pg-core";

/**
 * Channel deliveries already taken (a Twilio MessageSid, a Telegram update id,
 * a Slack event id, prefixed by channel and agent), as a digest, so a provider's
 * redelivery is dropped by whichever engine process it reaches.
 */
export const inboundDeliveries = pgTable(
  "inbound_deliveries",
  {
    keyDigest: varchar("key_digest", { length: 64 }).primaryKey(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // The daily housekeeping drops the expired keys by age.
  (table) => [index("idx_inbound_deliveries_received").on(table.receivedAt)],
);
