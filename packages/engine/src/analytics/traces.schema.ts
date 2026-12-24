// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { agentIdentities } from "../instances/schema.js";
import { pgTable, uuid, text, integer, boolean, jsonb, timestamp, index, numeric, real } from "drizzle-orm/pg-core";
import type { CostBreakdown } from "../ai-gateway/types.js";

export interface ToolCallTrace {
  name: string;
  duration_ms: number;
  success: boolean;
}

export const pipelineTraces = pgTable(
  "pipeline_traces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null once the agent is deleted: the id can carry a contact address, the numbers stay. */
    conversationId: text("conversation_id"),
    messageId: uuid("message_id"),
    agentId: uuid("agent_id").notNull().references(() => agentIdentities.id),
    channel: text("channel").notNull(),
    contextPrepMs: integer("context_prep_ms"),
    toolBuildingMs: integer("tool_building_ms"),
    llmCallMs: integer("llm_call_ms"),
    totalMs: integer("total_ms").notNull(),
    ttfbMs: integer("ttfb_ms"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    /** Prompt-cache read/write token counts for this turn (subset of promptTokens). */
    cachedInputTokens: integer("cached_input_tokens"),
    cacheCreationInputTokens: integer("cache_creation_input_tokens"),
    /** The 5-minute-TTL share of `cacheCreationInputTokens` (Anthropic splits writes by
     *  TTL and prices them apart). NULL when the provider reported no split, and on
     *  every row older than the column: those writes are all priced at `cacheWrite`. */
    cacheCreation5mInputTokens: integer("cache_creation_5m_input_tokens"),
    /** Model id actually used for this turn (e.g. "claude-sonnet-5"). */
    model: text("model"),
    /** Provider that served the model (e.g. "anthropic", "openai"). */
    provider: text("provider"),
    /** USD cost split (input/cache/output/total) for this turn. */
    cost: jsonb("cost").$type<CostBreakdown>(),
    /** Whether extended thinking was requested for this turn. */
    thinking: boolean("thinking"),
    /** Sampling temperature requested (null → provider default). */
    temperature: real("temperature"),
    toolCalls: jsonb("tool_calls").$type<ToolCallTrace[]>(),
    isStreaming: boolean("is_streaming").notNull().default(false),
    sttDurationMs: integer("stt_duration_ms"),
    sttProvider: text("stt_provider"),
    audioDurationSec: numeric("audio_duration_sec", { precision: 6, scale: 2 }),
    /** Set when this trace is the child of an agent-to-agent call. Links to the caller's conversationId. */
    parentConversationId: text("parent_conversation_id"),
    /** Set when this trace is the child of an agent-to-agent call. Links to the caller's LangSmith run id. */
    parentTraceId: uuid("parent_trace_id"),
    /** When the engine took the message up: t0 of the request path. */
    turnStartedAt: timestamp("turn_started_at", { withTimezone: true }),
    /** When the reply was handed to the channel. */
    replySentAt: timestamp("reply_sent_at", { withTimezone: true }),
    /**
     * The text handed to the channel, when it differs from the persisted reply:
     * a stream that let through text the reply does not keep. Null when the
     * channel received the persisted reply.
     */
    deliveredText: text("delivered_text"),
    /** The agent's intermediate-text policy for the turn; null when none was set. */
    intermediateText: text("intermediate_text"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (table) => [
    index("idx_pipeline_traces_parent_conv").on(table.parentConversationId)
      .where(sql`${table.parentConversationId} IS NOT NULL`),
    index("idx_traces_message").on(table.messageId),
    index("idx_traces_agent_created").on(table.agentId, table.createdAt),
    index("idx_traces_created").on(table.createdAt),
    // A conversation's traces: its detail view and its deletion.
    index("idx_traces_conversation").on(table.conversationId),
  ],
);
