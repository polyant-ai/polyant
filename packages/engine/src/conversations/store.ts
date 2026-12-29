// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and, desc, asc, sql, count, inArray, isNull, or, TransactionRollbackError } from "drizzle-orm";
import { readTurnRuns, type PathHookRun, type PathModelCall } from "../request-path/request-path.store.js";
import { modelExchanges } from "../request-path/exchanges.schema.js";
import type { ModelMessage } from "ai";
import { db, type DbTransaction } from "../database/client.js";
import { preparedRead } from "../database/prepared-read.js";
import { conversations, conversationMessages, conversationState, type AttachmentMeta, type ExactReplay, type LlmDebugPayload, type ReasoningDetail, type StepDetail } from "./schema.js";
import { pipelineTraces } from "../analytics/traces.schema.js";
import type { CostBreakdown } from "../ai-gateway/types.js";
import { aiLogs } from "../ai-gateway/logger.js";
import { roundCostBreakdown, roundUsd } from "../ai-gateway/config.js";
import { toolAuditLogs } from "../audit/audit.schema.js";
import { hookExecutions } from "../hooks/hooks.schema.js";
import { memories } from "../memory/schema.js";
import { a2aTasks } from "../server/a2a/a2a-tasks.schema.js";
import { principalSecrets } from "./principal-secrets.schema.js";
import { notifyConversationChanged } from "./live-updates.js";
import { sharedCache } from "../database/cache-invalidation.js";
import { asInstanceSlug, type InstanceSlug } from "../instances/identifiers.js";
import {
  buildOrgScopedAgentFilterFragment,
  tenantScopedAgentCondition,
  type TenantScope,
} from "../authz/scope-filter.js";

/** The text-only ModelMessage view of stored rows, in the shape `getRecentMessages` returns. */
export function rowsToModelMessages(rows: readonly MessageRow[]): ModelMessage[] {
  return rows.map((r) => ({ role: r.role as "user" | "assistant" | "system", content: r.content }));
}

/** What a turn reads from its conversation's row before it starts. */
export interface ConversationTurnContext {
  /** True when this call created the conversation. */
  created: boolean;
  /** One-shot webhook instructions for this turn, if any. */
  contextPrompt: string | null;
  summary: string | null;
  /** created_at of the last message the summary covers; null before the first summary. */
  summaryThrough: Date | null;
}

export interface MessageRow {
  role: string;
  content: string;
  /** Per-step breakdown of a multi-step assistant turn. NULL for user/system rows. */
  steps?: StepDetail[] | null;
  /** The row's messages as sent to the model; NULL unless the agent replays its history exactly. */
  exactReplay?: ExactReplay | null;
  createdAt: Date | null;
}

/**
 * PostgreSQL `text` and `jsonb` columns reject NUL bytes (`\x00`). LLMs
 * occasionally emit them as control-char hallucinations inside otherwise valid
 * output, which would crash `appendMessages` (22021 on text, 22P05 on jsonb).
 * Strip silently at the persistence boundary so a stray control char never
 * blocks an entire pipeline turn.
 */
const NUL = String.fromCharCode(0);
const NUL_RE = new RegExp(NUL, "g");
function stripNulString(s: string): string {
  return s.indexOf(NUL) === -1 ? s : s.replace(NUL_RE, "");
}

// A conversation's messages in the order they happened. Rows saved together
// without an explicit created_at (a user message and its reply) share the
// transaction's now(), so `seq`, which the database assigns in insert order,
// breaks the tie. Rows from before migration 0117 have no seq and keep the
// created_at order alone.
const oldestFirst = () => [asc(conversationMessages.createdAt), asc(conversationMessages.seq)] as const;
const newestFirst = () => [desc(conversationMessages.createdAt), desc(conversationMessages.seq)] as const;

/** Max persisted length of a conversation title (display-only text). */
export const MAX_TITLE_CHARS = 120;

/**
 * Matching messages the conversation search reads from the full-text index
 * before falling back to testing each conversation (see `searchConversations`).
 * The threshold is deployment-wide: revisit it when the message table grows by
 * an order of magnitude.
 */
const SEARCH_PROBE_LIMIT = 5000;

