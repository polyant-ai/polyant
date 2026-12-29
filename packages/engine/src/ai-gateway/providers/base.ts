// SPDX-License-Identifier: AGPL-3.0-or-later

import { APICallError, DownloadError, type Experimental_DownloadFunction, type Instructions, type LanguageModelMiddleware, type ModelMessage, isStepCount, wrapLanguageModel } from "ai";
import { temperatureSupported } from "../config.js";
import { tracedGenerateText, tracedStreamText } from "../langsmith.js";
import { stripReasoningTags, stripToolCallBlocks } from "../strip-reasoning-tags.js";
import { errMsg } from "../../utils/error.js";
import { applyIntermediateTextPolicy, replyTextFor, textDeltas } from "../intermediate-text.js";
import type { CacheTtl, ChatRequest, ChatResponse, ChatStreamResult, ProviderAdapter } from "../types.js";
import type { StepMarkerInput } from "./prompt-caching.js";
import type { ReasoningDetail, StepDetail } from "../../conversations/schema.js";
import { createLogger } from "../../utils/create-logger.js";
import { classifyProviderError } from "../logger.js";
import { callTimeline, exchangeRecorder, type CallTimeline, type ExchangeRecorder } from "./call-trace.js";

const log = createLogger();

/** A provider model object (never a bare model id), so the gateway can wrap it. */
type ModelFactory = (modelId: string, apiKeys?: ChatRequest["apiKeys"]) => Parameters<typeof wrapLanguageModel>[0]["model"];

/** Safely coerce a token count to a non-negative integer. Handles NaN, undefined, null. */
const safeTokens = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
};

/** Aggregate usage from individual steps when the top-level usage is NaN.
 *  AI SDK's streamText with maxSteps only captures the last step's usage,
 *  not the sum across all steps. */
function aggregateStepUsage(
  steps: { usage?: { promptTokens?: number; completionTokens?: number } }[],
): { promptTokens: number; completionTokens: number } {
  let prompt = 0;
  let completion = 0;
  for (const step of steps) {
    if (step.usage) {
      prompt += safeTokens(step.usage.promptTokens);
      completion += safeTokens(step.usage.completionTokens);
    }
  }
  return { promptTokens: prompt, completionTokens: completion };
}

/** Compute token usage, falling back to step-level aggregation when top-level is unavailable. */
function buildUsage(
  topLevelUsage: MappedUsage,
  steps: { usage?: MappedUsage }[],
): {
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreation5mInputTokens?: number;
} {
  let prompt = safeTokens(topLevelUsage.promptTokens);
  let completion = safeTokens(topLevelUsage.completionTokens);

  if (prompt === 0 && completion === 0 && steps.length > 0) {
    ({ promptTokens: prompt, completionTokens: completion } = aggregateStepUsage(steps));
  }

  // Cache counts come from the top-level/total usage only — the per-step
  // fallback (aggregateStepUsage) has no cache breakdown, so they stay 0 there.
  // The one exception is the TTL split of the writes: the SDK's cumulative usage
  // drops the raw provider usage it is read from, so it is summed over the steps.
  const cacheCreationInputTokens = safeTokens(topLevelUsage.cacheCreationInputTokens);
  const split5m = topLevelUsage.cacheCreation5mInputTokens ?? cacheWrite5mAcrossSteps(steps);
  return {
    promptTokens: prompt,
    completionTokens: completion,
    cachedInputTokens: safeTokens(topLevelUsage.cachedInputTokens),
    cacheCreationInputTokens,
    ...(split5m !== undefined
      ? { cacheCreation5mInputTokens: Math.min(safeTokens(split5m), cacheCreationInputTokens) }
      : {}),
  };
}

/** The steps' reported 5m cache writes, summed; undefined when no step reported a TTL split. */
function cacheWrite5mAcrossSteps(steps: { usage?: MappedUsage }[]): number | undefined {
  let total: number | undefined;
  for (const step of steps) {
    const v = step.usage?.cacheCreation5mInputTokens;
    if (v !== undefined) total = (total ?? 0) + v;
  }
  return total;
}

/**
 * Shape of a Vercel AI SDK v4 step result we consume. Documented at
 * https://ai-sdk.dev — fields we use:
 *  - text                  assistant text emitted in this step
 *  - stepType              "initial" | "continue" | "tool-result"
 *  - toolCalls             array of {toolCallId, toolName, args}
 *  - toolResults           array of {toolCallId, result}
 *  - reasoningDetails      array of ReasoningDetail (text/redacted, signature for Anthropic)
 *  - finishReason          stop | length | tool-calls | …
 *  - usage                 {promptTokens, completionTokens}
 */
interface SdkStep {
  text?: string;
  stepType?: string;
  toolCalls?: { toolCallId: string; toolName: string; args: unknown }[];
  toolResults?: { toolCallId: string; result: unknown }[];
  reasoningDetails?: unknown[];
  finishReason?: string;
  usage?: MappedUsage;
  /** The provider reported that this step's model call ran in fast mode. */
  fast?: boolean;
  /** How long the step waited for the model (SDK `performance.responseTimeMs`). */
  responseTimeMs?: number;
}

/**
 * AI SDK v5+ renamed several step/usage fields. We keep our internal SdkStep
 * shape (args/result/promptTokens/completionTokens) stable and translate from
 * the SDK shape here, so downstream logic (buildSteps, buildUsage) is untouched.
 *  - toolCall.args      → toolCall.input
 *  - toolResult.result  → toolResult.output
 *  - usage {promptTokens,completionTokens} → {inputTokens,outputTokens}
 *  - step.reasoningDetails / result.reasoningDetails → reasoning (array)
 */
interface MappedUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** Cache-read input tokens (cache HIT). Subset of promptTokens. */
  cachedInputTokens?: number;
  /** Cache-write input tokens (cache WRITE, Anthropic). Subset of promptTokens. */
  cacheCreationInputTokens?: number;
  /** The 5-minute-TTL share of `cacheCreationInputTokens`, when the provider reports a TTL split. */
  cacheCreation5mInputTokens?: number;
}

/**
 * What the model calls a turn completed had cost, once the turn has failed.
 *
 * A `chat()` is up to `maxSteps` model calls. When step N throws (a provider
 * error, a context-length overflow) or the call is aborted, the model calls
 * that had already answered were billed by the provider, but the SDK's result
 * — the only other place usage is read — never arrives. Keyed by the thrown
 * error, so the gateway reading it learns the usage of exactly that failed call.
 *
 * Counted per MODEL CALL (`onLanguageModelCallEnd`), not per step: a step ends
 * only after its tools have run, so a turn aborted while a tool was running —
 * the message coordinator's cancel-and-restart, typically — had an answered,
 * billed model call that no step ever reported.
 *
 * A call that had started and not answered when the turn failed is pinned too,
 * as `inFlight`, with an estimate of its prompt: aborted in flight, it had
 * reached the provider, which processes and bills the prompt whether or not
 * anyone reads the answer. No provider reports more for it; see
 * {@link estimatePromptTokens}.
 */
