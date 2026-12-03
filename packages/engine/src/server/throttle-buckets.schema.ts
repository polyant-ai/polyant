// SPDX-License-Identifier: AGPL-3.0-or-later

import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The throttle counters of the credential routes, shared by every engine process
 * so their limit holds whichever process a request reaches. One row per bucket
 * (a hashed key: never an email, a session or an address in clear).
 */
export const throttleBuckets = pgTable(
  "throttle_buckets",
  {
    key: text("key").primaryKey(),
    hits: integer("hits").notNull(),
    /** Set from the database clock: the end of the window `hits` counts in. */
    windowEndsAt: timestamp("window_ends_at", { withTimezone: true }).notNull(),
    /** Set from the database clock while the bucket is blocked. */
    blockedUntil: timestamp("blocked_until", { withTimezone: true }),
  },
  // The daily housekeeping drops the buckets whose window and block are over.
  (table) => [index("idx_throttle_buckets_window").on(table.windowEndsAt)],
);
