// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelMessage, Tool } from "ai";
import type { LlmDebugPayload, ReasoningDetail, StepDetail } from "../conversations/schema.js";
import type { ModelExchange } from "./providers/call-trace.js";
import { type InstanceUuid } from "../instances/identifiers.js";
import type { IntermediateTextPolicy } from "./intermediate-text.js";

export type ModelTier = "fast" | "standard" | "heavy";

/**
 * What a service call is for, recorded on its `ai_logs` row so service spend
 * can be told apart: titles, summaries and memory share tier, model and
 * conversation, and nothing else separates them.
 */
export type ServicePurpose =
  | "title"
  | "summary"
  | "memory"
  | "webhook_match"
  | "prompt_rewrite"
  | "room_compaction"
  | "sub_task"
  | "tool"
  | "hook";

/** Cross-turn prompt-cache TTL (Anthropic). Bedrock always uses its default 5m; OpenAI/Nebius ignore it. */
export type CacheTtl = "5m" | "1h";

export interface ChatRequest {
  tier: ModelTier;
  /** Override the global AI provider for this request. */
  provider?: string;
  /** Override tier-resolved model with a specific model ID. */
  model?: string;
  thinking?: boolean;
  /**
   * Reasoning intensity when `thinking` is on (low|medium|high). Currently
   * consumed only by the Nebius provider (→ `reasoning_effort`); other providers
   * ignore it for now.
   */
  thinkingLevel?: string;
  /** Sampling temperature in [0, 2]. Omitted from the provider call when undefined. */
  temperature?: number;
  /**
   * Ask the provider for its fast mode. Sent only to a model the catalog prices
   * in fast mode (`fastMultiplier`); ignored for any other.
   */
  fast?: boolean;
  messages: ModelMessage[];
  tools?: Record<string, Tool>;
  maxSteps?: number;
  system?: string;
  /**
   * Per-instance API keys, keyed by PROVIDER NAME (the Bedrock triple is the one
   * exception: it authenticates with a pair plus a region rather than a single
   * key). Deliberately CLOSED, and it under-declares on purpose — a provider
   * registered at boot puts its key on this object under its own name, and its
   * adapter reads it through `providerApiKey()` (`providers/registry.ts`). An
   * index signature here would be the honest type and does not survive contact
   * with the plugin SDK: `ToolApiKeys` is an interface, and a TypeScript
   * interface is not assignable to a type carrying an index signature, so every
   * tool that forwards `ctx.apiKeys` into its own LLM call would stop compiling.
   */
  apiKeys?: {
    openai?: string;
    anthropic?: string;
    nebius?: string;
    bedrock_api_key?: string;
    bedrock_access_key_id?: string;
    bedrock_secret_access_key?: string;
    bedrock_region?: string;
  };
  /** Per-instance LangSmith tracing config. */
  langsmith?: { apiKey: string; project: string };
  /** AI SDK provider options (e.g. LangSmith tracing). Built by buildLangSmithProviderOptions(). */
  providerOptions?: Record<string, Record<string, unknown>>;
  /** Called in real-time each time a tool is invoked during multi-step execution. */
  onToolCall?: (toolName: string, args: Record<string, unknown>) => void;
  /** Cancellation signal propagated to Vercel AI SDK (generateText/streamText). */
  abortSignal?: AbortSignal;
  /**
   * Bounds on the call, in the AI SDK's terms: `totalMs` for the whole call,
   * `firstChunkMs` for the wait for a streamed answer's first chunk once the
   * provider has started answering, `chunkMs` for the longest silence between
   * two chunks after it. A call that exceeds one fails with a `TimeoutError`.
   * Unset, the gateway applies its per-call-type default (`config.llm`).
   */
  timeout?: { totalMs?: number; firstChunkMs?: number; chunkMs?: number };
  /**
   * Bound on each model request until the provider starts answering: the whole
   * answer when not streamed, its first bytes when streamed. Each retry gets
   * its own, and tools are not counted, so a call that runs tools for minutes
   * is not cut. Exceeded, the call fails with a `TimeoutError`. Unset, the
   * gateway applies `config.llm.modelRequestTimeoutMs` to a call with no total bound.
   */
  requestTimeoutMs?: number;
  /** How many times a failed model request is retried. Unset, the gateway applies `config.llm.maxRetries`. */
  maxRetries?: number;
  /**
   * Cap on the tokens the model may generate per step. On a model that reasons,
   * the reasoning counts against it too, so a cap sized for the answer alone
   * can cut the call off before the answer. Unset = the provider's default.
   */
  maxOutputTokens?: number;
  /**
   * When true, the provider captures the exact request payload (system + messages
   * + tool definitions) and returns it on `ChatResponse.debugPayload`. Gated by the
   * instance `debug_enabled` flag — heavy, opt-in, persisted for analysis/debug.
   */
  captureDebug?: boolean;
  /**
   * When true, the provider keeps every request it sends and what came back
   * (`ChatResponse.exchanges`). The gateway sets it while the agent's debug
   * flag is on; the bodies hold the prompt.
   */
  captureExchanges?: boolean;
  /**
   * Per-instance prompt-cache control. `enabled: false` skips ALL cache markers
   * (Anthropic `cacheControl` / Bedrock `cachePoint`), so the provider never pays
   * a cache write; `ttl` selects the cross-turn Anthropic breakpoint TTL. Undefined
   * = enabled + 1h (backward compatible). `userTurn` also marks the current user
   * turn on the first step of a multi-step turn (undefined = off; see
   * `makeStepMarker`). No effect on OpenAI (automatic caching, no marker) or
   * Nebius (no cache API).
   */
  cacheConfig?: { enabled: boolean; ttl: CacheTtl; userTurn?: boolean };
  /**
   * What becomes of text written in a step that also calls a tool (see
   * `intermediate-text.ts`). Undefined = the reply is the last step's text and a
   * stream carries every step's text, as before the policy existed.
   */
  intermediateText?: IntermediateTextPolicy;
}