const usageBeforeFailure = new WeakMap<object, UsageBeforeFailure>();

/** The summed usage of the completed steps, each step's own (`calls`), and the call still in flight, if any. */
type UsageBeforeFailure = Required<MappedUsage> & {
  calls: (Required<MappedUsage> & { fast: boolean })[];
  inFlight?: { promptTokens: number };
};

/** The usage of the model calls a failed or aborted turn had made, or null when none had started. */
export function usageCompletedBeforeFailure(err: unknown): UsageBeforeFailure | null {
  return err !== null && typeof err === "object" ? usageBeforeFailure.get(err) ?? null : null;
}

/**
 * What one attached image or file is counted as. Providers bill an image by
 * its pixels after scaling it down, not by its bytes: Anthropic scales an image
 * to about 1.15 megapixels, about 1,600 tokens, and OpenAI's high detail lands
 * in the same range. A document's cost depends on its pages, which only the
 * provider counts, so it is counted as one such image: an order of magnitude,
 * where its bytes would be off by a thousandfold.
 */
const ATTACHMENT_PROMPT_TOKENS = 1_600;

/** The part types that carry an image or a file, in a message or a tool result, at the SDK and at the provider level. */
const ATTACHMENT_PARTS = new Set(["image", "file", "media", "image-data", "file-data", "image-url", "file-url"]);

/**
 * The prompt tokens a model call sent: about one per four characters of its
 * text (instructions, messages, tools), plus {@link ATTACHMENT_PROMPT_TOKENS}
 * per attachment, whose bytes are never read. Called only when a turn fails
 * with the call in flight.
 */
function estimatePromptTokens(call: unknown): number {
  let chars = 0;
  let attachments = 0;
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      chars += value.length;
      return;
    }
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.type === "string" && ATTACHMENT_PARTS.has(record.type)) {
      attachments += 1;
      return;
    }
    for (const [key, item] of Object.entries(record)) {
      chars += key.length;
      visit(item);
    }
  };
  visit(call);
  return Math.ceil(chars / 4) + attachments * ATTACHMENT_PROMPT_TOKENS;
}

/** What the model-request middleware tells the usage collector about each request it sends. */
interface RequestObserver {
  /** A request (the first of a call, or a retry) is sent with this prompt and these tools. */
  requestStarted(request: { prompt: unknown; tools?: unknown }): void;
  /** The request failed with `err`, and the SDK may retry it. */
  requestFailed(err: unknown): void;
}

/**
 * Sums each answered model call's usage (`onLanguageModelCallEnd`), tracks the
 * request in flight (through the model middleware, which sees every retry),
 * and pins both to the turn's error.
 *
 * A request the provider answered with an error (a 429, a 529) was refused,
 * not billed: it is no longer in flight, including while the SDK waits to
 * retry it. A request that failed without an answer (aborted, timed out, a
 * dropped connection) had reached the provider and stays in flight.
 */
function completedCallsUsage() {
  // A 5m count of 0 prices exactly like an absent split (every write at `cacheWrite`).
  const total = { promptTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, cacheCreation5mInputTokens: 0 };
  const calls: UsageBeforeFailure["calls"] = [];
  // What the request in flight sent, kept by reference: it is estimated only if the turn fails.
  let inFlight: { prompt: unknown; tools?: unknown } | undefined;
  const requests: RequestObserver = {
    requestStarted: (request) => {
      inFlight = { prompt: request.prompt, tools: request.tools };
    },
    requestFailed: (err) => {
      if (APICallError.isInstance(err) && err.statusCode !== undefined) inFlight = undefined;
    },
  };
  return {
    requests,
    onLanguageModelCallEnd: (event: { usage?: unknown; providerMetadata?: unknown }) => {
      inFlight = undefined;
      const usage = mapUsage(event.usage);
      const call = {
        promptTokens: usage.promptTokens ?? 0,
        completionTokens: usage.completionTokens ?? 0,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
        cacheCreation5mInputTokens: usage.cacheCreation5mInputTokens ?? 0,
      };
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += call[key];
      calls.push({ ...call, fast: ranFast(event.providerMetadata) });
    },
    pinTo(err: unknown): void {
      if ((calls.length > 0 || inFlight) && err !== null && typeof err === "object") {
        usageBeforeFailure.set(err, {
          ...total,
          calls: [...calls],
          ...(inFlight ? { inFlight: { promptTokens: estimatePromptTokens(inFlight) } } : {}),
        });
      }
    },
  };
}

/**
 * Whether the provider reports that a model call ran in fast mode: Anthropic
 * echoes `usage.speed`, OpenAI the `service_tier` it actually served, which can
 * fall back to `default` under load. Read from the response, never from the
 * request, because that is what the call is billed at.
 */
function ranFast(providerMetadata: unknown): boolean {
  if (!providerMetadata || typeof providerMetadata !== "object") return false;
  const meta = providerMetadata as { anthropic?: { usage?: { speed?: unknown } }; openai?: { serviceTier?: unknown } };
  return meta.anthropic?.usage?.speed === "fast" || meta.openai?.serviceTier === "fast" || meta.openai?.serviceTier === "priority";
}

function mapUsage(u: unknown): MappedUsage {
  if (!u || typeof u !== "object") return {};
  const o = u as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
  // AI SDK v6 normalizes the cache breakdown under `inputTokenDetails`
  // ({ noCacheTokens, cacheReadTokens, cacheWriteTokens }); `inputTokens` is the
  // TOTAL (noCache + read + write). We fall back to the deprecated top-level
  // `cachedInputTokens` for cache reads on providers that don't fill the details.
  // The gateway feeds this the CUMULATIVE usage (see cumulativeUsage), so the
  // cache reads/writes are summed across EVERY step — a multi-step turn's
  // incremental caching (the `prepareStep` marker) is counted once per step,
  // never lost. Verified live on OpenAI/Anthropic/Bedrock.
  const details = (o.inputTokenDetails ?? {}) as Record<string, unknown>;
  const cacheCreationInputTokens = num(details.cacheWriteTokens);
  const cacheCreation5mInputTokens = cacheWrite5mOf(o.raw, cacheCreationInputTokens);
  return {
    promptTokens: num(o.inputTokens),
    completionTokens: num(o.outputTokens),
    cachedInputTokens: num(details.cacheReadTokens) ?? num(o.cachedInputTokens),
    cacheCreationInputTokens,
    ...(cacheCreation5mInputTokens !== undefined ? { cacheCreation5mInputTokens } : {}),
  };
}

/**
 * The 5-minute-TTL share of one step's cache writes, from the raw provider usage
 * the SDK passes through on each step (`usage.raw`). Anthropic splits its writes
 * by TTL there — `cache_creation: { ephemeral_5m_input_tokens,
 * ephemeral_1h_input_tokens }`, summing to `cache_creation_input_tokens` — and
 * prices them differently (1.25× vs 2× input); the SDK normalizes only the
 * total. Undefined when the step carries no split (every other provider).
 */
