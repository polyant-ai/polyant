// SPDX-License-Identifier: AGPL-3.0-or-later

import { pgTable, uuid, varchar, text, timestamp, boolean, jsonb, integer, real, index } from "drizzle-orm/pg-core";
import { workspaces } from "../organizations/organization.schema.js";
import type { IntermediateTextPolicy } from "../ai-gateway/intermediate-text.js";
import type { ReasoningLevel } from "../ai-gateway/model-catalog.js";
import type { LangSmithRegion } from "../ai-gateway/langsmith-regions.js";
import type { ToolHistoryReplay } from "../conversations/tool-history.js";
import { ACTIVE_AGENT_STATUS } from "./agent-status.js";

/** Permanent identity of one agent, maintained by the instances lifecycle trigger. */
export const agentIdentities = pgTable("agent_identities", {
  id: uuid("id").primaryKey(),
  slug: text("slug").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

export const instances = pgTable("instances", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: varchar("slug", { length: 100 }).notNull().unique(),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  status: varchar("status", { length: 20 }).notNull().default(ACTIVE_AGENT_STATUS),
  provider: varchar("provider", { length: 50 }),
  model: text("model"),
  memoryEnabled: boolean("memory_enabled").notNull().default(false),
  knowledgeEnabled: boolean("knowledge_enabled").notNull().default(false),
  langsmithEnabled: boolean("langsmith_enabled").notNull().default(false),
  langsmithProject: varchar("langsmith_project", { length: 255 }),
  /** The LangSmith Cloud region the agent's key belongs to: where its traces are sent. */
  langsmithRegion: varchar("langsmith_region", { length: 20 }).$type<LangSmithRegion>().notNull().default("us"),
  /** The LangSmith workspace the traces go to. NULL: the one the key is tied to. */
  langsmithWorkspaceId: uuid("langsmith_workspace_id"),
  authEnabled: boolean("auth_enabled").notNull().default(true),
  thinkingEnabled: boolean("thinking_enabled").notNull().default(false),
  // Reasoning intensity when thinkingEnabled. Currently consumed only by the
  // Nebius provider (maps to reasoning_effort). Portable set: low|medium|high.
  thinkingLevel: text("thinking_level").$type<ReasoningLevel>().notNull().default("medium"),
  temperature: real("temperature"), // nullable; null = use the provider default
  // Ask the provider for fast mode; honoured only on a model the catalog prices in it.
  fastMode: boolean("fast_mode").notNull().default(false),
  /**
   * When true, the current conversation state store is rendered (read-only) into
   * the supervisor system prompt so the model can see known facts. Default false
   * keeps the state purely tool-to-tool (see conversations/state.buffer.ts).
   */
  stateInPromptEnabled: boolean("state_in_prompt_enabled").notNull().default(false),
  /**
   * When true, the current date/time is injected into every turn as a
   * <current_datetime> tag (per-turn volatile tail, outside the cached prefix).
   * Default true preserves prior behaviour (the removed 08-datetime prompt
   * section was seeded on by default). Off = time-agnostic assistant.
   */
  datetimeInjectionEnabled: boolean("datetime_injection_enabled").notNull().default(true),
  /**
   * How this agent formats the date and time it injects, and how it decides two
   * memories are the same fact. NULL on any of them means "not set here" and
   * falls back to the shipped default — see `instances/agent-settings.ts`, which
   * holds those defaults and is the one place they are resolved.
   *
   * They are per-agent because two agents on one installation legitimately
   * differ: one serving Italian customers and one serving German customers want
   * different formatting, and the dedup threshold is a property of an agent's
   * memory rather than of the host.
   */
  datetimeTimezone: text("datetime_timezone"),
  datetimeLocale: text("datetime_locale"),
  dedupSimilarityThreshold: real("dedup_similarity_threshold"),
  /**
   * How this agent collapses a burst of inbound fragments: the coalescing
   * window, the delay before the typing indicator, and the cap on
   * cancel-and-restart cycles. NULL falls back to `DEFAULT_MESSAGE_TIMINGS` in
   * `instances/agent-settings.ts`.
   *
   * These shape conversational UX, not capacity: a support agent and a booking
   * agent want different windows. Zero is a legitimate value for all three (no
   * debounce, no typing delay, no restart), which is why the constraint is
   * non-negative rather than positive.
   */
  messageSoftDebounceMs: integer("message_soft_debounce_ms"),
  messageTypingDelayMs: integer("message_typing_delay_ms"),
  messageMaxRestarts: integer("message_max_restarts"),
  /**
   * Per-instance prompt-cache switch. Off skips ALL cache markers (Anthropic
   * `cacheControl` / Bedrock `cachePoint`) so the provider never pays a cache
   * write; on caches at `cacheTtl`. Default on = prior behaviour. No effect on
   * OpenAI (automatic caching) or Nebius (no cache API).
   */
  cacheEnabled: boolean("cache_enabled").notNull().default(true),
  /** Cross-turn Anthropic cache TTL: "5m" or "1h" (default "1h"). Bedrock is 5m regardless. */
  cacheTtl: text("cache_ttl").notNull().default("1h"),
  /**
   * Also cache the current user turn on the first step of a multi-step turn, so
   * the next step reads it instead of paying it again. Pays off when turns
   * usually take two or more steps and the user turn is large; an agent that
   * mostly answers in one step pays a cache write it never reads. Default off =
   * prior behaviour. Anthropic and Bedrock only (see `makeStepMarker`).
   */
  cacheUserTurn: boolean("cache_user_turn").notNull().default(false),
  /**
   * What becomes of text the model writes in a step that also calls a tool:
   * "discard", "progress" or "reply" (see ai-gateway/intermediate-text.ts). NULL
   * = never chosen: the reply is the last step's text, a stream shows every
   * step's text, and the prompt says nothing about it.
   */
  intermediateText: text("intermediate_text").$type<IntermediateTextPolicy>(),
  /** Gates A2A (Agent2Agent) server exposure for this instance. Default false — opt-in. */
  a2aEnabled: boolean("a2a_enabled").notNull().default(false),
  /**
   * When true, prior-turn tool calls + results are reconstructed (truncated) into
   * the model's cross-turn history so it "remembers" what tools returned. Default
   * false keeps the history text-only (see conversations/store.ts getRecentMessages).
   */
  toolResultsInHistoryEnabled: boolean("tool_results_in_history_enabled").notNull().default(false),
  /**
   * How earlier turns are replayed when `toolResultsInHistoryEnabled` is on:
   * "compact" (default) rebuilds them from `steps` with truncated results;
   * "exact" replays them as they were sent, so the provider's prompt cache can
   * read the history (see conversations/tool-history.ts). Ignored when the flag is off.
   */
  toolHistoryReplay: text("tool_history_replay").$type<ToolHistoryReplay>().notNull().default("compact"),
  /**
   * When true, the engine keeps the raw model exchanges of each turn
   * (`model_exchanges`), from which the message Debug panel rebuilds the system
   * prompt, messages and tool definitions. Default false — this is heavy and
   * stores PII at rest. Older rows may still carry `conversation_messages.debug_payload`.
   */
  debugEnabled: boolean("debug_enabled").notNull().default(false),
  /**
   * When true, files a user sends (photos, documents, voice notes) are copied to
   * the agent's own bucket (`s3_bucket_name`, `aws_region` and its static keys)
   * so the conversation view can reopen them. Default false: holding end users'
   * files is a decision about personal data, separate from configuring a bucket.
   * The model sees an attachment inline either way.
   */
  attachmentStorageEnabled: boolean("attachment_storage_enabled").notNull().default(false),
  /**
   * GDPR opt-out: when enabled, an end user who sends one of `optoutStopKeywords`
   * is recorded as opted-out (per contact, in `contact_optouts`) and receives no
   * further messages until they send one of `optoutResumeKeywords`. Enforcement is
   * deterministic (pre-LLM gate + outbound suppression) — never the LLM.
   */
  optoutEnabled: boolean("optout_enabled").notNull().default(false),
  optoutStopKeywords: jsonb("optout_stop_keywords").$type<string[]>().notNull().default(["STOP"]),
  optoutResumeKeywords: jsonb("optout_resume_keywords").$type<string[]>().notNull().default(["START"]),
  /** Sent once when a contact opts out. NULL/empty = no confirmation message. */
  optoutClosingMessage: text("optout_closing_message"),
  /** Sent once when a contact resumes. NULL/empty = no confirmation message. */
  optoutResumeMessage: text("optout_resume_message"),
  /** When true, an informational opt-out hint is injected into the supervisor prompt. */
  optoutInjectPromptHint: boolean("optout_inject_prompt_hint").notNull().default(true),
  /**
   * Web channel call context: state key → dot-path into the `context` object a
   * `chat/stream` request may carry, projected onto the conversation state before
   * the turn. Empty = the web channel accepts no context.
   */
  webContextFieldMapping: jsonb("web_context_field_mapping").$type<Record<string, string>>().notNull().default({}),
  icon: text("icon"),
  sttProvider: text("stt_provider").notNull().default("disabled"),
  embeddingDim: integer("embedding_dim").notNull().default(1536),
  /**
   * Embedding provider, chosen INDEPENDENTLY of the chat `provider` (Anthropic
   * has no embeddings API, so an agent chatting there embeds elsewhere). Allowed
   * values are whatever the deployment serves — the two built in plus any
   * registered at boot — validated by the API, not by this column. Backfilled
   * from the chat provider by migration 0052 so existing instances keep their
   * embedding space. Changing it abandons the old vectors and wipes memories +
   * knowledge (vectors are provider-specific) — see embedding-reset.service.ts.
   */
  embeddingProvider: varchar("embedding_provider", { length: 20 }).notNull().default("openai"),
  /**
   * Owning workspace (RBAC tenancy). Backfilled to the default workspace by
   * migration 0051 and set NOT NULL there. Every agent belongs to exactly one
   * workspace; ON DELETE RESTRICT keeps a workspace undeletable while it holds
   * agents. The `instance -> agent` table rename is deferred to a later stream.
   */
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (table) => [index("idx_instances_workspace").on(table.workspaceId)]);

/**
 * A slug a deleted agent freed, held back for a while (`AGENT_SLUG_QUARANTINE_MS`):
 * conversations, A2A callers, channel webhooks and running work still name the
 * agent by its slug, and another agent taking it at once would receive what was
 * meant for the deleted one. Written in the transaction that deletes the agent;
 * expired rows are deleted by the daily housekeeping.
 */
export const freedAgentSlugs = pgTable(
  "freed_agent_slugs",
  {
    slug: varchar("slug", { length: 100 }).primaryKey(),
    freedAt: timestamp("freed_at", { withTimezone: true }).notNull().defaultNow(),
    /** The agent that held it; kept after that agent is gone, so no foreign key. */
    previousAgentId: uuid("previous_agent_id").notNull(),
  },
  (table) => [index("idx_freed_agent_slugs_freed_at").on(table.freedAt)],
);