export interface ChatResponse {
  /** Each request the call sent the provider and its answer; only with `captureExchanges`. */
  exchanges?: ModelExchange[];
  /** A stream error can leave the SDK result resolved with only earlier steps. */
  streamErrorKind?: string;
  text: string;
  /**
   * Multi-step tool loop. Empty array → no tools were used. Each step records
   * its toolCalls, toolResults, per-step reasoning, finishReason and usage.
   * Replaces the legacy flat `toolCalls?: ToolCallResult[]` field — callers
   * that still need that shape can derive it from `steps.flatMap(s => s.toolCalls)`.
   */
  steps: StepDetail[];
  /**
   * Aggregated reasoning details for this assistant turn (Anthropic signed
   * thinking blocks, OpenAI reasoning summaries). Used both for UI rendering
   * and for re-injecting signed blocks on Anthropic multi-turn flows.
   */
  reasoning?: ReasoningDetail[];
  usage: TokenUsage;
  durationMs: number;
  model: string;
  provider: string;
  /**
   * USD cost of this call, split by pricing bucket. Set by the ai-gateway after
   * the provider returns (from `estimateCostBreakdown`). Threaded up to the
   * pipeline and persisted per-message on `pipeline_traces`.
   */
  cost?: CostBreakdown;
  /** Whether extended thinking was requested for this call (echoed from the request). */
  thinking?: boolean;
  /** Sampling temperature requested for this call (undefined → provider default). */
  temperature?: number;
  /**
   * Exact LLM request payload (system + messages + tool defs) — populated only
   * when `ChatRequest.captureDebug` was set. Threaded up to the pipeline and
   * persisted on the assistant message row (`conversation_messages.debug_payload`).
   */
  debugPayload?: LlmDebugPayload;
  /**
   * The assistant and tool messages the turn produced, step by step, as the SDK
   * fed them back to the model between steps (reasoning parts and whole tool
   * outputs included). Kept by agents that replay their history exactly.
   */
  responseMessages?: ModelMessage[];
}

/**
 * @deprecated Kept for backward-compat shims only. New code reads from
 * `ChatResponse.steps` and uses `StepDetail` from conversations/schema.ts.
 */