function cacheWrite5mOf(raw: unknown, cacheWriteTotal: number | undefined): number | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const split = (raw as Record<string, unknown>).cache_creation;
  if (!split || typeof split !== "object") return undefined;
  const { ephemeral_5m_input_tokens: m5, ephemeral_1h_input_tokens: h1 } = split as Record<string, unknown>;
  if (typeof m5 === "number") return m5;
  if (typeof h1 === "number" && cacheWriteTotal !== undefined) return Math.max(0, cacheWriteTotal - h1);
  return undefined;
}

/**
 * The cumulative token usage of a whole turn, across every step.
 *
 * AI SDK 7 made `usage` cumulative and deprecated `totalUsage`; in v6 it was
 * the other way round — `usage` was the final step only. Reading the wrong one
 * does not throw, it silently bills a multi-step turn as if it were just its
 * last step, so this decision lives in exactly one place. `totalUsage` remains
 * as a defensive fallback for a provider that fills only the old field.
 * Pinned by the "cumulative usage across SDK majors" tests in base.test.ts.
 */
function cumulativeUsage(result: unknown): unknown {
  const r = (result ?? {}) as { usage?: unknown; totalUsage?: unknown };
  return r.usage ?? r.totalUsage;
}

/**
 * Per-turn reasoning blocks. v7 moved the final step's metadata off the top
 * level onto `finalStep`, deprecating the top-level `reasoning`; both are read
 * so neither shape silently yields nothing.
 */
function finalStepReasoning(result: unknown): unknown[] | undefined {
  const r = (result ?? {}) as { reasoning?: unknown[]; finalStep?: { reasoning?: unknown[] } };
  return r.finalStep?.reasoning ?? r.reasoning;
}

/** Streaming counterpart of {@link finalStepReasoning}: both fields are Promises. */
async function finalStepReasoningAsync(result: unknown): Promise<unknown[] | undefined> {
  const r = (result ?? {}) as {
    reasoning?: Promise<unknown[]>;
    finalStep?: Promise<{ reasoning?: unknown[] }>;
  };
  const final = r.finalStep ? await r.finalStep : undefined;
  return final?.reasoning ?? (r.reasoning ? await r.reasoning : undefined);
}

/**
 * The turn's response messages, across every step. v7 exposes them as
 * `responseMessages` (a Promise on the streamed result) and deprecates the
 * final step's `response.messages`, which v6 accumulated the same way.
 */
async function responseMessagesOf(result: unknown): Promise<ModelMessage[] | undefined> {
  const r = (result ?? {}) as {
    responseMessages?: ModelMessage[] | PromiseLike<ModelMessage[]>;
    response?: { messages?: ModelMessage[] } | PromiseLike<{ messages?: ModelMessage[] }>;
  };
  const messages = (await r.responseMessages) ?? (await r.response)?.messages;
  return Array.isArray(messages) && messages.length > 0 ? messages : undefined;
}

/**
 * What a tool call that failed is recorded and streamed as. The SDK reports a
 * call it refused (arguments that do not fit the schema, an unknown tool) and
 * a tool that threw as a `tool-error` part, apart from the results. For an
 * unknown tool its message goes on to list every tool of the agent, which the
 * model has and a client has no use for: only the first sentence is kept.
 */
function failedCallOutput(error: unknown): { error: string } {
  const message = errMsg(error).replace(/^(?:AI_NoSuchToolError: )?(Model tried to call unavailable tool .*?) Available tools: .*$/s, "$1");
  return { error: message || "The tool call failed" };
}

/** Turn the `tool-error` parts of an SDK full stream into results carrying the error. */
async function* withFailedCallsAsResults(source: AsyncIterable<unknown>): AsyncGenerator<unknown> {
  for await (const chunk of source) {
    const part = chunk as { type?: string; toolCallId?: string; toolName?: string; error?: unknown };
    yield part.type === "tool-error"
      ? { type: "tool-result", toolCallId: part.toolCallId, toolName: part.toolName, output: failedCallOutput(part.error) }
      : chunk;
  }
}

function normalizeSdkSteps(rawSteps: unknown): SdkStep[] {
  if (!Array.isArray(rawSteps)) return [];
  return rawSteps.map((raw): SdkStep => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const toolCalls = Array.isArray(s.toolCalls)
      ? (s.toolCalls as Record<string, unknown>[]).map((tc) => ({
          toolCallId: String(tc.toolCallId ?? ""),
          toolName: String(tc.toolName ?? ""),
          args: tc.input,
        }))
      : undefined;
    const failedCalls = Array.isArray(s.content)
      ? (s.content as Record<string, unknown>[]).filter((part) => part.type === "tool-error")
      : [];
    const toolResults = Array.isArray(s.toolResults)
      ? [
          ...(s.toolResults as Record<string, unknown>[]).map((tr) => ({
            toolCallId: String(tr.toolCallId ?? ""),
            result: tr.output,
          })),
          ...failedCalls.map((part) => ({
            toolCallId: String(part.toolCallId ?? ""),
            result: failedCallOutput(part.error),
          })),
        ]
      : undefined;
    return {
      text: typeof s.text === "string" ? s.text : undefined,
      stepType: typeof s.stepType === "string" ? s.stepType : undefined,
      toolCalls,
      toolResults,
      reasoningDetails: Array.isArray(s.reasoning) ? s.reasoning : undefined,
      finishReason: typeof s.finishReason === "string" ? s.finishReason : undefined,
      usage: mapUsage(s.usage),
      ...(ranFast(s.providerMetadata) ? { fast: true } : {}),
      ...(typeof (s.performance as { responseTimeMs?: unknown } | undefined)?.responseTimeMs === "number"
        ? { responseTimeMs: (s.performance as { responseTimeMs: number }).responseTimeMs }
        : {}),
    };
  });
}

/** Anthropic signed-thinking metadata, carried on a v6 reasoning part's providerMetadata. */
function anthropicReasoningMeta(providerMetadata: unknown): { signature?: string; redactedData?: string } {
  if (!providerMetadata || typeof providerMetadata !== "object") return {};
  const anthropic = (providerMetadata as Record<string, unknown>).anthropic;
  if (!anthropic || typeof anthropic !== "object") return {};
  const m = anthropic as Record<string, unknown>;
  return {
    signature: typeof m.signature === "string" ? m.signature : undefined,
    redactedData: typeof m.redactedData === "string" ? m.redactedData : undefined,
  };
}