const WRAPPING_QUOTES_RE = /^["'“”‘’«»`]+|["'“”‘’«»`]+$/g;
const SPEAKER_LABEL_RE = /^(?:user|utente|assistant|assistente)\s*:\s*/i;

/**
 * First non-empty line, without a leading speaker label ("User:", "Utente:",
 * "Assistant:") or wrapping quotes, collapsed whitespace, hard-capped at
 * MAX_TITLE_CHARS. The model sometimes echoes the transcript format it was fed.
 */
export function normalizeTitle(title: string): string {
  const firstLine = title
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? "";
  const collapsed = firstLine
    .replace(WRAPPING_QUOTES_RE, "")
    .replace(SPEAKER_LABEL_RE, "")
    .replace(WRAPPING_QUOTES_RE, "")
    .trim()
    .replace(/\s+/g, " ");
  return collapsed.length <= MAX_TITLE_CHARS
    ? collapsed
    : collapsed.slice(0, MAX_TITLE_CHARS - 1).trimEnd() + "…";
}

/** A title as shown: older rows still carry the transcript label the model once echoed ("User: "). */
function displayTitle(title: string | null): string | null {
  return title === null || title === undefined ? null : title.replace(SPEAKER_LABEL_RE, "");
}

function stripNulDeep<T>(value: T): T {
  if (typeof value === "string") return stripNulString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => stripNulDeep(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripNulDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Escape LIKE/ILIKE wildcards (`%`, `_`) and the escape char (`\`) so user
 * input is matched literally when interpolated into a pattern.
 */
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** A saved message as background work reads it (see `getMessagesById`). */
export interface SavedMessage {
  id: string;
  role: string;
  content: string;
  metadata: Record<string, unknown> | null;
  attachments: AttachmentMeta[] | null;
}

export interface KeywordSearchResult {
  id: string;
  conversationId: string;
  content: string;
  role: string;
  rank: number;
  createdAt: Date | null;
}

export interface ConversationListItem {
  id: string;
  conversationId: string;
  title: string | null;
  summary: string | null;
  channel: string | null;
  /** The contact exactly as stored (email, phone number, channel handle), when the channel gave one. */
  userIdentifier: string | null;
  instanceId: InstanceSlug | null;
  instanceName: string | null;
  messageCount: number;
  totalTokens: number;
  totalCost: number;
  conversationTokens: number;
  conversationCost: number;
  serviceTokens: number;
  serviceCost: number;
  /**
   * Prompt-cache reads (cache HIT) for this conversation's `conversation` calls
   * only — NOT service/auto-task calls (title/summary/memory). Scoped this way so
   * the list reconciles with the per-message telemetry, which is conversation-only
   * (pipeline_traces skips auto-tasks). Subset of `conversationTokens`' input.
   */
  cachedInputTokens: number;
  /** Prompt-cache writes (cache creation) for this conversation's `conversation` calls only. */
  cacheCreationInputTokens: number;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export type ConversationDetail = ConversationListItem;

export interface MessageDetail {
  id: string;
  role: string;
  content: string;
  /** Per-step multi-step trace (replaces the legacy `toolCalls` flat array). */
  steps: StepDetail[] | null;
  /** Message-level reasoning (signed thinking blocks for Anthropic, summaries for OpenAI). */
  reasoning: ReasoningDetail[] | null;
  attachments: AttachmentMeta[] | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date | null;
}

export interface ConversationSearchResult extends ConversationListItem {
  matchCount: number;
  bestSnippet: string;
}

/**
 * Per-message telemetry merged into the messages API. Prompt tokens land on the
 * user message; completion tokens + cache + model + cost land on the assistant
 * message. Cache/model/cost are null for legacy rows without a linked trace.
 */
/** Everything the per-message Debug sheet loads on open. */
export interface MessageDebug {
  /** Null when the turn was generated with DEBUG off. */
  debugPayload: LlmDebugPayload | null;
  steps: StepDetail[] | null;
  /** The text the message holds: the reply as persisted. */
  content: string;
  /** How the turn arrived; null for a message with no pipeline trace. */
  turn: {
    channel: string;
    streaming: boolean;
    speechToText: { provider: string; durationMs: number | null; audioDurationSec: number | null } | null;
  } | null;
  /** The turn's model, usage, cost and latency, from its pipeline trace; null without one. */
  summary: MessageMetadata | null;
  /**
   * The turn's request path: every model call and hook run filed under the
   * message, t0, and when and what was handed to the channel. A turn recorded
   * before the request path existed gets the agent's call from its trace and
   * steps, and the times its trace and message have.
   */
  path: {
    turnStartedAt: string | null;
    replySentAt: string | null;
    /** What the channel received, when it differs from `content`; null when it received `content`. */
    deliveredText: string | null;
    /** The agent's intermediate-text policy for the turn; null when none was set. */
    intermediateText: string | null;
    modelCalls: PathModelCall[];
    hookRuns: PathHookRun[];
  };
}

export interface MessageMetadata {
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** The 5-minute-TTL share of `cacheCreationInputTokens`; null when the turn reported no TTL split. */
  cacheCreation5mInputTokens?: number | null;
  model?: string | null;
  provider?: string | null;
  cost?: CostBreakdown | null;
  thinking?: boolean | null;
  temperature?: number | null;
  /** Per-phase latency (ms) for the assistant turn. */
  latency?: {
    contextPrepMs: number | null;
    toolBuildingMs: number | null;
    llmCallMs: number | null;
    totalMs: number | null;
    ttfbMs: number | null;
  };
}

/** Simple bounded map that evicts the oldest entry when capacity is exceeded. */
class BoundedMap<K, V> {
  private map = new Map<K, V>();
  constructor(private readonly maxSize: number) {}

  get(key: K): V | undefined { return this.map.get(key); }

  set(key: K, value: V): void {
    // Delete first to refresh insertion order on update
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.maxSize) {
      // Evict the oldest (first) entry
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  delete(key: K): boolean { return this.map.delete(key); }

  clear(): void { this.map.clear(); }
}

const CACHE_MAX_SIZE = 1000;

/**
 * Conversation titles the engine has read, so the post-turn title step does
 * not read the row on every turn. A reset, a rename or a delete drops the entry:
 * a stale title kept a conversation that reuses its id
 * (a channel reset) from ever getting a new one.
 */
const titleCache = new BoundedMap<string, string>(CACHE_MAX_SIZE);
const sharedTitles = sharedCache("conversation-title", {
  drop: (conversationId) => titleCache.delete(conversationId),
  dropAll: () => titleCache.clear(),
});

/** One prepared read per shape the history window can take (see `getHistoryWindow`). */
const historyWindowQueries = new Map<string, ReturnType<typeof prepareHistoryWindow>>();

function prepareHistoryWindow(withSteps: boolean, withExactReplay: boolean, hasAfter: boolean) {
  return db
    .select({
      role: conversationMessages.role,
      content: conversationMessages.content,
      createdAt: conversationMessages.createdAt,
      ...(withSteps ? { steps: conversationMessages.steps } : {}),
      ...(withExactReplay ? { exactReplay: conversationMessages.exactReplay } : {}),
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.conversationId, sql.placeholder("conversationId")),
        // `after` comes back from a read at millisecond precision, the column
        // keeps microseconds: compare by millisecond, as the fold does.
        hasAfter
          ? sql`${conversationMessages.createdAt} >= ${sql.placeholder("after")}::timestamptz + interval '1 millisecond'`
          : undefined,
      ),
    )
    .orderBy(...newestFirst())
    .limit(sql.placeholder("limit"))
    .prepare(`history_window_${Number(withSteps)}${Number(withExactReplay)}${Number(hasAfter)}`);
}

function historyWindowQuery(withSteps: boolean, withExactReplay: boolean, hasAfter: boolean) {
  const key = `${withSteps}:${withExactReplay}:${hasAfter}`;
  let query = historyWindowQueries.get(key);
  if (!query) {
    query = prepareHistoryWindow(withSteps, withExactReplay, hasAfter);
    historyWindowQueries.set(key, query);
  }
  return query;
}

/** The conversation row a turn starts from (see `openConversationTurn`). */
const conversationTurnQuery = preparedRead("conversation_turn", () =>
  db
    .select({
      channel: conversations.channel,
      userIdentifier: conversations.userIdentifier,
      contextPrompt: conversations.contextPrompt,
      summary: conversations.summary,
      summaryThrough: conversations.summaryThrough,
    })
    .from(conversations)
    .where(eq(conversations.conversationId, sql.placeholder("conversationId")))
    .limit(1));

export class ConversationStore {
  /** Get conversation title. Checks in-memory cache first, falls back to DB. */
  async getTitle(conversationId: string): Promise<string | null> {
    const cached = titleCache.get(conversationId);
    if (cached !== undefined) return cached;

    const rows = await db
      .select({ title: conversations.title })
      .from(conversations)
      .where(eq(conversations.conversationId, conversationId))
      .limit(1);

    const title = rows[0]?.title ?? null;
    if (title) {
      titleCache.set(conversationId, title);
    }
    return title;
  }

  /**
   * Update conversation title in DB and in-memory cache.
   *
   * A title is a single short display line: the LLM asked for "6-8 words"
   * occasionally answers with a paragraph (or a preamble + newline + title),
   * and a rename via the API is unbounded. Normalize at the persistence
   * boundary — the one chokepoint every writer goes through — so no consumer
   * has to defend against a 5000-char "title".
   */
  async updateTitle(conversationId: string, title: string): Promise<void> {
    const safe = normalizeTitle(stripNulString(title));
    await db
      .update(conversations)
      .set({ title: safe, updatedAt: new Date() })
      .where(eq(conversations.conversationId, conversationId));

    // Cached copies elsewhere are dropped through the change signal; this one keeps the new title.
    sharedTitles.invalidate(conversationId);
    titleCache.set(conversationId, safe);
  }

  /**
   * Set a generated title only while the conversation still has none, in the
   * statement that writes it: a title written meanwhile (the user's rename, an
   * earlier title job) is kept. True when this title was set.
   */
  async setTitleIfUntitled(conversationId: string, title: string): Promise<boolean> {
    const safe = normalizeTitle(stripNulString(title));
    const updated = await db
      .update(conversations)
      .set({ title: safe, updatedAt: new Date() })
      .where(and(
        eq(conversations.conversationId, conversationId),
        or(isNull(conversations.title), eq(conversations.title, "")),
      ))
      .returning({ conversationId: conversations.conversationId });
    if (updated.length === 0) return false;
    sharedTitles.invalidate(conversationId);
    titleCache.set(conversationId, safe);
    return true;
  }

  /**
   * The conversation row a turn starts from, in one read: its one-shot context
   * prompt, its summary and how far that summary reaches. Creates the row, or
   * brings its channel and user up to date, only when needed — `options` absent
   * reads without writing (automated tasks keep no conversation).
   *
   * Replaces an upsert that rewrote the row on every turn, followed by two more
   * reads of the same row, and an in-process summary cache that
   * data deletions never reached.
   */
  async openConversationTurn(
    conversationId: string,
    instanceId: InstanceSlug,
    options?: { channel: string; userIdentifier?: string; source: string },
  ): Promise<ConversationTurnContext> {
    const [row] = await conversationTurnQuery().execute({ conversationId });

    const userIdentifier = options?.userIdentifier ?? null;
    if (!options || (row && row.channel === options.channel && row.userIdentifier === userIdentifier)) {
      return {
        created: false,
        contextPrompt: row?.contextPrompt ?? null,
        summary: row?.summary ?? null,
        summaryThrough: row?.summaryThrough ?? null,
      };
    }

    const [upserted] = await db
      .insert(conversations)
      .values({ conversationId, instanceId, channel: options.channel, source: options.source, userIdentifier })
      .onConflictDoUpdate({
        target: conversations.conversationId,
        set: { channel: options.channel, userIdentifier },
      })
      .returning({
        xmax: sql<string>`xmax::text`,
        contextPrompt: conversations.contextPrompt,
        summary: conversations.summary,
        summaryThrough: conversations.summaryThrough,
      });
    return {
      created: upserted?.xmax === "0",
      contextPrompt: upserted?.contextPrompt ?? null,
      summary: upserted?.summary ?? null,
      summaryThrough: upserted?.summaryThrough ?? null,
    };
  }

  /** How far the conversation's summary reaches now (see {@link advanceSummary}). */
  async getSummaryThrough(conversationId: string): Promise<Date | null> {
    const [row] = await db
      .select({ summaryThrough: conversations.summaryThrough })
      .from(conversations)
      .where(eq(conversations.conversationId, conversationId));
    return row?.summaryThrough ?? null;
  }

  /**
   * Replace the summary and move how far it reaches, only if no other turn moved
   * it since `previousThrough` was read: two summaries computed from the same
   * starting point cannot both land, and the loser's work is dropped instead of
   * overwriting a summary that already covers more. True when it landed.
   */
  async advanceSummary(
    conversationId: string,
    summary: string,
    through: Date,
    previousThrough: Date | null,
  ): Promise<boolean> {
    const updated = await db
      .update(conversations)
      .set({ summary: stripNulString(summary), summaryThrough: through, updatedAt: new Date() })
      .where(
        and(
          eq(conversations.conversationId, conversationId),
          previousThrough
            ? eq(conversations.summaryThrough, previousThrough)
            : sql`${conversations.summaryThrough} IS NULL`,
        ),
      )
      .returning({ id: conversations.id });
    return updated.length > 0;
  }

  /**
   * Clear the context prompt for a conversation (set to NULL).
   *
   * The context prompt is populated by webhook triggers and meant to apply
   * only to the trigger turn. Callers invoke this AFTER `supervise()` returns
   * (webhook-engine post-trigger, or pipeline post-turn when the prompt had
   * been loaded) to prevent stale injection on subsequent inbound turns.
   */
  async clearContextPrompt(conversationId: string): Promise<void> {
    await db
      .update(conversations)
      .set({ contextPrompt: null })
      .where(eq(conversations.conversationId, conversationId));
  }

  /**
   * Ensure a conversation row exists. Creates one if missing (idempotent).
   * Returns `{ created: true }` when this call actually inserted the row, so
   * callers can fire `category: "conversation"` lifecycle events on first
   * sight (and stay silent on subsequent turns of the same conversation).
   *
   * Implementation: Postgres exposes `xmax = 0` on rows just inserted (no
   * previous version). For rows touched by `ON CONFLICT DO UPDATE`, `xmax`
   * holds the transaction id of the prior version. We cast to text because
   * `xid` is non-portable. If the RETURNING row is missing for any reason
   * (defensive — should not happen), we default to `created: false`.
   */
  async ensureConversation(
    conversationId: string,
    instanceId: InstanceSlug,
    options?: { channel?: string; userIdentifier?: string; source?: string; contextPrompt?: string },
  ): Promise<{ created: boolean }> {
    const channel = options?.channel ?? "web";
    const userIdentifier = options?.userIdentifier ?? null;
    const source = options?.source ?? "user";
    const contextPrompt = options?.contextPrompt ?? null;

    const result = await db
      .insert(conversations)
      .values({
        conversationId,
        instanceId,
        channel,
        source,
        userIdentifier,
        contextPrompt,
      })
      .onConflictDoUpdate({
        target: conversations.conversationId,
        set: { channel, userIdentifier, ...(contextPrompt ? { contextPrompt } : {}) },
      })
      .returning({ xmax: sql<string>`xmax::text` });

    return { created: result[0]?.xmax === "0" };
  }

  /**
   * Append messages to a conversation. A conversation that no longer exists (it
   * or its agent was deleted while the turn ran) takes nothing: rows without it
   * would be read by whoever gets its address next.
   */
  async appendMessages(
    conversationId: string,
    messages: Array<{
      /** Explicit row id. When omitted the column default (random UUID) is used. */
      id?: string;
      /** Explicit created_at. When omitted the column default (now()) is used — set it
       * to a message's true arrival time so a commit-on-success user row is not stamped
       * at end-of-turn (which also keeps the user row ordered before the assistant). */
      createdAt?: Date;
      role: string;
      content: string;
      steps?: StepDetail[];
      reasoning?: ReasoningDetail[];
      attachments?: AttachmentMeta[];
      metadata?: Record<string, unknown>;
      /** Exact LLM request payload (DEBUG mode only). NULL otherwise. */
      debugPayload?: LlmDebugPayload;
      /** The row's messages as sent to the model (exact history replay only). NULL otherwise. */
      exactReplay?: ExactReplay;
    }>,
    options?: {
      /** Other writes that must commit or roll back with these rows (the turn's state). */
      inTransaction?: (tx: DbTransaction) => Promise<void>;
    },
  ): Promise<void> {
    if (messages.length === 0) return;

    // Insert + `updated_at` bump are one transaction: the conversation list
    // orders by `updated_at` and the `updatedSince`/`updatedUntil` filters range
    // over it, so a row whose last message is newer than its `updated_at` sorts
    // stale and is missed by incremental pulls. Before this, only title/summary
    // writes moved the column — never the messages themselves.
    // The conversation row is updated before the rows are inserted: its lock
    // makes two saves of one conversation take their `seq` in the order they
    // commit, so a reader that sees a row never misses one with a lower seq.
    // A row stamped by the column default gets the transaction's `now()`.
    const userCount = messages.filter((m) => m.role === "user").length;
    const latestGiven = messages.reduce<Date | null>(
      (max, m) => (m.createdAt && (!max || m.createdAt > max) ? m.createdAt : max),
      null,
    );
    const anyDefaulted = messages.some((m) => !m.createdAt);
    const saved = await db.transaction(async (tx) => {
      await options?.inTransaction?.(tx);
      // The counters ride on the update that already runs (migration
      // conversation_message_counters).
      const conversation = await tx
        .update(conversations)
        .set({
          updatedAt: new Date(),
          messageCount: sql`${conversations.messageCount} + ${messages.length}`,
          userMessageCount: sql`${conversations.userMessageCount} + ${userCount}`,
          lastMessageAt: sql`GREATEST(${conversations.lastMessageAt}, ${latestGiven ? sql`${latestGiven.toISOString()}::timestamptz` : null}, ${anyDefaulted ? sql`now()` : null})`,
        })
        .where(eq(conversations.conversationId, conversationId))
        .returning({ id: conversations.id });
      // Rolls back `inTransaction` too: its writes belong to these messages.
      if (conversation.length === 0) tx.rollback();
      await tx.insert(conversationMessages).values(
        messages.map((m) => ({
          ...(m.id ? { id: m.id } : {}),
          ...(m.createdAt ? { createdAt: m.createdAt } : {}),
          conversationId,
          role: m.role,
          // Postgres `text` rejects NUL bytes; `jsonb` rejects NUL escapes
          // inside string values. Strip both before insert.
          content: stripNulString(m.content),
          steps: m.steps ? stripNulDeep(m.steps) : null,
          reasoning: m.reasoning ? stripNulDeep(m.reasoning) : null,
          attachments: m.attachments ? stripNulDeep(m.attachments) : null,
          metadata: m.metadata ? stripNulDeep(m.metadata) : null,
          debugPayload: m.debugPayload ? stripNulDeep(m.debugPayload) : null,
          exactReplay: m.exactReplay ? stripNulDeep(m.exactReplay) : null,
        })),
      );
      return true;
    }).catch((err: unknown) => {
      if (err instanceof TransactionRollbackError) return false;
      throw err;
    });
    if (!saved) return;
    // After the commit, so a reader woken by the signal sees the rows.
    notifyConversationChanged(conversationId);
  }

  /**
   * Record the stored copies of a saved message's attachments, which are
   * uploaded after the turn is saved. False when the message is gone (its
   * conversation was deleted meanwhile).
   */
  async setMessageAttachments(conversationId: string, messageId: string, attachments: AttachmentMeta[]): Promise<boolean> {
    const updated = await db
      .update(conversationMessages)
      .set({ attachments: stripNulDeep(attachments) })
      .where(and(eq(conversationMessages.id, messageId), eq(conversationMessages.conversationId, conversationId)))
      .returning({ id: conversationMessages.id });
    return updated.length > 0;
  }

  /**
   * The messages of a conversation that `ids` name, with what background work
   * reads from a saved turn: role, text, metadata and the stored copies of
   * their attachments. A message that is gone (its conversation was deleted)
   * is not returned.
   */
  async getMessagesById(conversationId: string, ids: string[]): Promise<SavedMessage[]> {
    if (ids.length === 0) return [];
    return db
      .select({
        id: conversationMessages.id,
        role: conversationMessages.role,
        content: conversationMessages.content,
        metadata: conversationMessages.metadata,
        attachments: conversationMessages.attachments,
      })
      .from(conversationMessages)
      .where(and(eq(conversationMessages.conversationId, conversationId), inArray(conversationMessages.id, ids)));
  }

  /**
   * Get the most recent N messages for a conversation, ordered chronologically.
   *
   * Returns ModelMessage shape for direct use by the AI gateway.
   */
  async getRecentMessages(conversationId: string, limit = 15): Promise<ModelMessage[]> {
    const rows = await db
      .select({
        role: conversationMessages.role,
        content: conversationMessages.content,
      })
      .from(conversationMessages)
      .where(eq(conversationMessages.conversationId, conversationId))
      .orderBy(...newestFirst())
      .limit(limit);

    // Reverse to chronological order and map to ModelMessage
    return rows.reverse().map((r) => ({
      role: r.role as "user" | "assistant" | "system",
      content: r.content,
    }));
  }

  /**
   * The messages after the millisecond `after` (all of them when null), oldest
   * first, at most the newest `limit`. `withSteps` adds each assistant turn's steps, for the
   * agents that replay tool results; `withExactReplay` adds each row's messages as sent, for
   * the agents that replay them exactly.
   */
  async getHistoryWindow(
    conversationId: string,
    options: { after: Date | null; limit: number; withSteps: boolean; withExactReplay?: boolean },
  ): Promise<MessageRow[]> {
    const rows = await historyWindowQuery(options.withSteps, options.withExactReplay ?? false, options.after !== null)
      .execute({ conversationId, after: options.after?.toISOString(), limit: options.limit });

    return rows.reverse().map((r) => ({
      role: r.role,
      content: r.content,
      ...("steps" in r ? { steps: (r.steps as StepDetail[] | null) ?? null } : {}),
      ...("exactReplay" in r ? { exactReplay: r.exactReplay ?? null } : {}),
      createdAt: r.createdAt ?? null,
    }));
  }

  /**
   * The oldest messages after `after` and up to `through` (both by
   * millisecond, as the history window compares), in time order, at most
   * `limit`: what a summary fold covers when the history read stopped short.
   */
  async getMessagesAfter(
    conversationId: string,
    options: { after: Date | null; through: Date; limit: number },
  ): Promise<MessageRow[]> {
    const rows = await db
      .select({ role: conversationMessages.role, content: conversationMessages.content, createdAt: conversationMessages.createdAt })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.conversationId, conversationId),
          options.after
            ? sql`${conversationMessages.createdAt} >= ${options.after.toISOString()}::timestamptz + interval '1 millisecond'`
            : undefined,
          sql`${conversationMessages.createdAt} < ${options.through.toISOString()}::timestamptz + interval '1 millisecond'`,
        ),
      )
      .orderBy(...oldestFirst())
      .limit(options.limit);
    return rows.map((r) => ({ role: r.role, content: r.content, createdAt: r.createdAt ?? null }));
  }

  /**
   * What memory extraction has not read yet: the newest messages saved after
   * where it reached (at most `limit`), with up to `context` messages before
   * them so a reply can be understood. One read. Read by `seq`, the order the
   * rows were saved in: a turn saved after a later one has older rows, which a
   * mark by created_at would skip. `through` is the seq to mark as read once
   * they are processed (null when no fresh row has one), `memoryThrough` the
   * mark the read started from.
   */
  async getMessagesToExtract(
    conversationId: string,
    options: { limit: number; context: number },
  ): Promise<{ context: MessageRow[]; fresh: MessageRow[]; through: number | null; memoryThrough: number | null }> {
    const rows = await db
      .select({
        role: conversationMessages.role,
        content: conversationMessages.content,
        createdAt: conversationMessages.createdAt,
        seq: conversationMessages.seq,
        mark: sql<string | number | null>`(
          SELECT ${conversations.memoryThroughSeq}
          FROM ${conversations} WHERE ${conversations.conversationId} = ${conversationId})`,
      })
      .from(conversationMessages)
      .where(eq(conversationMessages.conversationId, conversationId))
      .orderBy(...newestFirst())
      .limit(options.limit + options.context);

    const mark = rows[0]?.mark ?? null;
    const memoryThrough = mark == null ? null : Number(mark);
    const isFresh = (r: (typeof rows)[number]) =>
      memoryThrough === null || (r.seq !== null && r.seq > memoryThrough);
    const chronological = rows.reverse();
    const firstFresh = chronological.findIndex(isFresh);
    const freshRows = firstFresh === -1 ? [] : chronological.slice(firstFresh).filter(isFresh).slice(-options.limit);
    const contextRows = chronological.slice(0, Math.max(0, firstFresh)).filter((r) => !isFresh(r)).slice(-options.context);
    const through = freshRows.reduce<number | null>((max, r) => (r.seq !== null && (max === null || r.seq > max) ? r.seq : max), null);
    const toRow = (r: (typeof rows)[number]): MessageRow => ({ role: r.role, content: r.content, createdAt: r.createdAt ?? null });
    return { context: contextRows.map(toRow), fresh: freshRows.map(toRow), through, memoryThrough };
  }

  /**
   * Record that memory extraction has read up to `through` (a message seq),
   * only if no other extraction moved the mark since `previousThrough` was read.
   */
  async advanceMemoryThrough(conversationId: string, through: number, previousThrough: number | null): Promise<void> {
    await db
      .update(conversations)
      .set({ memoryThroughSeq: through })
      .where(
        and(
          eq(conversations.conversationId, conversationId),
          previousThrough !== null
            ? eq(conversations.memoryThroughSeq, previousThrough)
            : sql`${conversations.memoryThroughSeq} IS NULL`,
        ),
      );
  }

  /**
   * Full-text search across conversation messages.
   *
   * `scope` is required and ANDed, which it was not: with `instanceId` absent
   * this search ran over `conversation_messages` joined to every conversation in
   * the deployment, so one tenant's query matched another tenant's message text.
   */
  async searchByKeyword(
    scope: TenantScope,
    query: string,
    instanceId?: InstanceSlug,
    limit = 20,
  ): Promise<KeywordSearchResult[]> {
    // Build the tsquery from the user query (websearch syntax handles natural language)
    const tsQuery = sql`websearch_to_tsquery('simple', ${query})`;

    // Join with conversations to filter by instanceId if provided
    const instanceFilter = instanceId
      ? sql`AND c.instance_id = ${instanceId}`
      : sql``;
    const orgFilter = buildOrgScopedAgentFilterFragment(scope, "c.instance_id");

    const results = await db.execute(sql`
      SELECT
        cm.id,
        cm.conversation_id,
        cm.content,
        cm.role,
        ts_rank(cm.search_vector, ${tsQuery}) AS rank,
        cm.created_at
      FROM conversation_messages cm
      JOIN conversations c ON c.conversation_id = cm.conversation_id
      WHERE cm.search_vector @@ ${tsQuery}
        ${instanceFilter}
        ${orgFilter}
      ORDER BY rank DESC
      LIMIT ${limit}
    `);

    return (results as unknown as Array<Record<string, unknown>>).map((r) => ({
      id: r.id as string,
      conversationId: r.conversation_id as string,
      content: r.content as string,
      role: r.role as string,
      rank: r.rank as number,
      createdAt: r.created_at ? new Date(r.created_at as string) : null,
    }));
  }

  /**
   * List conversations with message count, optionally filtered by instance.
   *
   * `updatedSince`/`updatedUntil` bound the half-open window `[since, until)`
   * on `updated_at` — the field this list already sorts by and that the
   * `idx_conversations_instance_updated_id` index covers, so windowed polling
   * (e.g. an external analytics pull) stays index-supported. Note `updated_at`
   * tracks last *activity* (bumped when the post-turn summary/title regenerates),
   * not every message insert, so incremental pullers should overlap windows.
   *
   * The page is chosen first, agent by agent: each agent's newest
   * `limit + offset` conversations come from a descent of that index, and only
   * the page's rows are joined with their agent and their AI usage. Walking one
   * index over the whole table instead made an organization pay for the rows of
   * every other organization ahead of its own. `id` breaks ties, so pages
   * neither repeat nor skip a conversation.
   */
  async listConversations(options: {
    instanceId?: InstanceSlug;
    source?: string;
    /** Case-insensitive substring of the contact (email, phone number, channel handle). */
    userIdentifier?: string;
    updatedSince?: Date;
    updatedUntil?: Date;
    limit?: number;
    offset?: number;
    scope: TenantScope;
  }): Promise<{ conversations: ConversationListItem[]; total: number }> {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;

    // Filters on the conversation row, applied inside each agent's descent.
    const rowConditions: ReturnType<typeof sql>[] = [];
    if (options.source) rowConditions.push(sql`c.source = ${options.source}`);
    if (options.userIdentifier) {
      rowConditions.push(sql`c.user_identifier ILIKE ${`%${escapeLikePattern(options.userIdentifier)}%`}`);
    }
    if (options.updatedSince) rowConditions.push(sql`c.updated_at >= ${options.updatedSince.toISOString()}::timestamptz`);
    if (options.updatedUntil) rowConditions.push(sql`c.updated_at < ${options.updatedUntil.toISOString()}::timestamptz`);
    const rowFilter = rowConditions.length > 0 ? sql`AND ${sql.join(rowConditions, sql` AND `)}` : sql``;
    // Cross-org gate: an aggregate list (no instanceId) returns only caller-org
    // rows; a foreign-org instanceId param yields zero rows (ANDed at the store).
    // Applied UNCONDITIONALLY, and the scope is required: there is no absent
    // branch left to fall through to an unfiltered cross-org listing.
    const agentConditions = [tenantScopedAgentCondition(options.scope, "instances.slug")];
    if (options.instanceId) agentConditions.push(sql`instances.slug = ${options.instanceId}`);
    const agents = sql`SELECT instances.slug FROM instances WHERE ${sql.join(agentConditions, sql` AND `)}`;

    const [rows, countResult] = await Promise.all([
      // message_count is the conversation's own counter (migration
      // conversation_message_counters); a
      // fan-out join over conversation_messages would force Postgres to
      // aggregate the whole messages table before ORDER BY/LIMIT.
      db.execute(sql`
        WITH page AS (
          SELECT c.id, c.updated_at
          FROM (${agents}) a
          CROSS JOIN LATERAL (
            SELECT c.id, c.updated_at FROM conversations c
            WHERE c.instance_id = a.slug ${rowFilter}
            ORDER BY c.updated_at DESC NULLS LAST, c.id DESC
            LIMIT ${limit + offset}
          ) c
          ORDER BY c.updated_at DESC NULLS LAST, c.id DESC
          LIMIT ${limit} OFFSET ${offset}
        )
        SELECT
          c.id,
          c.conversation_id,
          c.title,
          c.summary,
          c.channel,
          c.user_identifier,
          c.instance_id,
          i.name AS instance_name,
          c.message_count AS message_count,
          COALESCE(al_agg.total_tokens, 0)::int AS total_tokens,
          COALESCE(al_agg.total_cost, 0)::real AS total_cost,
          COALESCE(al_agg.conversation_tokens, 0)::int AS conversation_tokens,
          COALESCE(al_agg.conversation_cost, 0)::real AS conversation_cost,
          COALESCE(al_agg.service_tokens, 0)::int AS service_tokens,
          COALESCE(al_agg.service_cost, 0)::real AS service_cost,
          COALESCE(al_agg.cached_input_tokens, 0)::int AS cached_input_tokens,
          COALESCE(al_agg.cache_creation_input_tokens, 0)::int AS cache_creation_input_tokens,
          c.created_at,
          c.updated_at
        FROM page p
        JOIN conversations c ON c.id = p.id
        LEFT JOIN instances i ON i.slug = c.instance_id
        LEFT JOIN LATERAL (
          SELECT SUM(al.total_tokens) AS total_tokens,
                 SUM(al.estimated_cost_usd::float8) AS total_cost,
                 SUM(al.total_tokens) FILTER (WHERE al.call_type = 'conversation') AS conversation_tokens,
                 SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'conversation') AS conversation_cost,
                 SUM(al.total_tokens) FILTER (WHERE al.call_type = 'service') AS service_tokens,
                 SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'service') AS service_cost,
                 SUM(al.cached_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cached_input_tokens,
                 SUM(al.cache_creation_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cache_creation_input_tokens
          FROM ai_logs al
          WHERE al.conversation_id = c.conversation_id
        ) al_agg ON true
        ORDER BY p.updated_at DESC NULLS LAST, p.id DESC
      `),
      db.execute(sql`
        SELECT COUNT(*)::int AS total FROM conversations c
        WHERE c.instance_id IN (${agents}) ${rowFilter}
      `),
    ]);

    const total = (countResult as unknown as Array<Record<string, unknown>>)[0]?.total as number ?? 0;

    return {
      conversations: (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
        id: r.id as string,
        conversationId: r.conversation_id as string,
        title: displayTitle(r.title as string | null),
        summary: (r.summary as string) ?? null,
        channel: (r.channel as string) ?? null,
        userIdentifier: (r.user_identifier as string) ?? null,
        instanceId: r.instance_id ? asInstanceSlug(r.instance_id as string) : null,
        instanceName: (r.instance_name as string) ?? null,
        messageCount: (r.message_count as number) ?? 0,
        totalTokens: (r.total_tokens as number) ?? 0,
        totalCost: (r.total_cost as number) ?? 0,
        conversationTokens: (r.conversation_tokens as number) ?? 0,
        conversationCost: (r.conversation_cost as number) ?? 0,
        serviceTokens: (r.service_tokens as number) ?? 0,
        serviceCost: (r.service_cost as number) ?? 0,
        cachedInputTokens: (r.cached_input_tokens as number) ?? 0,
        cacheCreationInputTokens: (r.cache_creation_input_tokens as number) ?? 0,
        createdAt: r.created_at ? new Date(r.created_at as string) : null,
        updatedAt: r.updated_at ? new Date(r.updated_at as string) : null,
      })),
      total,
    };
  }

  /**
   * Get a single conversation with metadata.
   *
   * @param scope the tenant this lookup acts in. REQUIRED: an internal caller
   *   that runs outside any request says so with `allTenantsScope(reason)`,
   *   which is a sentence review can disagree with, rather than by omitting an
   *   argument and inheriting whatever the absent branch happened to do.
   */
  async getConversation(
    conversationId: string,
    scope: TenantScope,
  ): Promise<ConversationDetail | null> {
    // Cross-org gate: scoping the lookup to the caller's org turns a foreign-org
    // conversation id into a "not found" (the controller maps null → 404).
    const orgFilter = buildOrgScopedAgentFilterFragment(scope, "c.instance_id");
    const rows = await db.execute(sql`
      SELECT
        c.id,
        c.conversation_id,
        c.title,
        c.summary,
        c.channel,
        c.user_identifier,
        c.instance_id,
        i.name AS instance_name,
        c.message_count AS message_count,
        COALESCE(al_agg.total_tokens, 0)::int AS total_tokens,
        COALESCE(al_agg.total_cost, 0)::real AS total_cost,
        COALESCE(al_agg.conversation_tokens, 0)::int AS conversation_tokens,
        COALESCE(al_agg.conversation_cost, 0)::real AS conversation_cost,
        COALESCE(al_agg.service_tokens, 0)::int AS service_tokens,
        COALESCE(al_agg.service_cost, 0)::real AS service_cost,
        COALESCE(al_agg.cached_input_tokens, 0)::int AS cached_input_tokens,
        COALESCE(al_agg.cache_creation_input_tokens, 0)::int AS cache_creation_input_tokens,
        c.created_at,
        c.updated_at
      FROM conversations c
      LEFT JOIN instances i ON i.slug = c.instance_id
      LEFT JOIN LATERAL (
        SELECT SUM(al.total_tokens) AS total_tokens,
               SUM(al.estimated_cost_usd::float8) AS total_cost,
               SUM(al.total_tokens) FILTER (WHERE al.call_type = 'conversation') AS conversation_tokens,
               SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'conversation') AS conversation_cost,
               SUM(al.total_tokens) FILTER (WHERE al.call_type = 'service') AS service_tokens,
               SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'service') AS service_cost,
               SUM(al.cached_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cached_input_tokens,
               SUM(al.cache_creation_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cache_creation_input_tokens
        FROM ai_logs al
        WHERE al.conversation_id = c.conversation_id
      ) al_agg ON true
      WHERE c.conversation_id = ${conversationId} ${orgFilter}
    `);

    const r = (rows as unknown as Array<Record<string, unknown>>)[0];
    if (!r) return null;

    return {
      id: r.id as string,
      conversationId: r.conversation_id as string,
      title: displayTitle(r.title as string | null),
      summary: (r.summary as string) ?? null,
      channel: (r.channel as string) ?? null,
      userIdentifier: (r.user_identifier as string) ?? null,
      instanceId: r.instance_id ? asInstanceSlug(r.instance_id as string) : null,
      instanceName: (r.instance_name as string) ?? null,
      messageCount: (r.message_count as number) ?? 0,
      totalTokens: (r.total_tokens as number) ?? 0,
      totalCost: (r.total_cost as number) ?? 0,
      conversationTokens: (r.conversation_tokens as number) ?? 0,
      conversationCost: (r.conversation_cost as number) ?? 0,
      serviceTokens: (r.service_tokens as number) ?? 0,
      serviceCost: (r.service_cost as number) ?? 0,
      cachedInputTokens: (r.cached_input_tokens as number) ?? 0,
      cacheCreationInputTokens: (r.cache_creation_input_tokens as number) ?? 0,
      createdAt: r.created_at ? new Date(r.created_at as string) : null,
      updatedAt: r.updated_at ? new Date(r.updated_at as string) : null,
    };
  }

  /** Get paginated messages for a conversation. */
  async getMessages(
    conversationId: string,
    options: { limit?: number; offset?: number; order?: "asc" | "desc" } = {},
  ): Promise<{ messages: MessageDetail[]; total: number }> {
    const limit = options.limit ?? 50;
    const offset = options.offset ?? 0;
    const order = options.order ?? "asc";

    const [rows, countResult] = await Promise.all([
      db
        .select({
          id: conversationMessages.id,
          role: conversationMessages.role,
          content: conversationMessages.content,
          steps: conversationMessages.steps,
          reasoning: conversationMessages.reasoning,
          attachments: conversationMessages.attachments,
          metadata: conversationMessages.metadata,
          createdAt: conversationMessages.createdAt,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.conversationId, conversationId))
        .orderBy(...(order === "desc" ? newestFirst() : oldestFirst()))
        .limit(limit)
        .offset(offset),
      db
        .select({ total: count() })
        .from(conversationMessages)
        .where(eq(conversationMessages.conversationId, conversationId)),
    ]);

    return {
      messages: rows.map((r) => ({
        id: r.id,
        role: r.role,
        content: r.content,
        steps: (r.steps as StepDetail[] | null) ?? null,
        reasoning: (r.reasoning as ReasoningDetail[] | null) ?? null,
        // The bucket is storage configuration, read only by the deletes.
        attachments:
          (r.attachments as AttachmentMeta[] | null)?.map(({ bucket: _bucket, ...attachment }) => attachment) ?? null,
        metadata: (r.metadata as Record<string, unknown> | null) ?? null,
        createdAt: r.createdAt ?? null,
      })),
      total: countResult[0]?.total ?? 0,
    };
  }

  /**
   * Fetch the heavy per-turn debug data for a single message: the captured LLM
   * request payload (DEBUG mode only), the multi-step tool trace, how the turn
   * arrived (channel, streaming, speech-to-text) and the model calls it made.
   * Scoped by conversationId so a message id cannot be read out of its
   * conversation. Returns null when the message does not exist in that conversation.
   */
  async getMessageDebug(conversationId: string, messageId: string): Promise<MessageDebug | null> {
    const [rows, traces, runs] = await Promise.all([
      db
        .select({
          debugPayload: conversationMessages.debugPayload,
          steps: conversationMessages.steps,
          content: conversationMessages.content,
          createdAt: conversationMessages.createdAt,
        })
        .from(conversationMessages)
        .where(and(eq(conversationMessages.id, messageId), eq(conversationMessages.conversationId, conversationId)))
        .limit(1),
      db
        .select()
        .from(pipelineTraces)
        .where(and(eq(pipelineTraces.messageId, messageId), eq(pipelineTraces.conversationId, conversationId)))
        .limit(1),
      readTurnRuns(conversationId, messageId),
    ]);

    const row = rows[0];
    if (!row) return null;
    const trace = traces[0];
    const steps = (row.steps as StepDetail[] | null) ?? null;
    const recorded = trace?.turnStartedAt != null || runs.modelCalls.length > 0 || runs.hookRuns.length > 0;
    // A turn from before the request path filed nothing under its message: its
    // agent call comes from the trace, t0 from when the trace closed less the
    // turn's length, and the send from when the reply was saved.
    const earlier = !recorded && trace?.createdAt ? new Date(trace.createdAt.getTime() - trace.totalMs) : null;
    const agentFromTrace: PathModelCall[] =
      !recorded && trace?.model
        ? [
            {
              id: messageId,
              callType: "conversation",
              purpose: null,
              originName: null,
              parentRef: null,
              provider: trace.provider ?? "",
              model: trace.model,
              startedAt: null,
              durationMs: trace.llmCallMs ?? 0,
              promptTokens: trace.promptTokens ?? 0,
              completionTokens: trace.completionTokens ?? 0,
              cachedInputTokens: trace.cachedInputTokens ?? 0,
              cacheCreationInputTokens: trace.cacheCreationInputTokens ?? 0,
              costUsd: roundUsd(trace.cost?.total ?? 0),
              stepCount: steps?.length || 1,
              outcome: "ok",
              errorKind: null,
              exchangeCount: 0,
            },
          ]
        : [];
    return {
      debugPayload: (row.debugPayload as LlmDebugPayload | null) ?? null,
      steps,
      content: row.content,
      turn: trace
        ? {
            channel: trace.channel,
            streaming: trace.isStreaming,
            // Only a voice turn has a transcription.
            speechToText:
              trace.sttProvider != null
                ? {
                    provider: trace.sttProvider,
                    durationMs: trace.sttDurationMs ?? null,
                    audioDurationSec: trace.audioDurationSec != null ? Number(trace.audioDurationSec) : null,
                  }
                : null,
          }
        : null,
      summary: trace
        ? {
            promptTokens: trace.promptTokens ?? 0,
            completionTokens: trace.completionTokens ?? 0,
            cachedInputTokens: trace.cachedInputTokens ?? 0,
            cacheCreationInputTokens: trace.cacheCreationInputTokens ?? 0,
            cacheCreation5mInputTokens: trace.cacheCreation5mInputTokens ?? null,
            model: trace.model ?? null,
            provider: trace.provider ?? null,
            cost: trace.cost ? roundCostBreakdown(trace.cost) : null,
            thinking: trace.thinking ?? null,
            temperature: trace.temperature ?? null,
            latency: {
              contextPrepMs: trace.contextPrepMs ?? null,
              toolBuildingMs: trace.toolBuildingMs ?? null,
              llmCallMs: trace.llmCallMs ?? null,
              totalMs: trace.totalMs ?? null,
              ttfbMs: trace.ttfbMs ?? null,
            },
          }
        : null,
      path: recorded
        ? {
            turnStartedAt: trace?.turnStartedAt?.toISOString() ?? null,
            replySentAt: trace?.replySentAt?.toISOString() ?? null,
            deliveredText: trace?.deliveredText ?? null,
            intermediateText: trace?.intermediateText ?? null,
            ...runs,
          }
        : {
            turnStartedAt: earlier?.toISOString() ?? null,
            replySentAt: earlier && row.createdAt ? row.createdAt.toISOString() : null,
            deliveredText: null,
            intermediateText: null,
            modelCalls: agentFromTrace,
            hookRuns: [],
          },
    };
  }

  /**
   * Search conversations by message content (FTS), by conversation id or by
   * contact substring (case-insensitive). Returns conversation-level results.
   *
   * The message match starts from the full-text index: one probe reads up to
   * `SEARCH_PROBE_LIMIT + 1` matching messages of the whole deployment. When it
   * gets them all, the search runs on that short list of conversations. Testing
   * every conversation of the organization against its messages instead cost
   * seconds on a large organization, and most for the rarest terms (names,
   * numbers). A term with more matches keeps the per-conversation test.
   *
   * Either way the page is ranked and cut before the snippet and the AI usage
   * are read for its rows; `id` breaks ties so pages neither repeat nor skip.
   */
  async searchConversations(
    query: string,
    options: { scope: TenantScope; instanceId?: InstanceSlug; userIdentifier?: string; limit?: number; offset?: number },
  ): Promise<{ conversations: ConversationSearchResult[]; total: number }> {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const tsQuery = sql`websearch_to_tsquery('simple', ${query})`;
    const idPattern = `%${escapeLikePattern(query)}%`;

    // Cross-org gate: a search with no instanceId stays scoped to the caller-org
    // rows; a foreign-org instanceId param yields zero rows.
    const orgFilter = buildOrgScopedAgentFilterFragment(options.scope, "c.instance_id");
    const contactFilter = options.userIdentifier
      ? sql`AND c.user_identifier ILIKE ${`%${escapeLikePattern(options.userIdentifier)}%`}`
      : sql``;
    const instanceFilter = options.instanceId
      ? sql`AND c.instance_id = ${options.instanceId} ${orgFilter} ${contactFilter}`
      : sql`${orgFilter} ${contactFilter}`;

    const probe = (await db.execute(sql`
      SELECT cm.conversation_id FROM conversation_messages cm
      WHERE cm.search_vector @@ ${tsQuery}
      LIMIT ${SEARCH_PROBE_LIMIT + 1}
    `)) as unknown as Array<{ conversation_id: string }>;
    const messageMatch = probe.length <= SEARCH_PROBE_LIMIT
      ? sql`c.conversation_id = ANY(${sql.param([...new Set(probe.map((r) => r.conversation_id))])}::text[])`
      : sql`EXISTS (
          SELECT 1 FROM conversation_messages cmx
          WHERE cmx.conversation_id = c.conversation_id
            AND cmx.search_vector @@ ${tsQuery}
        )`;
    const matchFilter = sql`(
      c.conversation_id ILIKE ${idPattern}
      OR c.user_identifier ILIKE ${idPattern}
      OR ${messageMatch}
    )`;

    const [rows, countResult] = await Promise.all([
      db.execute(sql`
        WITH page AS (
          SELECT
            c.id,
            c.updated_at,
            COUNT(cm.id)::int AS match_count,
            MAX(ts_rank(cm.search_vector, ${tsQuery})) AS rank
          FROM conversations c
          LEFT JOIN conversation_messages cm ON cm.conversation_id = c.conversation_id
            AND cm.search_vector @@ ${tsQuery}
          WHERE ${matchFilter} ${instanceFilter}
          GROUP BY c.id
          ORDER BY rank DESC NULLS LAST, c.updated_at DESC NULLS LAST, c.id DESC
          LIMIT ${limit} OFFSET ${offset}
        )
        SELECT
          c.id,
          c.conversation_id,
          c.title,
          c.summary,
          c.channel,
          c.user_identifier,
          c.instance_id,
          i.name AS instance_name,
          p.match_count,
          (SELECT cm2.content FROM conversation_messages cm2
           WHERE cm2.conversation_id = c.conversation_id
             AND cm2.search_vector @@ ${tsQuery}
           ORDER BY ts_rank(cm2.search_vector, ${tsQuery}) DESC
           LIMIT 1
          ) AS best_snippet,
          c.message_count AS message_count,
          COALESCE(al_agg.total_tokens, 0)::int AS total_tokens,
          COALESCE(al_agg.total_cost, 0)::real AS total_cost,
          COALESCE(al_agg.conversation_tokens, 0)::int AS conversation_tokens,
          COALESCE(al_agg.conversation_cost, 0)::real AS conversation_cost,
          COALESCE(al_agg.service_tokens, 0)::int AS service_tokens,
          COALESCE(al_agg.service_cost, 0)::real AS service_cost,
          COALESCE(al_agg.cached_input_tokens, 0)::int AS cached_input_tokens,
          COALESCE(al_agg.cache_creation_input_tokens, 0)::int AS cache_creation_input_tokens,
          c.created_at,
          c.updated_at
        FROM page p
        JOIN conversations c ON c.id = p.id
        LEFT JOIN instances i ON i.slug = c.instance_id
        LEFT JOIN LATERAL (
          SELECT SUM(al.total_tokens) AS total_tokens,
                 SUM(al.estimated_cost_usd::float8) AS total_cost,
                 SUM(al.total_tokens) FILTER (WHERE al.call_type = 'conversation') AS conversation_tokens,
                 SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'conversation') AS conversation_cost,
                 SUM(al.total_tokens) FILTER (WHERE al.call_type = 'service') AS service_tokens,
                 SUM(al.estimated_cost_usd::float8) FILTER (WHERE al.call_type = 'service') AS service_cost,
                 SUM(al.cached_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cached_input_tokens,
                 SUM(al.cache_creation_input_tokens) FILTER (WHERE al.call_type = 'conversation') AS cache_creation_input_tokens
          FROM ai_logs al
          WHERE al.conversation_id = c.conversation_id
        ) al_agg ON true
        ORDER BY p.rank DESC NULLS LAST, p.updated_at DESC NULLS LAST, p.id DESC
      `),
      db.execute(sql`
        SELECT COUNT(*)::int AS total
        FROM conversations c
        WHERE ${matchFilter} ${instanceFilter}
      `),
    ]);

    const total = (countResult as unknown as Array<Record<string, unknown>>)[0]?.total as number ?? 0;

    return {
      conversations: (rows as unknown as Array<Record<string, unknown>>).map((r) => ({
        id: r.id as string,
        conversationId: r.conversation_id as string,
        title: displayTitle(r.title as string | null),
        summary: (r.summary as string) ?? null,
        channel: (r.channel as string) ?? null,
        userIdentifier: (r.user_identifier as string) ?? null,
        instanceId: r.instance_id ? asInstanceSlug(r.instance_id as string) : null,
        instanceName: (r.instance_name as string) ?? null,
        matchCount: (r.match_count as number) ?? 0,
        bestSnippet: (r.best_snippet as string) ?? "",
        messageCount: (r.message_count as number) ?? 0,
        totalTokens: (r.total_tokens as number) ?? 0,
        totalCost: (r.total_cost as number) ?? 0,
        conversationTokens: (r.conversation_tokens as number) ?? 0,
        conversationCost: (r.conversation_cost as number) ?? 0,
        serviceTokens: (r.service_tokens as number) ?? 0,
        serviceCost: (r.service_cost as number) ?? 0,
        cachedInputTokens: (r.cached_input_tokens as number) ?? 0,
        cacheCreationInputTokens: (r.cache_creation_input_tokens as number) ?? 0,
        createdAt: r.created_at ? new Date(r.created_at as string) : null,
        updatedAt: r.updated_at ? new Date(r.updated_at as string) : null,
      })),
      total,
    };
  }

  /**
   * Get per-message metadata (tokens, cache, model, cost) by correlating
   * messages with pipeline_traces. Prefers the robust message_id link when any
   * trace carries it; falls back to positional (ordinal) matching for
   * fully-legacy conversations whose traces predate the message_id column.
   */
  async getMessageTokenStats(
    conversationId: string,
  ): Promise<Record<string, MessageMetadata>> {
    const [msgs, traces] = await Promise.all([
      db
        .select({
          id: conversationMessages.id,
          role: conversationMessages.role,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.conversationId, conversationId))
        .orderBy(...oldestFirst()),
      db
        .select({
          messageId: pipelineTraces.messageId,
          promptTokens: pipelineTraces.promptTokens,
          completionTokens: pipelineTraces.completionTokens,
          cachedInputTokens: pipelineTraces.cachedInputTokens,
          cacheCreationInputTokens: pipelineTraces.cacheCreationInputTokens,
          cacheCreation5mInputTokens: pipelineTraces.cacheCreation5mInputTokens,
          model: pipelineTraces.model,
          provider: pipelineTraces.provider,
          cost: pipelineTraces.cost,
          thinking: pipelineTraces.thinking,
          temperature: pipelineTraces.temperature,
          contextPrepMs: pipelineTraces.contextPrepMs,
          toolBuildingMs: pipelineTraces.toolBuildingMs,
          llmCallMs: pipelineTraces.llmCallMs,
          totalMs: pipelineTraces.totalMs,
          ttfbMs: pipelineTraces.ttfbMs,
        })
        .from(pipelineTraces)
        .where(eq(pipelineTraces.conversationId, conversationId))
        .orderBy(asc(pipelineTraces.createdAt)),
    ]);

    // Group messages into exchanges (user → optional assistant)
    const exchanges: Array<{ userId: string; assistantId?: string }> = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role === "user") {
        const exchange: { userId: string; assistantId?: string } = { userId: msgs[i].id };
        if (i + 1 < msgs.length && msgs[i + 1].role === "assistant") {
          exchange.assistantId = msgs[i + 1].id;
        }
        exchanges.push(exchange);
      }
    }

    type Trace = (typeof traces)[number];
    const result: Record<string, MessageMetadata> = {};
    // The user message shows the turn's input tokens; the assistant message
    // carries the full turn telemetry (input + output + cache + model + cost)
    // so its per-message pill bar can render the input/cache/output split.
    const assign = (ex: { userId: string; assistantId?: string }, trace: Trace) => {
      result[ex.userId] = { promptTokens: trace.promptTokens ?? 0, completionTokens: 0 };
      if (ex.assistantId) {
        result[ex.assistantId] = {
          promptTokens: trace.promptTokens ?? 0,
          completionTokens: trace.completionTokens ?? 0,
          cachedInputTokens: trace.cachedInputTokens ?? 0,
          cacheCreationInputTokens: trace.cacheCreationInputTokens ?? 0,
          cacheCreation5mInputTokens: trace.cacheCreation5mInputTokens ?? null,
          model: trace.model ?? null,
          provider: trace.provider ?? null,
          cost: trace.cost ? roundCostBreakdown(trace.cost) : null,
          thinking: trace.thinking ?? null,
          temperature: trace.temperature ?? null,
          latency: {
            contextPrepMs: trace.contextPrepMs ?? null,
            toolBuildingMs: trace.toolBuildingMs ?? null,
            llmCallMs: trace.llmCallMs ?? null,
            totalMs: trace.totalMs ?? null,
            ttfbMs: trace.ttfbMs ?? null,
          },
        };
      }
    };

    if (traces.some((t) => t.messageId != null)) {
      // Robust path: link each exchange's assistant message to its trace by id.
      const byMessageId = new Map<string, Trace>();
      for (const t of traces) if (t.messageId) byMessageId.set(t.messageId, t);
      for (const ex of exchanges) {
        const trace = ex.assistantId ? byMessageId.get(ex.assistantId) : undefined;
        if (trace) assign(ex, trace);
      }
    } else {
      // Legacy fallback: 1:1 positional match (traces predate message_id).
      for (let i = 0; i < exchanges.length; i++) {
        const trace = traces[i];
        if (!trace) break;
        assign(exchanges[i], trace);
      }
    }

    return result;
  }

  /** Replace the exact messages summarized, only if they are all still present. */
  async replaceOldestMessages(conversationId: string, messageIds: string[], summary: string): Promise<boolean> {
    if (messageIds.length === 0 || new Set(messageIds).size !== messageIds.length) return false;
    return db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from ${conversations} where ${conversations.conversationId} = ${conversationId} for update`);
      const existing = await tx.select({ id: conversationMessages.id }).from(conversationMessages)
        .where(and(eq(conversationMessages.conversationId, conversationId), inArray(conversationMessages.id, messageIds)));
      if (existing.length !== messageIds.length) return false;
      const deleted = await tx.delete(conversationMessages)
        .where(and(eq(conversationMessages.conversationId, conversationId), inArray(conversationMessages.id, messageIds)))
        .returning({ role: conversationMessages.role });
      if (deleted.length !== messageIds.length) throw new Error("History changed during compaction");
      const deletedUser = deleted.filter((r) => r.role === "user").length;

      const [summaryRow] = await tx.insert(conversationMessages).values({
        conversationId,
        role: "system",
        content: `[Room history summary]\n${summary}`,
      }).returning({ createdAt: conversationMessages.createdAt });
      // Keep the message counters exact: N rows out, one summary in.
      await tx
        .update(conversations)
        .set({
          messageCount: sql`${conversations.messageCount} - ${deleted.length} + 1`,
          userMessageCount: sql`${conversations.userMessageCount} - ${deletedUser}`,
          ...(summaryRow?.createdAt
            ? { lastMessageAt: sql`GREATEST(${conversations.lastMessageAt}, ${summaryRow.createdAt.toISOString()}::timestamptz)` }
            : {}),
        })
        .where(eq(conversations.conversationId, conversationId));
      return true;
    });
  }

  /** Delete a conversation and all its messages (atomic). */
  /**
   * Whether this conversation belongs to the given tenant, decided INSIDE the
   * caller's transaction and under a row lock.
   *
   * The mutations below key every statement on `conversation_id` alone, across
   * nine tables. Their safety used to rest entirely on the controller having run
   * `loadConversationScoped` a few lines earlier: an ordering no type checked, no
   * test pinned, and no second caller inherited — the reset hook calls
   * `renameConversation` without it. The check belongs where the rows are, so
   * that forgetting it is not something a caller can do.
   *
   * `for update` matters: without the lock a concurrent rename could move the row
   * between this check and the statements that follow it.
   */
  private async conversationInTenant(
    tx: DbTransaction,
    conversationId: string,
    scope: TenantScope,
  ): Promise<boolean> {
    const tenantFilter = buildOrgScopedAgentFilterFragment(scope, "c.instance_id");
    const rows = await tx.execute(sql`
      select 1
      from conversations c
      where c.conversation_id = ${conversationId} ${tenantFilter}
      for update
    `);
    return (rows as unknown as Array<Record<string, unknown>>).length > 0;
  }

  /**
   * An A2A conversation's tasks are keyed by the context id its conversation id
   * ends with. They follow a new A2A id; a new id of another shape has no
   * context id, and they are dropped, as deleting the conversation would.
   */
  private async renameA2aTasks(tx: DbTransaction, conversationId: string, newConversationId: string): Promise<void> {
    const [conversation] = await tx.select({ instanceId: conversations.instanceId }).from(conversations)
      .where(eq(conversations.conversationId, conversationId));
    const slug = conversation?.instanceId;
    const prefix = `${slug}:agent:a2a:`;
    if (!slug || !conversationId.startsWith(prefix)) return;
    const tasks = and(eq(a2aTasks.slug, slug), eq(a2aTasks.contextId, conversationId.slice(prefix.length)));
    if (!newConversationId.startsWith(prefix)) {
      await tx.delete(a2aTasks).where(tasks);
      return;
    }
    const contextId = newConversationId.slice(prefix.length);
    await tx
      .update(a2aTasks)
      .set({ contextId, task: sql`jsonb_set(${a2aTasks.task}, '{contextId}', to_jsonb(${contextId}::text))` })
      .where(tasks);
  }

  /**
   * Rename a conversation's stable text key across every table that stores it,
   * optionally updating the title. Mirrors the `deleteConversation` cascade's
   * table set — UPDATE instead of DELETE — so nothing is orphaned and the
   * renamed conversation stays fully browsable. When `newConversationId` equals
   * `conversationId` only the title is touched. Runs in one transaction; the
   * caller guarantees the new id is free (the unique constraint is the backstop).
   *
   * Side effect by design: renaming a channel conversation away from its
   * canonical `<slug>:<channel>:<identity>` key means the next inbound message
   * recomputes that key, finds no rows, and starts a fresh conversation — a
   * "reset" that preserves the archived history.
   */
  async renameConversation(
    conversationId: string,
    newConversationId: string,
    scope: TenantScope,
    title?: string,
  ): Promise<boolean> {
    const idChanged = newConversationId !== conversationId;
    return db.transaction(async (tx) => {
      if (!(await this.conversationInTenant(tx, conversationId, scope))) return false;
      if (idChanged) {
        await tx
          .update(conversationMessages)
          .set({ conversationId: newConversationId })
          .where(eq(conversationMessages.conversationId, conversationId));
        await tx
          .update(aiLogs)
          .set({ conversationId: newConversationId })
          .where(eq(aiLogs.conversationId, conversationId));
        await tx
          .update(pipelineTraces)
          .set({ conversationId: newConversationId })
          .where(eq(pipelineTraces.conversationId, conversationId));
        await tx
          .update(toolAuditLogs)
          .set({ conversationId: newConversationId })
          .where(eq(toolAuditLogs.conversationId, conversationId));
        await tx
          .update(hookExecutions)
          .set({ conversationId: newConversationId })
          .where(eq(hookExecutions.conversationId, conversationId));
        await tx
          .update(modelExchanges)
          .set({ conversationId: newConversationId })
          .where(eq(modelExchanges.conversationId, conversationId));
        await tx
          .update(principalSecrets)
          .set({ scopeKey: newConversationId })
          .where(and(eq(principalSecrets.scope, "conversation"), eq(principalSecrets.scopeKey, conversationId)));
        await this.renameA2aTasks(tx, conversationId, newConversationId);
        await tx
          .update(memories)
          .set({ sourceConversationId: newConversationId })
          .where(eq(memories.sourceConversationId, conversationId));
        await tx
          .update(conversationState)
          .set({ scopeKey: newConversationId })
          .where(
            and(
              eq(conversationState.scope, "conversation"),
              eq(conversationState.scopeKey, conversationId),
            ),
          );
      }

      const result = await tx
        .update(conversations)
        .set({
          ...(idChanged ? { conversationId: newConversationId } : {}),
          ...(title !== undefined ? { title: stripNulString(title) } : {}),
          updatedAt: new Date(),
        })
        .where(eq(conversations.conversationId, conversationId))
        .returning();

      // Caches are keyed by the id — drop stale entries for both old and new.
      sharedTitles.invalidate(conversationId);
      sharedTitles.invalidate(newConversationId);

      return result.length > 0;
    });
  }

  async deleteConversation(conversationId: string, scope: TenantScope): Promise<boolean> {
    return db.transaction(async (tx) => {
      if (!(await this.conversationInTenant(tx, conversationId, scope))) return false;
      const [conversation] = await tx.select({ instanceId: conversations.instanceId }).from(conversations)
        .where(eq(conversations.conversationId, conversationId));
      const prefix = `${conversation?.instanceId}:agent:a2a:`;
      if (conversation?.instanceId && conversationId.startsWith(prefix)) {
        await tx.delete(a2aTasks).where(and(
          eq(a2aTasks.slug, conversation.instanceId),
          eq(a2aTasks.contextId, conversationId.slice(prefix.length)),
        ));
      }
      // Drop everything tied to this conversation_id in one transaction so the
      // UI counters (token totals, traces, audit) match what's actually visible.
      // Tables intentionally left alone:
      //   - instance_room: not a per-conversation FK (one-to-one with instance)
      //   - scheduled_task_runs: independent execution history
      await tx
        .delete(conversationMessages)
        .where(eq(conversationMessages.conversationId, conversationId));
      await tx.delete(aiLogs).where(eq(aiLogs.conversationId, conversationId));
      await tx
        .delete(pipelineTraces)
        .where(eq(pipelineTraces.conversationId, conversationId));
      await tx
        .delete(toolAuditLogs)
        .where(eq(toolAuditLogs.conversationId, conversationId));
      // Hook execution telemetry — per-conversation, dropped with it.
      await tx
        .delete(hookExecutions)
        .where(eq(hookExecutions.conversationId, conversationId));
      // Raw model exchanges (debug): the prompts of the conversation.
      await tx
        .delete(modelExchanges)
        .where(eq(modelExchanges.conversationId, conversationId));
      // Memories extracted from this conversation: drop them too, so deleting a
      // conversation leaves no derived facts behind (right-to-be-forgotten).
      await tx
        .delete(memories)
        .where(eq(memories.sourceConversationId, conversationId));
      // Conversation state store (per-conversation KV, incl. trusted channel
      // identity) — drop it so deleting a conversation leaves no derived state.
      await tx
        .delete(conversationState)
        .where(
          and(
            eq(conversationState.scope, "conversation"),
            eq(conversationState.scopeKey, conversationId),
          ),
        );
      // principal_secrets (encrypted per-conversation OAuth tokens) share the
      // conversation scope/scope_key keying — drop them too so deleting a
      // conversation leaves no third-party access behind (right-to-be-forgotten).
      await tx
        .delete(principalSecrets)
        .where(
          and(
            eq(principalSecrets.scope, "conversation"),
            eq(principalSecrets.scopeKey, conversationId),
          ),
        );

      const result = await tx
        .delete(conversations)
        .where(eq(conversations.conversationId, conversationId))
        .returning();

      sharedTitles.invalidate(conversationId);
      return result.length > 0;
    });
  }
}

export const conversationStore = new ConversationStore();