export interface ToolCallResult {
  toolName: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /**
   * Input tokens served from the provider prompt cache (cache HIT). Subset of
   * `promptTokens`. Populated by the ai-gateway on every real call (0 when
   * caching is off/unsupported); optional so lightweight test/util usage
   * literals need not spell it out. Priced at a reduced rate by `estimateCost`.
   */
  cachedInputTokens?: number;
  /**
   * Input tokens written to the provider prompt cache (cache WRITE). Subset of
   * `promptTokens`. Reported by Anthropic (1P and Bedrock) and by OpenAI from
   * GPT-5.6 on. Priced at a premium by `estimateCost`.
   */
  cacheCreationInputTokens?: number;
  /**
   * The part of `cacheCreationInputTokens` the provider reported as 5-minute-TTL
   * writes — Anthropic 1P splits its writes by TTL, and a 5m write costs less than
   * a 1h one. Absent when no step reported a split (every other provider, and
   * older rows): the writes are then all billed at the model's `cacheWrite`.
   */
  cacheCreation5mInputTokens?: number;
  /** Every model call of the turn ran in fast mode, as the provider reported it. */
  fast?: boolean;
}

/**
 * USD cost of a single LLM call, split by pricing bucket. `total` is the sum of
 * `input + cache + output` — the same scalar returned by `estimateCost()`.
 *
 * `cache` is the combined cache cost (`cacheRead + cacheWrite`), kept as the
 * canonical bucket; the two are also exposed separately because cache reads and
 * writes price very differently (Anthropic ≈ 0.1× read vs 1.25× write), so the
 * split is what actually tells you whether caching is paying off.
 */
export interface CostBreakdown {
  input: number;
  cache: number;
  /** Cost of cache-read (hit) tokens. Subset of `cache`. */
  cacheRead: number;
  /** Cost of cache-write (creation) tokens. Subset of `cache`. */
  cacheWrite: number;
  output: number;
  total: number;
}

export interface AILogEntry {
  id?: string;
  provider: string;
  model: string;
  tier: ModelTier;
  thinking: boolean;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Input tokens read from the prompt cache (cache HIT). Subset of promptTokens. */
  cachedInputTokens?: number;
  /** Input tokens written to the prompt cache (cache WRITE). Subset of promptTokens. */
  cacheCreationInputTokens?: number;
  estimatedCostUsd: number;
  durationMs: number;
  /** Total characters of reasoning/thinking content captured for this call. */
  reasoningChars?: number;
  /** Number of multi-step tool iterations executed by the model loop. */
  stepCount?: number;
  conversationId?: string;
  agentId?: InstanceUuid;
  /**
   * "conversation" for an agent's turn, "service" for the gateway calls around
   * it (titles, memory, summaries), "embedding" for an embedder call. Cost sums
   * count all three; call counts and response times keep to model calls.
   */
  callType?: "conversation" | "service" | "embedding";
  /** What a service call was for (see {@link ServicePurpose}). Absent on other calls. */
  purpose?: ServicePurpose;
  createdAt?: Date;
  /** The assistant message of the turn the call belongs to (request path). */
  messageId?: string;
  /** When the call started. */
  startedAt?: Date;
  /** For a call a hook or a tool made: the hook function or tool name. */
  originName?: string;
  /** For a call a hook or a tool made: the hook run id or the tool call id. */
  parentRef?: string;
  /**
   * Whether the provider call returned ("ok"), died before returning ("error"),
   * or was preempted by its caller after some model calls had been billed
   * ("aborted"). Cost and token sums count every outcome; counts of answered
   * calls keep to "ok".
   */
  outcome?: "ok" | "error" | "aborted";
  /**
   * The CLASS of a provider failure (never its message — see classifyProviderError).
   * On an "aborted" row, "in_flight" when its tokens include the estimate of a
   * model call aborted before it answered. Null otherwise.
   */
  errorKind?: string | null;
}

/** Result of a streaming chat call */
export interface ChatStreamResult {
  /** Async iterable of text deltas (only final response text) */
  textStream: AsyncIterable<string>;
  /** Async iterable of all stream events (text-delta, tool-call, tool-result, etc.) */
  fullStream: AsyncIterable<unknown>;
  /** Resolves when stream completes with full response data */
  response: Promise<ChatResponse>;
}

export interface ProviderAdapter {
  name: string;
  chat(request: ChatRequest, modelId: string): Promise<ChatResponse>;
  chatStream?(request: ChatRequest, modelId: string): ChatStreamResult | Promise<ChatStreamResult>;
}

export interface TierMapping {
  fast: string;
  standard: string;
  heavy: string;
}