/** Coerce SDK reasoningDetails (loosely typed `unknown[]`) into our ReasoningDetail[] shape. */
function normaliseReasoningDetails(details: unknown[] | undefined): ReasoningDetail[] | undefined {
  if (!details || details.length === 0) return undefined;

  const out: ReasoningDetail[] = [];
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const obj = d as Record<string, unknown>;
    // AI SDK v6: reasoning parts are `{ type: 'reasoning', text, providerMetadata? }`.
    // The Anthropic signature / redacted blob live under `providerMetadata.anthropic`.
    if (obj.type === "reasoning") {
      const meta = anthropicReasoningMeta(obj.providerMetadata);
      if (meta.redactedData) {
        out.push({ type: "redacted", data: meta.redactedData });
      } else if (typeof obj.text === "string" && obj.text.length > 0) {
        out.push({ type: "text", text: obj.text, ...(meta.signature ? { signature: meta.signature } : {}) });
      }
    } else if (obj.type === "text" && typeof obj.text === "string") {
      // Legacy v4/v5 shape (also matches older cached rows).
      const sig = typeof obj.signature === "string" ? obj.signature : undefined;
      out.push({ type: "text", text: obj.text, ...(sig ? { signature: sig } : {}) });
    } else if (obj.type === "redacted" && typeof obj.data === "string") {
      out.push({ type: "redacted", data: obj.data });
    }
    // Unknown types silently dropped — they cannot be re-injected anyway.
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Map AI SDK step results into our persisted StepDetail[] shape.
 *
 * Each step becomes one StepDetail with index, stepType, text, toolCalls,
 * toolResults, reasoning (per-step), finishReason, usage and durationMs.
 *
 * `durationMs` is approximated by distributing the total wall-clock duration
 * proportionally across steps (the SDK does not expose per-step timing in
 * v4); for single-step responses this collapses to the full duration.
 */
export function buildSteps(steps: SdkStep[], totalDurationMs: number, timeline?: CallTimeline): StepDetail[] {
  if (steps.length === 0) return [];
  const perStepDuration = Math.max(0, Math.floor(totalDurationMs / steps.length));
  const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

  return steps.map((s, i) => {
    const reasoning = normaliseReasoningDetails(s.reasoningDetails);
    const detail: StepDetail = {
      index: i,
      stepType: (s.stepType as StepDetail["stepType"]) ?? "initial",
      text: s.text ?? "",
      toolCalls: (s.toolCalls ?? []).map((tc) => {
        const run = timeline?.toolRuns.get(tc.toolCallId);
        return {
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args: tc.args as Record<string, unknown>,
          ...(run ? { startedAt: iso(run.startedAt) } : {}),
          ...(run?.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
        };
      }),
      finishReason: s.finishReason ?? "stop",
      // The SDK's own measure of the model request when it reports one; the
      // even share of the call's time otherwise (older SDKs, tests).
      durationMs: s.responseTimeMs !== undefined ? Math.round(s.responseTimeMs) : perStepDuration,
      ...(timeline?.stepStarts[i] !== undefined ? { startedAt: iso(timeline.stepStarts[i]) } : {}),
    };
    if (s.toolResults && s.toolResults.length > 0) {
      detail.toolResults = s.toolResults.map((tr) => ({
        toolCallId: tr.toolCallId,
        result: tr.result,
      }));
    }
    if (reasoning) detail.reasoning = reasoning;
    if (s.usage?.promptTokens !== undefined) detail.promptTokens = safeTokens(s.usage.promptTokens);
    if (s.usage?.completionTokens !== undefined) detail.completionTokens = safeTokens(s.usage.completionTokens);
    if (s.usage?.cachedInputTokens !== undefined) detail.cachedInputTokens = safeTokens(s.usage.cachedInputTokens);
    if (s.usage?.cacheCreationInputTokens !== undefined) detail.cacheCreationInputTokens = safeTokens(s.usage.cacheCreationInputTokens);
    if (s.usage?.cacheCreation5mInputTokens !== undefined) detail.cacheCreation5mInputTokens = safeTokens(s.usage.cacheCreation5mInputTokens);
    if (s.fast) detail.fast = true;
    return detail;
  });
}

/** Aggregate reasoning at message level by concatenating per-step reasoning details in order. */
export function aggregateReasoning(steps: StepDetail[]): ReasoningDetail[] | undefined {
  const out: ReasoningDetail[] = [];
  for (const step of steps) {
    if (step.reasoning) out.push(...step.reasoning);
  }
  return out.length > 0 ? out : undefined;
}

/** Build the final ChatResponse payload from resolved LLM result data. */
function buildChatResponse(
  text: string,
  rawSteps: SdkStep[],
  topLevelReasoning: unknown[] | undefined,
  usage: MappedUsage,
  durationMs: number,
  modelId: string,
  providerName: string,
  timeline?: CallTimeline,
): ChatResponse {
  const steps = buildSteps(rawSteps, durationMs, timeline);
  const { promptTokens, completionTokens, cachedInputTokens, cacheCreationInputTokens, cacheCreation5mInputTokens } =
    buildUsage(usage, rawSteps);

  // Prefer the SDK's top-level reasoningDetails when available (it already has
  // the canonical signed blocks for Anthropic). Fallback to per-step aggregation.
  const reasoning =
    normaliseReasoningDetails(topLevelReasoning) ?? aggregateReasoning(steps);

  return {
    // Strip chain-of-thought the model may have leaked inline into the reply
    // text (e.g. <reasoning>…</reasoning>). Both chat and chatStream funnel
    // their final text through here, so this is the single provider-agnostic
    // chokepoint upstream of persistence and every channel. steps[].text is
    // intentionally left raw so the debug trail still shows what was emitted.
    text: stripReasoningTags(text),
    steps,
    ...(reasoning ? { reasoning } : {}),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      ...(cacheCreation5mInputTokens !== undefined ? { cacheCreation5mInputTokens } : {}),
      ...(rawSteps.length > 0 && rawSteps.every((s) => s.fast) ? { fast: true } : {}),
    },
    durationMs,
    model: modelId,
    provider: providerName,
  };
}

/**
 * Lift any `role: "system"` entries sitting inside the `messages` array out of
 * it. Some histories carry a persisted system message mid-conversation (e.g. a
 * webhook trigger stores its rendered context prompt as a system row so it
 * survives multi-turn — see webhook-engine.ts), and a pre-LLM hook's one-shot
 * context arrives the same way. Bedrock's convertToBedrockChatMessages rejects
 * a system message among the turns outright (AI_UnsupportedFunctionalityError);
 * OpenAI/Anthropic only warn. System context is position-independent, so they
 * are lifted here once for every provider.
 *
 * They are kept apart from the request's own `system` (`systemTail`, in their
 * original order) because the two are cached differently: `system` is the
 * agent's prompt, identical for every conversation, while this text belongs to
 * one conversation. A provider that marks a cache breakpoint puts the marker
 * after `system` and sends this text after it; every other provider receives
 * the one string `joinSystemText` makes of the two.
 */
function foldSystemMessages(
  system: string | undefined,
  messages: ModelMessage[],
): { system: string | undefined; systemTail?: string; messages: ModelMessage[] } {
  const inline = messages.filter(
    (m): m is ModelMessage & { role: "system"; content: string } => m.role === "system",
  );
  if (inline.length === 0) return { system, messages };

  const tail = inline.map((m) => m.content).filter(Boolean).join("\n\n");
  return {
    system,
    ...(tail.length > 0 ? { systemTail: tail } : {}),
    messages: messages.filter((m) => m.role !== "system"),
  };
}

/** The agent's system prompt and the conversation's own system text as one string, for a provider that marks no cache breakpoint. */
export function joinSystemText(system: string | undefined, systemTail: string | undefined): string | undefined {
  if (!systemTail) return system;
  const merged = [system, systemTail].filter(Boolean).join("\n\n");
  return merged.length > 0 ? merged : undefined;
}

/** Content parts of a message as an array (empty string → no parts) — used to
 * merge two same-role messages without losing or double-nesting content. */
function contentParts(content: unknown): unknown[] {
  if (typeof content === "string") return content.length > 0 ? [{ type: "text", text: content }] : [];
  return Array.isArray(content) ? content : [];
}

/**
 * Placeholder user turn prepended to an assistant-first conversation so strict
 * chat templates (which require the message array to START with `user`) accept it.
 * Request-only (never persisted); "[no-op]" marks it as an ignorable opener.
 */
const NOOP_USER_TURN: ModelMessage = { role: "user", content: "[no-op]" };

/**
 * Normalize a messages array for providers whose chat template is STRICT about
 * roles (e.g. gemma/mistral served via Nebius or Bedrock reject anything that is
 * not a clean user/assistant/… alternation starting with `user`):
 *   1. Merge consecutive same-role messages (a sibling of foldSystemMessages) —
 *      this also masks a same-`created_at` ordering flip in the persisted history.
 *   2. Ensure the array starts with a user turn: proactive / agent-initiated
 *      conversations legitimately open with an assistant greeting, so PREPEND a
 *      harmless placeholder rather than drop the greeting.
 * A well-formed conversation is returned unchanged (no cache-prefix churn). Pure.
 */
export function normalizeStrictConversation(messages: ModelMessage[]): ModelMessage[] {
  const merged: ModelMessage[] = [];
  for (const m of messages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      merged[merged.length - 1] = {
        ...prev,
        content: [...contentParts(prev.content), ...contentParts(m.content)],
      } as ModelMessage;
    } else {
      merged.push(m);
    }
  }
  return merged.length > 0 && merged[0].role === "assistant" ? [NOOP_USER_TURN, ...merged] : merged;
}

