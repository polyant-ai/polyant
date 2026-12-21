// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
import { pgTable, uuid, text, integer, real, timestamp, boolean, index } from "drizzle-orm/pg-core";
import type { AILogEntry, ModelTier } from "./types.js";
import { type InstanceUuid } from "../instances/identifiers.js";
import { BufferedInsertQueue, type InsertableDb } from "../utils/buffered-insert-queue.js";

export const aiLogs = pgTable(
  "ai_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    tier: text("tier").notNull(),
    thinking: boolean("thinking").notNull().default(false),
    promptTokens: integer("prompt_tokens").notNull(),
    completionTokens: integer("completion_tokens").notNull(),
    totalTokens: integer("total_tokens").notNull(),
    // Prompt-cache breakdown (subset of prompt_tokens). Lets Analytics show
    // cache hit-rate and real (cache-adjusted) cost. 0 when caching is off.
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    cacheCreationInputTokens: integer("cache_creation_input_tokens").notNull().default(0),
    estimatedCostUsd: real("estimated_cost_usd").notNull(),
    durationMs: integer("duration_ms").notNull(),
    reasoningChars: integer("reasoning_chars").notNull().default(0),
    stepCount: integer("step_count").notNull().default(0),
    conversationId: text("conversation_id"),
    agentId: uuid("agent_id").references(() => agentIdentities.id),
    callType: text("call_type").notNull().default("conversation"),
    // What a service call was for (title, summary, memory…); null on other calls.
    purpose: text("purpose"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    // A turn that dies at the provider used to leave no row at all. Default 'ok'
    // keeps every historical row meaningful — they are all calls that returned.
    outcome: text("outcome").notNull().default("ok"),
    // The CLASS of the failure (see classifyProviderError below), never the
    // message: the message can quote the request, and the request is the prompt.
    // On an `aborted` row, `in_flight` marks that its prompt includes the
    // estimate of a model call aborted before it answered.
    errorKind: text("error_kind"),
    // The request path (see request-path/): the assistant message of the turn
    // the call belongs to, when it started, and — for a call a hook or a tool
    // made — that run's name and id (hook_executions.id or the tool call id).
    // Null on rows written before the columns and on calls outside a turn.
    messageId: uuid("message_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    originName: text("origin_name"),
    parentRef: text("parent_ref"),
  },
  (table) => [
    index("idx_ai_logs_created_at").on(table.createdAt),
    index("idx_ai_logs_agent_created").on(table.agentId, table.createdAt),
    // Conversation-list token/cost LATERAL aggregation filters by conversation_id.
    index("idx_ai_logs_conversation_id").on(table.conversationId),
    // The request path reads a turn's calls by its message.
    index("idx_ai_logs_message").on(table.messageId),
    // Error-rate-by-agent queries filter on agent_id + outcome, ordered by time.
    index("idx_ai_logs_agent_outcome").on(table.agentId, table.outcome, table.createdAt),
  ],
);

/**
 * The CLASS of a provider failure, never its message.
 *
 * The message can quote the request, and the request is the prompt — so what gets
 * stored (and later shown in the panel) is one of a closed set. An unrecognised
 * shape is `unknown`, not the raw text.
 *
 * Verified against the real shape @ai-sdk/provider throws: `APICallError` carries
 * `statusCode` directly on the instance (not nested under a `response` object), so
 * the flat read below is what actually fires for OpenAI/Anthropic/Bedrock/Nebius
 * calls made through this gateway. A bare DOMException from `AbortSignal.timeout()`
 * carries `name === "TimeoutError"` and IS an `instanceof Error` in Node — the
 * second branch covers that shape too.
 */
export function classifyProviderError(err: unknown): string {
  const status = (err as { statusCode?: number })?.statusCode;
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 400) return "bad_request";
  if (status === 529 || status === 503) return "overloaded";
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  return "unknown";
}

export class AILogger {
  private readonly queue = new BufferedInsertQueue<AILogEntry>({
    table: aiLogs,
    label: "AI logs",
    maxBuffer: 1000,
  });

  initialize(db: InsertableDb) {
    this.queue.initialize(db);
  }

  log(entry: AILogEntry) {
    // Stamped here, not by the column default: the queue writes every few
    // seconds, and the time of the write would put a call in the wrong turn.
    this.queue.push({ ...entry, createdAt: entry.createdAt ?? new Date() });
  }

  flush() {
    return this.queue.flush();
  }

  createEntry(
    provider: string,
    model: string,
    tier: ModelTier,
    thinking: boolean,
    promptTokens: number,
    completionTokens: number,
    totalTokens: number,
    estimatedCostUsd: number,
    durationMs: number,
    reasoningChars: number,
    stepCount: number,
    conversationId?: string,
    agentId?: InstanceUuid,
    callType?: AILogEntry["callType"],
    cachedInputTokens?: number,
    cacheCreationInputTokens?: number,
    outcome: AILogEntry["outcome"] = "ok",
    errorKind: string | null = null,
  ): AILogEntry {
    // Sanitize numeric values — AI SDK may return undefined in some edge cases
    const safeInt = (v: number) => (Number.isFinite(v) ? Math.round(v) : 0);
    const safeFloat = (v: number) => (Number.isFinite(v) ? v : 0);
    return {
      provider,
      model,
      tier,
      thinking,
      promptTokens: safeInt(promptTokens),
      completionTokens: safeInt(completionTokens),
      totalTokens: safeInt(totalTokens),
      cachedInputTokens: safeInt(cachedInputTokens ?? 0),
      cacheCreationInputTokens: safeInt(cacheCreationInputTokens ?? 0),
      estimatedCostUsd: safeFloat(estimatedCostUsd),
      durationMs: safeInt(durationMs),
      reasoningChars: safeInt(reasoningChars),
      stepCount: safeInt(stepCount),
      conversationId,
      agentId,
      callType: callType ?? "conversation",
      outcome,
      errorKind,
    };
  }

  shutdown() {
    return this.queue.shutdown();
  }
}

export const aiLogger = new AILogger();
