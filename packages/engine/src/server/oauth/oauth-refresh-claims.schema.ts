// SPDX-License-Identifier: AGPL-3.0-or-later

import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Who is renewing an OAuth account's token right now, across every engine
 * process: one row per account while one of them waits on the provider. A
 * process that finds a live claim polls for the renewed token instead of calling
 * the provider with the same refresh token. The holder deletes its row when it
 * saves; a crashed holder's row stops counting at `expires_at`, and the daily
 * housekeeping drops it.
 */
export const oauthRefreshClaims = pgTable(
  "oauth_refresh_claims",
  {
    /** The account: its conversation and token key, or its MCP server's shared account. */
    key: text("key").primaryKey(),
    /** The refresh holding the claim; only it releases the row. */
    holder: uuid("holder").notNull(),
    /** Set from the database clock: past it, another refresh may take the claim. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  // The daily housekeeping drops the claims past their expiry.
  (table) => [index("idx_oauth_refresh_claims_expires").on(table.expiresAt)],
);