/**
 * Optional per-provider transform applied to the folded `{system, messages}`
 * immediately before the SDK call. Anthropic/Bedrock use it to inject cache
 * breakpoints (see providers/anthropic.ts, providers/bedrock.ts). The `modelId`
 * lets a hook gate provider-specific behaviour on the concrete model (e.g.
 * Bedrock only injects a `cachePoint` for cache-capable model families). Must be
 * a pure function.
 */
export type PrepareMessages = (input: {
  system: string | undefined;
  /** System text that belongs to this conversation only (see `foldSystemMessages`); never inside a cached block. */
  systemTail?: string;
  messages: ModelMessage[];
  modelId: string;
  /** Cross-turn cache TTL (Anthropic). Undefined → provider default (1h). */
  ttl?: CacheTtl;
  /** Neither a later request nor a later step of this call repeats the messages (`cacheConfig.singleUseMessages`). */
  singleUse?: boolean;
}) => PreparedPrompt;

interface PreparedPrompt {
  instructions: Instructions | undefined;
  messages: ModelMessage[];
  /** Call options the prepared prompt needs, set on top of the request's own. */
  providerOptions?: ChatRequest["providerOptions"];
}

/**
 * Claude reasoning budgets (tokens) per preset level, for the legacy
 * `enabled` + budget shape on both Claude-serving providers (Bedrock accepts a
 * budget in [1024, 64000]). Budget models expose only the three presets.
 */
const CLAUDE_THINKING_BUDGETS: Record<"low" | "medium" | "high", number> = {
  low: 4096,
  medium: 12000,
  high: 24000,
};

/** The token budget for a requested level; anything but low/high reads as medium. */
export function claudeThinkingBudget(level: string): number {
  return CLAUDE_THINKING_BUDGETS[level === "low" || level === "high" ? level : "medium"];
}

export interface ProviderHooks {
  prepareMessages?: PrepareMessages;
  /**
   * Multi-step cache marker (Phase 3). Wired into the AI SDK `prepareStep` hook
   * so the tool messages that accumulate within one agentic turn become
   * incrementally cacheable step-to-step. See `makeStepMarker` in prompt-caching.ts.
   */
  stepMarker?: (input: StepMarkerInput) => { messages?: ModelMessage[] };
  /**
   * When true, the folded messages are run through `normalizeStrictConversation`
   * before the call — for providers hosting strict chat templates (Nebius,
   * Bedrock) that reject non-alternating or assistant-first conversations.
   */
  strictTemplate?: boolean;
  /**
   * Rewrites tool calls and results as plain text, for a provider that cannot
   * forbid tool calls while the conversation holds some (Bedrock). Applied on
   * the last step of a tool loop, see `buildPrepareStep`.
   */
  toolContentAsText?: (messages: ModelMessage[]) => ModelMessage[];
}

/** `message` without its reasoning; none when nothing else is left. */
export function withoutReasoning(message: ModelMessage): ModelMessage[] {
  if (message.role !== "assistant" || typeof message.content === "string") return [message];
  const content = message.content.filter((part) => part.type !== "reasoning" && part.type !== "reasoning-file");
  if (content.length === message.content.length) return [message];
  return content.length > 0 ? [{ ...message, content }] : [];
}

/** The steps a tool loop may take; undefined for a single-step call, which only collects the model's tool calls. */
function toolLoopSteps({ tools, maxSteps = 1 }: ChatRequest): number | undefined {
  return maxSteps > 1 && tools && Object.keys(tools).length > 0 ? maxSteps : undefined;
}

/**
 * The AI SDK `prepareStep` of one call, or undefined when it has nothing to do:
 *  - it moves the provider's cache marker (`stepMarker`), binding the concrete
 *    `modelId` (the SDK gives a model object, not its id) and the instance's
 *    `cacheConfig.userTurn`;
 *  - it forbids tool calls on the last step of a tool loop, so the model answers
 *    with what it has instead of calling a tool whose result it never reads.
 *    The definitions stay in the request (`toolChoice: "none"`, not an empty
 *    tool set): Anthropic refuses a history with tool calls without them.
 */
function buildPrepareStep(hooks: ProviderHooks | undefined, modelId: string, request: ChatRequest) {
  const stepMarker = request.cacheConfig?.enabled === false ? undefined : hooks?.stepMarker;
  const steps = toolLoopSteps(request);
  if (!stepMarker && !steps) return undefined;
  return ({ stepNumber, messages }: { stepNumber: number; messages: ModelMessage[] }) => {
    const marked = stepMarker?.({ stepNumber, messages, modelId, userTurn: request.cacheConfig?.userTurn }) ?? {};
    if (!steps || stepNumber < steps - 1) return marked;
    const last = marked.messages ?? messages;
    return { messages: hooks?.toolContentAsText?.(last) ?? last, toolChoice: "none" as const };
  };
}

/**
 * Compact structural summary of a messages array — role sequence + per-message
 * content-part shapes — so a non-alternating roles / malformed-turn bug is
 * visible at a glance (e.g. `user[text] , assistant[text] , user[text+text]`).
 */
