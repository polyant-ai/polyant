// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LocalizedText } from "./i18n/localized-text";

// ── Users ───────────────────────────────────────────────────────────

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  /**
   * The deployment-level platform-admin flag. `role` has left this DTO: the
   * engine's `/api/users` no longer returns it, only accepts it (deprecated,
   * one-release wire alias on write). See `users.service.ts`'s
   * `readPlatformAdminFlag`.
   */
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
  hasPassword: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CreateUserResponse {
  user: AdminUser;
  generatedPassword?: string;
}

export interface ResetPasswordResponse {
  user: AdminUser;
  generatedPassword: string;
}

// ── Organization members (RBAC) ─────────────────────────────────────

/** The four OSS system roles, highest-privilege first. */
export type MemberRole = "owner" | "admin" | "member" | "viewer";

export const MEMBER_ROLES: readonly MemberRole[] = [
  "owner",
  "admin",
  "member",
  "viewer",
];

export interface OrganizationMember {
  userId: string;
  email: string;
  name: string | null;
  /** Org-scope system role key, or null when the user holds no org-scope role. */
  roleKey: MemberRole | null;
}

// ── Management API keys ─────────────────────────────────────────────

/** A management API key as listed. The secret is never returned after creation. */
export interface ManagementApiKey {
  id: string;
  name: string;
  permissions: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** The creation response: the only time the plaintext token is available. */
export interface CreatedManagementApiKey {
  key: ManagementApiKey;
  token: string;
}

// ── Instances ───────────────────────────────────────────────────────

/** The three policies for text written alongside a tool call (see the engine's ai-gateway/intermediate-text.ts). */
export type IntermediateTextPolicy = "discard" | "progress" | "reply";

/** The LangSmith Cloud regions the engine accepts (`ai-gateway/langsmith-regions.ts`). */
export type LangSmithRegion = "us" | "eu" | "apac" | "aws-us" | "azure-us";

/** What LangSmith says of a key (the engine's `ai-gateway/langsmith-key.ts`). */
export type LangSmithKeyLookup =
  | { status: "found"; region: LangSmithRegion; workspaces: { id: string; name: string }[]; canTrace: boolean }
  | { status: "rejected" }
  | { status: "unreachable" };

export interface Instance {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: string;
  provider: string | null;
  model: string | null;
  /** Values the runtime uses after applying its provider and standard-tier fallback. */
  effectiveProvider: string;
  effectiveModel: string;
  memoryEnabled: boolean;
  knowledgeEnabled: boolean;
  langsmithEnabled: boolean;
  langsmithProject: string | null;
  langsmithRegion: LangSmithRegion;
  /** The LangSmith workspace traces go to; null: the one the key is tied to. */
  langsmithWorkspaceId: string | null;
  authEnabled: boolean;
  /**
   * User preference for extended thinking on the model. Persisted as-is
   * across model changes; the engine's runtime gate ignores it when the
   * selected model is not thinking-capable.
   */
  thinkingEnabled: boolean;
  /**
   * Reasoning intensity when thinking is on (low|medium|high). Currently applied
   * only by the Nebius provider. Optional/defaulted for backward compatibility.
   */
  thinkingLevel?: string;
  /**
   * Sampling temperature (0–2). Null means "use the engine default". Ignored
   * at runtime when the selected model does not support temperature (e.g.
   * reasoning/o-series models). Optional for backward compatibility with
   * instances that pre-date this field.
   */
  temperature?: number | null;
  /** Ask the provider for fast mode; applied only on a model whose catalog entry has `fastMultiplier`. */
  fastMode?: boolean;
  /** Whether the effective model runs in fast mode: `fastMode` on a model the catalog prices fast. */
  effectiveFastMode?: boolean;
  /** When true, the conversation state store is rendered read-only into the system prompt. */
  stateInPromptEnabled: boolean;
  /** When true, the current date/time is injected into every turn. */
  datetimeInjectionEnabled: boolean;
  /**
   * Six behaviours that used to be deployment configuration. `null` means the
   * agent declares none and the deployment default applies — so the panel must
   * keep null visible as an empty field, never fill it in with the default.
   */
  datetimeTimezone: string | null;
  datetimeLocale: string | null;
  dedupSimilarityThreshold: number | null;
  messageSoftDebounceMs: number | null;
  messageTypingDelayMs: number | null;
  messageMaxRestarts: number | null;
  /** Per-instance prompt-cache switch (off skips cache markers → no cache write). */
  cacheEnabled: boolean;
  /** Cross-turn Anthropic cache TTL ("5m" | "1h"). */
  cacheTtl: string;
  /** Also cache the current user turn on the first step of a multi-step turn (Anthropic/Bedrock). */
  cacheUserTurn?: boolean;
  /**
   * What becomes of text the model writes alongside a tool call. null = never
   * chosen: each channel keeps its own behaviour and the prompt says nothing.
   */
  intermediateText: IntermediateTextPolicy | null;
  /** When true, the instance is exposed over the inbound A2A (Agent2Agent) protocol. */
  a2aEnabled: boolean;
  /** When true, prior-turn tool results are replayed (truncated) into the model's history. */
  toolResultsInHistoryEnabled: boolean;
  /**
   * How earlier turns are replayed when tool results are in history: "compact"
   * rebuilds them with truncated results, "exact" replays them as they were sent.
   */
  toolHistoryReplay: "compact" | "exact";
  /** When true, the exact LLM request payload is persisted per turn (debug/analysis). */
  debugEnabled: boolean;
  /** When true, files users send are copied to the agent's bucket so they can be reopened. */
  attachmentStorageEnabled: boolean;
  /** When true, inbound STOP/START keyword handling is active for this instance. */
  optoutEnabled: boolean;
  optoutStopKeywords: string[];
  optoutResumeKeywords: string[];
  optoutClosingMessage: string | null;
  optoutResumeMessage: string | null;
  /** When true, a read-only opt-out hint is injected into the supervisor prompt. */
  optoutInjectPromptHint: boolean;
  /** Web/API channel: conversation state key → dot-path into a request's `context`. */
  webContextFieldMapping: Record<string, string>;
  sttProvider: string | null;
  icon: string | null;
  /**
   * Embedding vector dimension for this instance (1024 for Bedrock Titan v2,
   * 1536 for OpenAI text-embedding-3-small). Decides which vector column the
   * `memories` / `knowledge_chunks` rows are written to.
   */
  embeddingDim?: number;
  /**
   * Embedder provider, chosen independently of the chat `provider` (Anthropic has
   * no embeddings API). One of the ids in `ModelsResponse.embedders` — not a
   * closed union, because an embedder can be registered at boot and the engine
   * validates the value against its own registry. Changing it wipes memories +
   * knowledge, since vectors are not portable across providers.
   */
  embeddingProvider?: string;
  /**
   * Provider-aware memory readiness, computed server-side. `needsOpenAIKey` is
   * true when memory is enabled but the embeddings provider lacks the required
   * credentials (e.g. an Anthropic-provider instance without an OpenAI key, or
   * a Bedrock instance without AWS credentials). `canEnable` reflects whether
   * the instance currently has everything it needs to run memory.
   */
  memory?: {
    needsOpenAIKey: boolean;
    canEnable: boolean;
  };
  /**
   * Embedder readiness, NOT gated on any feature flag — unlike `memory`, which
   * reports all-false whenever memory is off and therefore cannot speak for an
   * agent that uses only knowledge.
   *
   * Computed by the engine because the rule's inputs are the agent's encrypted
   * secrets, which never reach the browser: a client-side copy reports a false
   * "AWS credentials needed" for a bedrock agent whose embeddings actually work.
   */
  embedder?: {
    needsCredentials: boolean;
  };
  createdAt: string | null;
  updatedAt: string | null;
}

/** The fields of `Instance` that `PATCH /api/instances/:slug` writes, as the engine's `PatchInstanceSchema` lists them. */
type WritableInstanceKey =
  | "name"
  | "description"
  | "status"
  | "provider"
  | "model"
  | "embeddingProvider"
  | "embeddingDim"
  | "memoryEnabled"
  | "knowledgeEnabled"
  | "langsmithEnabled"
  | "langsmithProject"
  | "langsmithRegion"
  | "langsmithWorkspaceId"
  | "authEnabled"
  | "thinkingEnabled"
  | "thinkingLevel"
  | "temperature"
  | "fastMode"
  | "stateInPromptEnabled"
  | "datetimeInjectionEnabled"
  | "datetimeTimezone"
  | "datetimeLocale"
  | "dedupSimilarityThreshold"
  | "messageSoftDebounceMs"
  | "messageTypingDelayMs"
  | "messageMaxRestarts"
  | "cacheEnabled"
  | "cacheTtl"
  | "cacheUserTurn"
  | "intermediateText"
  | "a2aEnabled"
  | "toolResultsInHistoryEnabled"
  | "toolHistoryReplay"
  | "debugEnabled"
  | "attachmentStorageEnabled"
  | "optoutEnabled"
  | "optoutStopKeywords"
  | "optoutResumeKeywords"
  | "optoutClosingMessage"
  | "optoutResumeMessage"
  | "optoutInjectPromptHint"
  | "webContextFieldMapping";

/**
 * Body of `PATCH /api/instances/:slug`. An omitted field is left alone; `null`, where the field
 * takes it, clears the stored value back to the default.
 */
export type InstancePatch = Partial<Pick<Instance, WritableInstanceKey>> & {
  /** Narrower than `Instance.sttProvider`: a write names one of these and cannot send `null`. */
  sttProvider?: "openai" | "aws" | "deepgram" | "disabled";
  /** Request only: acknowledges the destructive memory/knowledge wipe on an embedding provider or dimension change. */
  confirmWipe?: boolean;
};

/**
 * Result of the destructive embedding reset that runs when an instance's
 * embedding provider changes. Returned by `PATCH /api/instances/:slug` as
 * `wiped` when the switch discarded existing data. Existing vectors are NOT
 * converted — memories and the entire knowledge base are deleted.
 */
export interface EmbeddingWipeResult {
  instanceId: string;
  memoriesDeleted: number;
  knowledgeDocumentsDeleted: number;
  knowledgeChunksDeleted: number;
  newEmbeddingDim: number;
}

export interface SecretStatus {
  key: string;
  configured: boolean;
}

export interface ChannelConfig {
  channelType: string;
  enabled: boolean;
  config: Record<string, unknown>;
}

export interface RoomConfigResponse {
  configured: boolean;
  id?: string;
  enabled?: boolean;
  prompt?: string;
  outboundChannel?: string | null;
  outboundTarget?: string | null;
  pendingEventCount?: number;
}

export interface ModelInfo {
  id: string;
  tier: string | null;
  costInput: number;
  costOutput: number;
  /**
   * Absolute per-1M-token cache read/write cost in USD. Falls back to the input
   * rate when the model has no cache discount (Nebius / non-anthropic-nova Bedrock
   * report cached tokens but bill them full). costCacheWrite === 0 = caches with
   * no write premium (OpenAI pre-GPT-5.6).
   */
  costCacheRead: number;
  costCacheWrite: number;
  /** Rate of the writes a message reports as 5m TTL, on models with two write tiers (Anthropic 1P). */
  costCacheWrite5m?: number;
  /**
   * Only on models priced by prompt length (Claude Haiku 5.5): the rates of a
   * single model call whose prompt exceeds `above` tokens. They replace every
   * rate above for that call.
   */
  costLongPrompt?: {
    above: number;
    costInput: number;
    costOutput: number;
    costCacheRead: number;
    costCacheWrite: number;
    costCacheWrite5m?: number;
  };
  /** Only on models that run in the provider's fast mode: the multiple of every rate a fast call costs. */
  fastMultiplier?: number;
  /** True when the provider+model has real prompt caching (a discount) — a UI hint. */
  supportsCache: boolean;
  /**
   * True when the model supports extended thinking / reasoning.
   * Computed server-side from `isThinkingCapable(provider, modelId)`; the
   * frontend uses this to decide whether to show the "Extended thinking"
   * toggle in the instance settings.
   */
  supportsThinking: boolean;
  /**
   * True when the model reasons on every call and cannot be turned off (only its
   * effort is adjustable) — e.g. gpt-oss. Computed server-side from
   * `isReasoningAlwaysOn(modelId)`. The frontend locks the thinking toggle ON and
   * shows an "always reasons" hint instead of a working off switch.
   */
  reasoningAlwaysOn: boolean;
  /**
   * The reasoning-effort levels this model actually accepts (live-verified,
   * server-side from the catalog). The Settings tab renders the level picker from
   * this exact set — e.g. gpt-5.x add "xhigh", adaptive Claude add "xhigh"+"max",
   * o3/gpt-oss/Nebius are low/medium/high. Empty for non-reasoning models.
   */
  reasoningLevels: ("low" | "medium" | "high" | "xhigh" | "max")[];
  /**
   * True when the model supports user-configurable sampling temperature.
   * False for reasoning/o-series models where the API ignores or rejects
   * the parameter.
   */
  supportsTemperature: boolean;
  /**
   * True when a custom temperature survives WITH extended thinking on. Open-weight/
   * vLLM reasoners (gpt-oss, Bedrock MiniMax, all Nebius reasoners) accept both; the
   * strict-reasoning APIs (Anthropic extended thinking, OpenAI 1P) reject it. Lets the
   * Settings tab keep the temperature field editable under thinking where allowed.
   */
  supportsTemperatureWithThinking: boolean;
}

export interface ModelsResponse {
  providers: Record<string, { models: ModelInfo[] }>;
  /**
   * The embedders this deployment can use — the two built in plus any registered
   * at boot. Served rather than hardcoded in the panel: a second list here was
   * pinned to OpenAI and Bedrock, so a registered embedder could not be selected
   * at all. `supportedDims` is what makes a switch legal — a provider that cannot
   * emit the agent's stored dimension would make every embed throw.
   */
  embedders: { id: string; supportedDims: number[] }[];
}

export interface PromptSection {
  key: string;
  filename: string;
  title: string;
  content: string;
}

/** Per-instance config field declared by a tool. `text` is a masked input unless `sensitive: false` (readable cleartext); `select` renders a dropdown over `choices`. */
export interface RequiredSecretSpec {
  key: string;
  type: "text" | "select";
  /** The field's title, per locale. Render it through `secretSpecLabel`. */
  label?: LocalizedText;
  /** What the value is, per locale. Render it through `secretSpecDescription`. */
  description?: LocalizedText;
  choices?: string[];
  optional?: boolean;
  /** false → readable value (shown in cleartext, prefilled from `currentValue`); true/undefined → secret (masked input). */
  sensitive?: boolean;
  /** Cleartext value for non-sensitive fields (so the UI can preselect or prefill). Never present for sensitive fields. */
  currentValue?: string;
}

/**
 * How the panel names a plugin whose tools it lists, from the plugin's manifest.
 * `displayName` and `description` are optional in the manifest; without them the
 * panel humanizes the namespace.
 */
export interface ToolPluginInfo {
  namespace: string;
  name: string;
  version: string;
  displayName?: LocalizedText;
  description?: LocalizedText;
}

export interface ToolState {
  name: string;
  /** What the model reads. One string; shown to people only on request. */
  description: string;
  /** The author's sentence for people, per locale; absent ⇒ the panel shows the first line of `description`. */
  summary?: LocalizedText;
  category: string;
  enabled: boolean;
  requiredSecrets?: RequiredSecretSpec[];
  source?: "global" | "skill" | "manual" | null;
  requiredBy?: string[];
}

export interface RequiredEnvEntry {
  name: string;
  description?: string;
  sensitive: boolean;
}

export interface SkillState {
  name: string;
  description: string;
  enabled: boolean;
  autoLoad?: boolean;
  category?: string;
  requiredEnv?: RequiredEnvEntry[];
  requiredTools?: string[];
  envConfigured?: boolean;
  pinnedVersion?: string | null;
  currentVersion?: string | null;
  hasUpdate?: boolean;
}

/**
 * `GET /api/instances/:slug/skills/:skillSlug` — the text of one of the agent's skills:
 * the version the agent is pinned to, else the current one (what enabling it would pin).
 */
export interface AgentSkillContent {
  name: string;
  version: string;
  content: string;
  requiredTools: string[];
}

export interface SkillUpdateResponse {
  skills: SkillState[];
  toolsChanged?: {
    added: string[];
    removed: string[];
  };
}

export interface SkillEnvStatus {
  key: string;
  value: string;
  sensitive: boolean;
  configured: boolean;
  description?: string;
}

// ── Skill Library (global) ───────────────────────────────────────────

export interface LibrarySkillSummary {
  /** The slug: how URLs and agents address the skill. It never changes. */
  name: string;
  /** The name people read; editable. */
  displayName: string;
  description: string;
  category?: string;
  requiredEnv?: RequiredEnvEntry[];
  requiredTools?: string[];
}

export interface LibrarySkillDetail {
  /** The slug: how URLs and agents address the skill. It never changes. */
  name: string;
  /** The name people read; editable. */
  displayName: string;
  description: string;
  category?: string;
  requiredEnv?: RequiredEnvEntry[];
  requiredTools?: string[];
  content: string;
}

export interface SkillVersion {
  id: string;
  skillId: string;
  version: string;
  content: string;
  metadata: unknown;
  scripts: Array<{ file: string; description: string; content: string }>;
  changelog: string | null;
  createdAt: string | null;
}

// ── Scheduled Tasks ──────────────────────────────────────────────────

export interface ScheduledTaskSchedule {
  type: "cron" | "interval" | "one-shot";
  expression?: string;
  timezone?: string;
  everyMs?: number;
  anchorAt?: string;
  runAt?: string;
}

export interface ScheduledTask {
  id: string;
  name: string;
  description: string | null;
  schedule: ScheduledTaskSchedule;
  scheduleHuman: string;
  prompt: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  lastError: string | null;
  lastConversationId: string | null;
  consecutiveErrors: number;
  totalRuns: number;
  deleteAfterRun: boolean;
  maxRetries: number;
  /** Per-run deadline in ms; null → the server default (config.scheduler.defaultMaxRunMs). */
  maxRunMs: number | null;
  outboundChannel: string | null;
  outboundTarget: string | null;
  keepHistory: boolean;
  createdBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ScheduledTaskRun {
  id: string;
  taskId: string;
  taskName: string;
  status: "running" | "success" | "error";
  triggerType: "scheduled" | "manual";
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  output: string | null;
  error: string | null;
  toolCalls: Array<{ name: string; args?: Record<string, unknown>; durationMs?: number }> | null;
  tokenUsage: { promptTokens?: number; completionTokens?: number } | null;
  conversationId: string | null;
}

// ── Conversations ─────────────────────────────────────────────────────

export interface ConversationListItem {
  id: string;
  conversationId: string;
  title: string | null;
  summary: string | null;
  channel: string | null;
  /** The contact exactly as stored (email, phone number, channel handle), when the channel gave one. */
  userIdentifier: string | null;
  instanceId: string | null;
  instanceName: string | null;
  messageCount: number;
  totalTokens: number;
  totalCost: number;
  conversationTokens: number;
  conversationCost: number;
  serviceTokens: number;
  serviceCost: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ConversationSearchResult extends ConversationListItem {
  matchCount: number;
  bestSnippet: string;
}

export interface AttachmentMeta {
  type: "image" | "file" | "audio" | "video";
  mimeType?: string;
  fileName?: string;
  s3Key: string;
  sizeBytes?: number;
}

export type ReasoningDetail =
  | { type: "text"; text: string; signature?: string }
  | { type: "redacted"; data: string };

/** One step of a multi-step assistant turn (assistant → tool → assistant → …). */
export interface StepDetail {
  index: number;
  stepType: "initial" | "continue" | "tool-result";
  text: string;
  /** Each tool call, with when its run started and how long it took (absent on older rows). */
  toolCalls: { toolCallId: string; toolName: string; args: unknown; startedAt?: string; durationMs?: number }[];
  toolResults?: { toolCallId: string; result: unknown }[];
  reasoning?: ReasoningDetail[];
  finishReason: string;
  promptTokens?: number;
  completionTokens?: number;
  durationMs: number;
  /** When the step's model request started (ISO); absent on older rows. */
  startedAt?: string;
  /** True for rows backfilled from the legacy `tool_calls` shape (no real timing/reasoning). */
  legacy?: boolean;
}

export interface ConversationMessage {
  id: string;
  role: string;
  content: string;
  /** Per-step trace (replaces the legacy `toolCalls` flat array). */
  steps: StepDetail[] | null;
  /** Aggregated message-level reasoning (Anthropic signed thinking blocks, OpenAI summary). */
  reasoning: ReasoningDetail[] | null;
  attachments: AttachmentMeta[] | null;
  metadata: Record<string, unknown> | null;
  createdAt: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Prompt-cache read/write token counts (assistant messages only). */
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  /** The 5m-TTL share of `cacheCreationInputTokens`; null when the turn reported no TTL split. */
  cacheCreation5mInputTokens?: number | null;
  /** Model id used for this turn (assistant messages only). */
  model?: string | null;
  /** Provider that served the model (assistant messages only). */
  provider?: string | null;
  /** USD cost split (input/cache/output/total) for this turn. */
  cost?: CostBreakdown | null;
  /** Whether extended thinking was requested (assistant messages only). */
  thinking?: boolean | null;
  /** Sampling temperature requested (null → provider default). */
  temperature?: number | null;
  /** Per-phase latency (ms) for the assistant turn. */
  latency?: MessageLatency | null;
}

/** USD cost of an assistant turn, split by pricing bucket. Mirrors the engine. */
export interface CostBreakdown {
  input: number;
  cache: number;
  /** Cost of cache-read (hit) tokens. Subset of `cache`. Absent on rows persisted before the split shipped. */
  cacheRead?: number;
  /** Cost of cache-write (creation) tokens. Subset of `cache`. Absent on rows persisted before the split shipped. */
  cacheWrite?: number;
  output: number;
  total: number;
}

/** Per-phase latency (ms) of an assistant turn. Mirrors pipeline_traces. */
export interface MessageLatency {
  contextPrepMs: number | null;
  toolBuildingMs: number | null;
  llmCallMs: number | null;
  totalMs: number | null;
  ttfbMs: number | null;
}

/**
 * Exact LLM request payload captured for an assistant turn when the instance's
 * DEBUG flag was on. Heavy, fetched on-demand via the per-message debug endpoint.
 */
export interface LlmDebugPayload {
  system: string;
  messages: unknown[];
  tools: { name: string; description?: string; parameters?: unknown }[];
}

/** One model call of a turn, as `ai_logs` recorded it. */
export interface PathModelCall {
  id: string;
  /** "conversation" for the agent's own loop, "service" for any other call, "embedding" for an embedder. */
  callType: string;
  /** What a service call was for (title, memory, hook, tool…); null on the agent's calls. */
  purpose: string | null;
  /** The hook function or tool that made the call. */
  originName: string | null;
  /** The hook run id or tool call id the call nests under. */
  parentRef: string | null;
  provider: string;
  model: string;
  startedAt: string | null;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  costUsd: number;
  stepCount: number;
  /** "ok", "error" or "aborted". */
  outcome: string;
  /** The class of the failure, never its message. */
  errorKind: string | null;
  /** How many raw exchanges were kept for the call; 0 when the agent's debug flag was off. */
  exchangeCount: number;
}

/** One hook run of a turn. */
export interface PathHookRun {
  id: string;
  name: string;
  event: string;
  startedAt: string | null;
  durationMs: number;
  success: boolean;
  error: string | null;
  args: Record<string, unknown> | null;
  result: string | null;
}

/** One request a model call sent the provider (a step, or a retry of it) and the answer. */
export interface PathExchange {
  stepIndex: number;
  attempt: number;
  status: number | null;
  request: unknown;
  response: unknown;
  createdAt: string;
}

/** A turn's model, usage, cost and latency, from its pipeline trace. */
export interface TurnSummary {
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation5mInputTokens?: number | null;
  model?: string | null;
  provider?: string | null;
  cost?: CostBreakdown | null;
  thinking?: boolean | null;
  temperature?: number | null;
  latency?: MessageLatency | null;
}

/** Response of GET /api/conversations/:id/messages/:messageId/debug. */
export interface MessageDebug {
  /** Null when the turn was generated with DEBUG off. */
  debugPayload: LlmDebugPayload | null;
  /** Per-step trace for the turn. */
  steps: StepDetail[] | null;
  /** The reply as persisted. */
  content: string;
  /** How the turn arrived; null for a message with no pipeline trace. */
  turn: {
    channel: string;
    streaming: boolean;
    /** Present only on a voice turn. */
    speechToText: { provider: string; durationMs: number | null; audioDurationSec: number | null } | null;
  } | null;
  /** The turn's model, usage, cost and latency; null without a pipeline trace. */
  summary: TurnSummary | null;
  /**
   * Every model call and hook run of the turn. A turn from before the request
   * path has only its agent call, from its trace, and the times its trace kept.
   */
  path: {
    turnStartedAt: string | null;
    replySentAt: string | null;
    /** What the channel received, when it differs from `content`. */
    deliveredText: string | null;
    /** The agent's intermediate-text policy for the turn; null when none was set. */
    intermediateText: "discard" | "progress" | "reply" | null;
    modelCalls: PathModelCall[];
    hookRuns: PathHookRun[];
  };
}

// ── Memories ──────────────────────────────────────────────────────────

export interface Memory {
  id: string;
  instanceId: string;
  content: string;
  category: string;
  importance: number;
  sourceConversationId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

// ── Analytics ─────────────────────────────────────────────────────────

export interface AnalyticsOverview {
  totalCost: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  totalConversations: number;
  totalMessages: number;
  uniqueUsers: number;
  avgCostPerConversation: number;
  avgResponseTime: number;
  trends: {
    cost: number | null;
    conversations: number | null;
    messages: number | null;
    responseTime: number | null;
  };
  /** The same window shifted back by its own duration, as absolute values. */
  previousPeriod: {
    totalCost: number;
    totalConversations: number;
    totalMessages: number;
    avgResponseTime: number;
    promptTokens: number;
    cachedInputTokens: number;
  };
}

export interface DailyTrendRow {
  date: string;
  cost: number;
  tokens: number;
  promptTokens: number;
  cachedInputTokens: number;
  conversations: number;
  messages: number;
}

/** The previous window's daily cost, keyed by days since that window began. */
export interface PreviousDailyCostRow {
  dayOffset: number;
  cost: number;
}

/** Messages people sent, per day of the week (0 = Monday) and hour of the day. */
export interface HourlyRow {
  weekday: number;
  hour: number;
  count: number;
}

export interface ChannelRow {
  channel: string;
  conversations: number;
  messages: number;
}

/** Conversations started on a day through one channel, named as `ChannelRow` names it. */
export interface DailyChannelRow {
  date: string;
  channel: string;
  conversations: number;
}

export interface ModelRow {
  provider: string;
  model: string;
  /** conversation, service (titles, summaries, checks) or embedding. */
  callType: string;
  calls: number;
  tokens: number;
  cost: number;
  avgDuration: number;
}

export interface TierRow {
  tier: string;
  calls: number;
  tokens: number;
  cost: number;
}

export interface ToolRow {
  tool: string;
  count: number;
}

export interface InstanceComparisonRow {
  instanceId: string;
  name: string;
  conversations: number;
  cost: number;
  tokens: number;
}

// ── Latency Analytics ─────────────────────────────────────────────────

export interface LatencyOverview {
  p50: number;
  p95: number;
  p99: number;
  avgTotal: number;
  avgTtfb: number | null;
  sampleCount: number;
}

export interface LatencyDailyRow {
  date: string;
  p50: number;
  p95: number;
  p99: number;
  /** The day's turns. */
  turns: number;
}

export interface PhaseBreakdownRow {
  date: string;
  contextPrep: number;
  toolBuilding: number;
  llmCall: number;
}

export interface ToolLatencyRow {
  tool: string;
  avgDurationMs: number;
  callCount: number;
  p95: number;
  successRate: number;
}

export interface LatencyData {
  overview: LatencyOverview;
  previousOverview: LatencyOverview;
  dailyLatency: LatencyDailyRow[];
  phaseBreakdown: PhaseBreakdownRow[];
  slowestTools: ToolLatencyRow[];
  /** The most called tools, named as `toolUsage` names them. */
  toolTimings: ToolLatencyRow[];
}

export interface AnalyticsResponse {
  overview: AnalyticsOverview;
  dailyTrend: DailyTrendRow[];
  previousDailyCost: PreviousDailyCostRow[];
  hourlyDistribution: HourlyRow[];
  channelDistribution: ChannelRow[];
  dailyChannels: DailyChannelRow[];
  modelDistribution: ModelRow[];
  tierDistribution: TierRow[];
  toolUsage: ToolRow[];
  instanceComparison?: InstanceComparisonRow[];
  latency?: LatencyData;
}

/**
 * The two halves of `AnalyticsResponse`, asked for separately with `?part=`:
 * the summary (KPIs, trends, distributions) comes back fast, the activity (the
 * hourly grid and the per-tool figures) reads every message of the window and
 * comes later, so the dashboard draws the first without waiting for the second.
 */
export type AnalyticsPart = "summary" | "activity";
export type AnalyticsSummaryResponse = Omit<AnalyticsResponse, "hourlyDistribution" | "toolUsage" | "latency"> & {
  latency?: Omit<LatencyData, "slowestTools" | "toolTimings">;
};
export type AnalyticsActivityResponse = Pick<AnalyticsResponse, "hourlyDistribution" | "toolUsage"> & {
  latency?: Pick<LatencyData, "slowestTools" | "toolTimings">;
};
export type AnalyticsPartResponse<P extends AnalyticsPart> = P extends "summary"
  ? AnalyticsSummaryResponse
  : AnalyticsActivityResponse;

export interface ToolInfo {
  name: string;
  description: string;
  category: string;
}

// ── Knowledge ───────────────────────────────────────────────────────

export interface KnowledgeDocument {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  source: "workspace" | "upload";
  status: "uploading" | "processing" | "ready" | "error";
  chunkCount: number;
  errorMessage: string | null;
  /** Off: stored, but retrieval skips it. */
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface KnowledgeDocumentDetail extends KnowledgeDocument {
  rawContent: string;
}

// ── Monitor ────────────────────────────────────────────────────────

/** What became of an item. Open on the engine side; a build may add outcomes. */
export type MonitorOutcome = "ok" | "error" | "blocked" | "running";

/** One row of the Monitor timeline. `type` and `group` are open strings: a build may add types. */
export interface MonitorItem {
  id: string;
  type: string;
  group: string;
  /** ISO 8601 with microseconds. */
  time: string;
  agent: { slug: string; name: string };
  conversationId: string | null;
  summary: string;
  outcome: MonitorOutcome;
  durationMs: number | null;
  /**
   * Short named facts the panel words in the reader's language, for a type whose summary
   * is not one sentence the engine can write (a change: who did what to whom).
   */
  facts?: Record<string, string>;
}

/** A labelled block of the detail drawer; `key` names it. */
export interface MonitorSection {
  key: string;
  kind: "json" | "text";
  value: unknown;
}

export interface MonitorDetail extends MonitorItem {
  error: string | null;
  sections: MonitorSection[];
}

/** A type the caller can read, with how long its rows are kept (`null`: as long as the conversation). */
export interface MonitorTypeInfo {
  type: string;
  group: string;
  retentionDays: number | null;
}

export interface MonitorPage {
  items: MonitorItem[];
  nextCursor: string | null;
  types: MonitorTypeInfo[];
}

// ── Event Sources & Room ──────────────────────────────────────────

export interface EventDefinition {
  id: string;
  name: string;
  matchingPrompt: string;
  interpretationPrompt: string;
  action: string;
  contextPrompt: string | null;
  outboundChannel: string | null;
  outboundTarget: string | null;
  enabled: boolean;
}

/**
 * The list endpoint (ROOM_READ) deliberately omits `webhookUrl`/`webhookToken`
 * — the token is bearer-equivalent, so a read-only caller must not receive
 * it. Fetch it on demand via `api.eventSources.webhookUrl` (ROOM_WRITE).
 */
export interface EventSource {
  id: string;
  name: string;
  sourceType: string;
  enabled: boolean;
  /** Non-secret config; string values are masked (••••last4) by the API. */
  config?: Record<string, unknown>;
  definitions: EventDefinition[];
}

export type HookEvent =
  | "conversation_start"
  | "message_received"
  | "response_generated"
  | "response_sent";

export interface InstanceHook {
  id: string;
  event: HookEvent;
  actionType: "function";
  actionConfig: { functionName: string };
  enabled: boolean;
  position: number;
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
}

/** A registered hook function from the catalog (`GET /api/hook-functions`). */
export interface HookFunctionInfo {
  name: string;
  description: string;
  /** The author's sentence for people, per locale; absent ⇒ the panel shows `description`. */
  summary?: LocalizedText;
  requiredSecrets: RequiredSecretSpec[];
  /** true ⇒ the hook may replace the response; affected turns run non-streamed. */
  mutatesResponse: boolean;
}

/** One entry of the tool audit log. */
export interface AuditLogEntry {
  id: string;
  instanceId: string;
  conversationId: string | null;
  toolName: string;
  action: string;
  details: Record<string, unknown>;
  success: boolean;
  error: string | null;
  durationMs: number | null;
  output: string | null;
  createdAt: string;
}

export interface HookExecution {
  id: string;
  hookId: string;
  event: HookEvent;
  actionType: "function";
  /** The hook function name (the telemetry column is still named tool_name). */
  toolName: string;
  success: boolean;
  error: string | null;
  durationMs: number;
  /** The event data the hook was given. */
  args: Record<string, unknown> | null;
  /** What the hook returned, JSON-stringified and truncated. */
  result: string | null;
  /** When the hook started; null on rows written before it was recorded. */
  startedAt: string | null;
  /** When the row was written, after the hook ended. */
  createdAt: string;
}

export interface BacklogEvent {
  id: string;
  status: string;
  rawPayload: unknown;
  createdAt: string | null;
  reactNotes: string | null;
}

export interface ActivityLogEntry {
  id: string;
  logDate: string;
  logType: string;
  content: string;
  eventCount: number;
}

// ── Opt-Out (GDPR) ────────────────────────────────────────────────────

export interface OptoutContact {
  channelType: string;
  channelId: string;
  status: "opted_out" | "opted_in";
  source: string;
  updatedAt: string | null;
}

// ── MCP Servers ───────────────────────────────────────────────────────

export type McpAuthMode = "none" | "static" | "oauth";

/** Whose account an oauth server acts as: each conversation's own, or one an admin connected for the agent. */
export type McpOAuthAccount = "conversation" | "shared";

export interface McpServer {
  id: string;
  slug: string;
  name: string;
  url: string;
  authMode: McpAuthMode;
  enabled: boolean;
  /** Secret fields (token / clientSecret) are masked (`••••1234`) — see mcp-config-mask.ts on the engine. */
  config: Record<string, unknown>;
  /**
   * The account an admin connected for the whole agent, on an oauth server
   * whose `config.account` is `"shared"`. Null while none is connected.
   */
  sharedAccount?: { connectedAt: string; connectedBy: string | null } | null;
}

export interface McpTestResult {
  ok: boolean;
  tools?: string[];
  requiresOAuth?: boolean;
  error?: string;
}

// ── Tenancy (GET /api/me) ───────────────────────────────────────────

/** A workspace as the frontend addresses it in a tenant-scoped URL. */
export interface TenantWorkspace {
  slug: string;
  name: string;
  isDefault: boolean;
}

/**
 * The caller's own tenancy. `organization: null` is a valid response — a JWT
 * minted before RBAC carries no orgId — and means "sign in again", not "error".
 */
export interface TenantContextPayload {
  organization: { slug: string; name: string } | null;
  workspaces: TenantWorkspace[];
  /**
   * The caller's own first-access guidance state. Absent from an engine that
   * predates it, in which case the panel offers no guidance at all.
   */
  onboarding?: OnboardingState;
}

export type WizardState = "new" | "done" | "skipped" | "dismissed";
export type TourState = "new" | "seen" | "done" | "dismissed";
export type WizardStepId =
  | "welcome"
  | "provider"
  | "model"
  | "agent"
  | "chat"
  | "channels"
  | "knowledge";
export type WizardStepState = "todo" | "done" | "skip";

/**
 * Per-user guidance record, stored on the engine so it follows the person across
 * devices and organizations. Steps never touched are absent and read as "todo".
 */
export interface OnboardingState {
  wizard: WizardState;
  interfaceTour: TourState;
  agentTour: TourState;
  steps: Partial<Record<WizardStepId, WizardStepState>>;
}

export type OnboardingPatch = Partial<OnboardingState>;
