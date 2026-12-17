// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
import { pgTable, uuid, text, integer, jsonb, timestamp, index, primaryKey } from "drizzle-orm/pg-core";

/**
 * What the engine sent the provider and what came back, one row per model
 * request: each step of a call, and each retry of a step. Written only while
 * the agent's debug flag is on, and deleted with its conversation: the request
 * is the prompt, with whatever personal data the conversation holds.
 *
 * `response` is the provider's body for a buffered call. A streamed call has
 * no body to keep, so it holds the step the SDK assembled from the stream
 * (`assembled: true`).
 */
export const modelExchanges = pgTable(
  "model_exchanges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The ai_logs row of the call (not a FK: ai_logs is written in batches). */
    aiLogId: uuid("ai_log_id").notNull(),
    messageId: uuid("message_id"),
    conversationId: text("conversation_id"),
    agentId: uuid("agent_id").references(() => agentIdentities.id),
    stepIndex: integer("step_index").notNull(),
    attempt: integer("attempt").notNull().default(1),
    /** HTTP status of the provider's answer; null when none came (network error, abort). */
    status: integer("status"),
    /**
     * The request as it was sent, minus the values listed in `requestBlobs`
     * (null at their paths): the agent's system prompt and tool definitions.
     */
    request: jsonb("request"),
    /** Where each extracted value goes back, as `ExchangeBlobRef[]`; null when nothing was extracted. */
    requestBlobs: jsonb("request_blobs"),
    response: jsonb("response"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_model_exchanges_agent").on(table.agentId),
    index("idx_model_exchanges_ai_log").on(table.aiLogId),
    index("idx_model_exchanges_conversation").on(table.conversationId),
    index("idx_model_exchanges_created").on(table.createdAt),
  ],
);

/**
 * A system prompt or tool definitions that exchanges of one agent share, kept
 * once instead of in every row. Holds the agent's own configuration only, never
 * conversation data, so it is not purged with a conversation. `last_used_at` is
 * refreshed at most once an hour; the cleanup job reads it to tell when no
 * exchange can still reference the blob.
 */
export const modelExchangeBlobs = pgTable(
  "model_exchange_blobs",
  {
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentIdentities.id, { onDelete: "cascade" }),
    /** sha256 hex of the canonical JSON of `content`. */
    hash: text("hash").notNull(),
    content: jsonb("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.agentId, table.hash] })],
);