function describeMessages(messages: ModelMessage[]): string {
  return messages
    .map((m) => {
      const c = (m as { content?: unknown }).content;
      if (typeof c === "string") return `${m.role}(str:${c.length})`;
      if (Array.isArray(c)) return `${m.role}[${c.map((p) => (p as { type?: string }).type ?? "?").join("+")}]`;
      return `${m.role}(?)`;
    })
    .join(" , ");
}

/**
 * Log detail of a provider SDK error (AI SDK `APICallError` & friends) before
 * it propagates. Without this an upstream 400/500 reaches the global HTTP
 * filter as a bare status message ("Bad Request"), with the provider's actual
 * reason (`responseBody`) discarded. `ctx` is the folded request actually sent
 * to the SDK — dumped structurally (never raw) so role-alternation /
 * message-shape bugs are visible. `responseBody` can echo request/message text
 * back (e.g. a content-policy 400), so it is NEVER logged raw: only its length
 * plus the machine-readable error type/code, extracted by `errorBodyReason`.
 * Duck-typed, no SDK import.
 */
/**
 * Character count of the instructions, whatever shape they arrive in. Since v7
 * these can be a plain string OR a (cache-marked) system message, so a bare
 * `.length` would read `undefined` on exactly the caching path — the one where
 * the log matters most.
 */
function describeInstructions(instructions: Instructions | undefined): string {
  if (!instructions) return "none";
  const textOf = (v: Instructions): number => {
    if (typeof v === "string") return v.length;
    if (Array.isArray(v)) return v.reduce((n, m) => n + String(m.content ?? "").length, 0);
    return String(v.content ?? "").length;
  };
  return `present(${textOf(instructions)})`;
}

/**
 * The error type/code out of a provider's JSON error body, and nothing else.
 * Every provider nests it differently and some answer plain text, so this is
 * best-effort by design: a miss returns `null` and the caller logs the length
 * alone. Deliberately does NOT read `message` — that is the field that quotes
 * the offending content back.
 */
function errorBodyReason(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object") return null;
    const root = parsed as Record<string, unknown>;
    const nested = (root.error && typeof root.error === "object" ? root.error : {}) as Record<string, unknown>;
    for (const candidate of [nested.type, nested.code, root.__type, root.type, root.code]) {
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 120);
    }
    return null;
  } catch {
    return null;
  }
}

/** The folded request a failed call sent, and the caller's signal. */
type CallContext = { system: Instructions | undefined; messages: ModelMessage[]; abortSignal?: AbortSignal };

/**
 * Whether the caller cancelled the call: its signal is aborted for a reason
 * other than its own deadline (`AbortSignal.timeout` carries a `TimeoutError`).
 * The message coordinator does this every time a follow-up message preempts a
 * turn, so it is a routine path and not a provider failure — the same
 * distinction the gateway makes when it records the call.
 */
function cancelledByCaller(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && (signal.reason as { name?: unknown } | undefined)?.name !== "TimeoutError";
}

function logProviderError(
  providerName: string,
  modelId: string,
  err: unknown,
  ctx?: CallContext,
): void {
  if (cancelledByCaller(ctx?.abortSignal)) {
    log.debug("ai-gateway", `${providerName}/${modelId} call cancelled by its caller`);
    return;
  }
  const e = err as {
    name?: unknown;
    statusCode?: unknown;
    responseBody?: unknown;
    url?: unknown;
    message?: unknown;
  };
  const parts = [
    `${providerName}/${modelId} call failed:`,
    typeof e?.name === "string" ? e.name : "Error",
    e?.statusCode != null ? `status=${String(e.statusCode)}` : "",
    typeof e?.message === "string" ? e.message : String(err),
  ];
  if (e?.responseBody != null) {
    // A provider error body commonly echoes the offending request/message text
    // back (e.g. a content-policy 400 quoting the flagged content), so it is
    // exactly as sensitive as `ctx.messages` above — which is why that side is
    // never logged raw, only via `describeMessages`'s structural summary. Same
    // here: the length, plus the error TYPE/CODE, which is the half that names
    // the reason (`ValidationException`, `invalid_request_error`) and carries no
    // free text. This used to log 2000 raw characters under DEBUG_LLM_PAYLOAD;
    // that toggle is gone, and the per-instance `debug_enabled` capture is where
    // a full request is inspected.
    const body = String(e.responseBody);
    parts.push(`body_length=${body.length}`);
    const reason = errorBodyReason(body);
    if (reason) parts.push(`body_reason=${reason}`);
  }
  if (typeof e?.url === "string") parts.push(`url=${e.url}`);
  log.error("ai-gateway", parts.filter(Boolean).join(" "));
  if (ctx) {
    log.error(
      "ai-gateway",
      `  system=${describeInstructions(ctx.system)} | roles: ${describeMessages(ctx.messages)}`,
    );
  }
}

/**
 * Run a provider SDK call, logging full error detail (+ the folded request) before
 * rethrowing (behaviour otherwise unchanged). Accepts sync-or-async `run` because
 * the SDK wrappers are typed inconsistently — `tracedStreamText` returns a value
 * synchronously while `tracedGenerateText` returns a Promise.
 */
async function withProviderErrorLog<T>(
  providerName: string,
  modelId: string,
  ctx: CallContext,
  run: () => T | Promise<T>,
): Promise<Awaited<T>> {
  try {
    return await run();
  } catch (err) {
    logProviderError(providerName, modelId, err, ctx);
    throw err;
  }
}

/**
 * Transport-layer backstop for the sampling temperature: never forward a
 * `temperature` to a model that rejects it (reasoning models, or when thinking
 * is on). config-resolver already gates this for every current caller (it stores
 * `null` when unsupported); this guarantees it at the single point where the
 * value is read into the SDK call, so any future caller that builds a ChatRequest
 * directly (e.g. a new endpoint) can't leak a stale temperature into a 400. Uses
 * the same `temperatureSupported` predicate as config-resolver, so a legitimately
 * supported temperature is never stripped.
 */
function temperatureCallParam(
  providerName: string,
  modelId: string,
  request: ChatRequest,
): { temperature?: number } {
  if (request.temperature == null) return {};
  return temperatureSupported(providerName, modelId, !!request.thinking)
    ? { temperature: request.temperature }
    : {};
}

/**
 * The middleware around each model request a call makes (its first and each
 * retry, since the SDK retries inside one model call).
 *
 * It logs every retry: neither the SDK's callbacks nor `ai_logs` see one, and
 * each can add seconds to a turn. A request that starts after the previous
 * request of the same call failed is a retry: a failure the SDK does not retry
 * ends the call. It tells `observer` what each request sent and how it failed,
 * and runs `deadline` while a request waits for the provider: to start
 * answering (the whole answer, or a stream's first bytes), then for each piece
 * of a streamed answer.
 *
 * A tool call made although the request forbids them (the last step of a tool
 * loop) is dropped: the SDK would fail the whole call for it, and with it the
 * text the model may have written beside it. The step then ends as an answer.
 */
function requestMiddleware(
  providerName: string,
  modelId: string,
  observer: RequestObserver,
  deadline: RequestDeadline | undefined,
  exchanges?: ExchangeRecorder,
): LanguageModelMiddleware {
  let lastFailure: unknown;
  const attempt = async <T>(params: { prompt: unknown; tools?: unknown; abortSignal?: AbortSignal }, run: () => PromiseLike<T>): Promise<T> => {
    // Cancelled before it is sent: not a request, so it is neither recorded nor counted as spent.
    params.abortSignal?.throwIfAborted();
    if (lastFailure !== undefined) {
      log.warn("ai-gateway", `${providerName}/${modelId} retry after ${classifyProviderError(lastFailure)}`);
    }
    observer.requestStarted(params);
    exchanges?.begin(lastFailure !== undefined, params);
    deadline?.start();
    try {
      const result = await run();
      lastFailure = undefined;
      exchanges?.answered(result);
      return result;
    } catch (err) {
      lastFailure = err;
      observer.requestFailed(err);
      exchanges?.failed(err);
      throw err;
    } finally {
      deadline?.stop();
    }
  };
  return {
    specificationVersion: "v4",
    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await attempt(params, doGenerate);
      if (params.toolChoice?.type !== "none") return result;
      const content = result.content
        .filter((part) => part.type !== "tool-call")
        .map((part) => (part.type === "text" ? { ...part, text: stripToolCallBlocks(part.text) } : part));
      return { ...result, content, finishReason: asAnswer(result.finishReason) };
    },
    wrapStream: async ({ doStream, params }) => {
      const result = await attempt(params, doStream);
      const stream = deadline ? deadline.watch(result.stream) : result.stream;
      return { ...result, stream: params.toolChoice?.type === "none" ? stream.pipeThrough(withoutToolCalls()) : stream };
    },
  };
}

type ModelStream = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>["stream"];
type ModelStreamPart = ModelStream extends ReadableStream<infer Part> ? Part : never;

/** The parts that announce, spell out and complete a tool call. */
const TOOL_CALL_PARTS = new Set(["tool-input-start", "tool-input-delta", "tool-input-end", "tool-call"]);

function asAnswer<T extends { unified: string }>(reason: T): T {
  return reason.unified === "tool-calls" ? { ...reason, unified: "stop" } : reason;
}

function withoutToolCalls(): TransformStream<ModelStreamPart, ModelStreamPart> {
  return new TransformStream({
    transform: (part, out) => {
      if (TOOL_CALL_PARTS.has(part.type)) return;
      out.enqueue(part.type === "finish" ? { ...part, finishReason: asAnswer(part.finishReason) } : part);
    },
  });
}

/** The parts of a streamed answer that show the model at work. */
const OUTPUT_PARTS = new Set(["text-delta", "reasoning-delta", "tool-input-delta", "tool-call", "file", "reasoning-file"]);

/**
 * The bounds on each model request of one call. Their signal is the call's, so
 * a request that runs out of time ends the call with a `TimeoutError`; they run
 * only while a request waits for the provider, and never while the call's tools
 * run.
 *
 * The bounds on a stream are kept here and not left to the SDK's `firstChunkMs`
 * and `chunkMs`, which ignore a delta without text. Claude Opus 5.6 and Sonnet
 * 5.6 send only those while they think, one every second or two, and the
 * summary when the block ends: the SDK would cut a long thought as a silence.
 */
interface RequestDeadline {
  signal: AbortSignal;
  start(): void;
  stop(): void;
  watch(stream: ModelStream): ModelStream;
}

function requestDeadline(bounds: { requestMs?: number; firstChunkMs?: number; chunkMs?: number }): RequestDeadline {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => clearTimeout(timer);
  const arm = (timeoutMs: number | undefined, message: string) => {
    stop();
    if (timeoutMs === undefined) return;
    timer = setTimeout(() => controller.abort(new DOMException(message, "TimeoutError")), timeoutMs);
  };
  return {
    signal: controller.signal,
    start: () => arm(bounds.requestMs, "The model request timed out."),
    stop,
    watch: (stream) => {
      const reader = stream.getReader();
      arm(bounds.firstChunkMs, "The model sent no output in time.");
      return new ReadableStream({
        async pull(out) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              stop();
              out.close();
              return;
            }
            if (OUTPUT_PARTS.has(value.type)) arm(bounds.chunkMs, "The model stopped sending output.");
            out.enqueue(value);
          } catch (err) {
            stop();
            out.error(err);
          }
        },
        cancel(reason) {
          stop();
          return reader.cancel(reason);
        },
      });
    },
  };
}

/**
 * The AI SDK's download step, replaced so the engine never fetches a URL found
 * in a message. By default the SDK downloads every image or file URL the
 * provider does not take by reference — outside `utils/safe-http.ts`, with no
 * time limit, up to 2 GiB each, all parts at once — and a client-supplied
 * history can carry any number of them. The engine's own attachments arrive as
 * bytes (channel media, uploads) and never need it; a data URL is inline data
 * and never reaches this step. A URL the provider fetches itself is passed on
 * untouched; any other is refused, which fails the call.
 */
export const refuseUrlDownloads: Experimental_DownloadFunction = async (requests) =>
  requests.map(({ url, isUrlSupportedByModel }) => {
    if (isUrlSupportedByModel) return null;
    throw new DownloadError({ url: url.toString(), message: "A URL in a message part is not downloaded by the engine; send the content inline." });
  });

/** `base` with `added` set on top, provider by provider. */
function withOptions(base: ChatRequest["providerOptions"], added: ChatRequest["providerOptions"]): ChatRequest["providerOptions"] {
  if (!added) return base;
  const merged = { ...base };
  for (const [provider, options] of Object.entries(added)) merged[provider] = { ...merged[provider], ...options };
  return merged;
}

export function createProvider(
  providerName: string,
  createModel: ModelFactory,
  hooks?: ProviderHooks,
): ProviderAdapter {
  /** Fold inline system messages, then apply the provider's prepare hook (if any). */
  const prepare = (
    request: ChatRequest,
    modelId: string,
  ): PreparedPrompt => {
    const folded = foldSystemMessages(request.system, request.messages);
    // Strict-template providers (Nebius/Bedrock) need a clean user-first alternation;
    // a no-op for well-formed conversations, so the cached prefix is unchanged.
    const prepared = hooks?.strictTemplate
      ? { ...folded, messages: normalizeStrictConversation(folded.messages) }
      : folded;
    // cacheConfig.enabled === false → skip ALL markers (no cache write). Undefined
    // = enabled (backward compatible). ttl selects the cross-turn Anthropic TTL.
    if (request.cacheConfig?.enabled === false || !hooks?.prepareMessages) {
      return { instructions: joinSystemText(prepared.system, prepared.systemTail), messages: prepared.messages };
    }
    const singleUse = request.cacheConfig?.singleUseMessages === true && toolLoopSteps(request) === undefined;
    return hooks.prepareMessages({ ...prepared, modelId, ttl: request.cacheConfig?.ttl, singleUse });
  };

  /**
   * The turn's messages as a later request may replay them. Where the last step
   * ran on a rewritten conversation (`toolContentAsText`), its signed reasoning
   * is bound to that text and not to these messages: it is left out.
   */
  const replayable = (messages: ModelMessage[], stepLimitReached: boolean | undefined): ModelMessage[] =>
    stepLimitReached && hooks?.toolContentAsText ? [...messages.slice(0, -1), ...withoutReasoning(messages[messages.length - 1]!)] : messages;

  /**
   * The setup both entry points share: prepared prompt, the per-turn usage
   * collector, and the one SDK argument object, so a new SDK parameter is
   * added once.
   */
  const callSetup = (request: ChatRequest, modelId: string) => {
    const { instructions, messages, providerOptions: promptOptions } = prepare(request, modelId);
    const providerOptions = withOptions(request.providerOptions, promptOptions);
    const prepareStep = buildPrepareStep(hooks, modelId, request);
    const completed = completedCallsUsage();
    const timeline = callTimeline();
    // Only while the agent's debug flag is on: the request is the prompt.
    const exchanges = request.captureExchanges ? exchangeRecorder() : undefined;
    const { totalMs, firstChunkMs, chunkMs } = request.timeout ?? {};
    const bounds = { requestMs: request.requestTimeoutMs, firstChunkMs, chunkMs };
    const deadline = Object.values(bounds).some((ms) => ms !== undefined) ? requestDeadline(bounds) : undefined;
    const abortSignal = deadline && request.abortSignal ? AbortSignal.any([request.abortSignal, deadline.signal]) : (deadline?.signal ?? request.abortSignal);
    // A function: the model is built inside the error-logging wrapper, as before.
    const args = () => ({
      model: wrapLanguageModel({
        model: createModel(modelId, request.apiKeys),
        middleware: requestMiddleware(providerName, modelId, completed.requests, deadline, exchanges),
      }),
      instructions,
      messages,
      tools: request.tools,
      stopWhen: isStepCount(request.maxSteps ?? 1),
      abortSignal,
      experimental_download: refuseUrlDownloads,
      ...(totalMs !== undefined ? { timeout: { totalMs } } : {}),
      ...(request.maxRetries !== undefined ? { maxRetries: request.maxRetries } : {}),
      ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
      onLanguageModelCallEnd: completed.onLanguageModelCallEnd,
      onStepStart: timeline.onStepStart,
      onToolExecutionStart: timeline.onToolExecutionStart,
      onToolExecutionEnd: timeline.onToolExecutionEnd,
      ...(prepareStep ? { prepareStep } : {}),
      ...(providerOptions ? { providerOptions: providerOptions as Record<string, Record<string, never>> } : {}),
      ...temperatureCallParam(providerName, modelId, request),
    });
    const stepLimit = toolLoopSteps(request) ?? Infinity;
    return { instructions, messages, completed, timeline, exchanges, args, stepLimit };
  };

  return {
    name: providerName,

    async chat(request: ChatRequest, modelId: string): Promise<ChatResponse> {
      const start = Date.now();

      const { instructions, messages, completed, timeline, exchanges, args, stepLimit } = callSetup(request, modelId);
      const result = await withProviderErrorLog(providerName, modelId, { system: instructions, messages, abortSignal: request.abortSignal }, () =>
        tracedGenerateText(args()),
      ).catch((err: unknown) => {
        completed.pinTo(err);
        exchanges?.pinTo(err);
        throw err;
      });

      // v5+: per-turn reasoning blocks are exposed at the top level as `reasoning`
      // (array). Normalised for type safety.
      const topReasoning = finalStepReasoning(result);

      const steps = normalizeSdkSteps((result as unknown as { steps?: unknown }).steps);
      const response = buildChatResponse(
        replyTextFor(request.intermediateText, result.text, steps),
        steps,
        topReasoning,
        mapUsage(cumulativeUsage(result)),
        Date.now() - start,
        modelId,
        providerName,
        timeline,
      );
      if (steps.length >= stepLimit) response.stepLimitReached = true;
      if (exchanges) response.exchanges = exchanges.list;
      const responseMessages = await responseMessagesOf(result);
      if (responseMessages) response.responseMessages = replayable(responseMessages, response.stepLimitReached);
      return response;
    },

    async chatStream(request: ChatRequest, modelId: string): Promise<ChatStreamResult> {
      const start = Date.now();

      // wrapAISDK wraps streamText in traceable, making it return a Promise.
      // The await resolves immediately (before streaming completes) because
      // tracing happens at the model middleware level, not the streamText level.
      const { instructions, messages, completed, timeline, exchanges, args, stepLimit } = callSetup(request, modelId);
      // Observe errors at the SDK boundary, even if nobody reads fullStream.
      let streamErrorKind: string | undefined;
      const result = await withProviderErrorLog(providerName, modelId, { system: instructions, messages, abortSignal: request.abortSignal }, () =>
        tracedStreamText({ ...args(), onError: ({ error }) => { streamErrorKind = classifyProviderError(error); } }),
      );

      // v7 renamed the SDK result's `fullStream` to `stream`; the property on
      // OUR stream interface keeps its name, so only the read changes here. Each
      // read of `stream` is its own copy of the stream, so the text stream and
      // the full stream each filter their own. A copy is made only when its
      // reader starts: a caller reads one of the two, and an unread copy would
      // still queue every part of the answer.
      const fullStream = () => (result as unknown as { stream?: AsyncIterable<unknown> }).stream ?? result.fullStream;
      const policy = request.intermediateText;
      const filtered = async function* () {
        yield* applyIntermediateTextPolicy(withFailedCallsAsResults(fullStream()), policy);
      };

      return {
        textStream: textDeltas(filtered()),
        fullStream: filtered(),
        response: (async () => {
          try {
            const finalText = await result.text;
            const finalUsage = await cumulativeUsage(result);
            const sdkSteps = await result.steps;
            const steps = normalizeSdkSteps(sdkSteps);
            // v5+: per-turn reasoning blocks live on `reasoning` (Promise<array>).
            const topReasoning = await finalStepReasoningAsync(result);
            const response = buildChatResponse(
              replyTextFor(policy, finalText, steps),
              steps,
              topReasoning,
              mapUsage(finalUsage),
              Date.now() - start,
              modelId,
              providerName,
              timeline,
            );
            if (streamErrorKind) response.streamErrorKind = streamErrorKind;
            if (steps.length >= stepLimit) response.stepLimitReached = true;
                  if (exchanges) {
              exchanges.fillFromSteps(sdkSteps);
              response.exchanges = exchanges.list;
            }
            const responseMessages = await responseMessagesOf(result);
            if (responseMessages) response.responseMessages = replayable(responseMessages, response.stepLimitReached);
            return response;
          } catch (err) {
            // Stream-time provider errors surface here (not at the initial await).
            logProviderError(providerName, modelId, err, { system: instructions, messages, abortSignal: request.abortSignal });
            completed.pinTo(err);
            exchanges?.pinTo(err);
            throw err;
          }
        })(),
      };
    },
  };
}
