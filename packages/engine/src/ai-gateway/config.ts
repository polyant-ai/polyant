// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TierMapping, CostBreakdown } from "./types.js";
import { providerConfigs, getModelCapabilities } from "./model-catalog.js";
import type { ModelCapabilities, ReasoningLevel, ReasoningToggle, WireDialect } from "./model-catalog.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

// The per-model catalog (data) lives in model-catalog.ts; re-exported here so
// existing importers (`./config.js`) keep working. This file holds the LOGIC:
// model resolution, cost estimation, and the capability gates — each now a
// catalog LOOKUP with a logged regex fallback for un-catalogued model ids.
export { providerConfigs, DEFAULT_PROVIDER } from "./model-catalog.js";
export type { ProviderConfig, ModelCapabilities } from "./model-catalog.js";

export function resolveModel(provider: string, tier: string): string {
  const config = providerConfigs[provider];
  if (!config) throw new Error(`Unknown provider: ${provider}`);
  const model = config.tiers[tier as keyof TierMapping];
  if (!model) throw new Error(`Unknown tier: ${tier}`);
  return model;
}

/* ------------------------------------------------------------------ */
/*  Regex fallbacks (un-catalogued model ids only)                     */
/* ------------------------------------------------------------------ */

/**
 * The capability gates below prefer the per-model catalog. These regexes are the
 * EXPLICIT fallback for model ids not (yet) in the catalog — Bedrock/Nebius
 * catalogs drift, and a raw id may be requested before its row is added. When a
 * fallback fires, `warnCatalogFallback` logs it once per (gate, provider, model)
 * so divergence is visible. Exported so the catalog-integrity test can assert
 * that every catalogued row matches its heuristic (behaviour-preserving migration).
 */

/**
 * The Bedrock Nova family, as the cache fallbacks recognise it. Named once
 * because two gates ask about it and they must agree: an id that counted as
 * Nova for "can cache" but not for "can cache on a tool message" would be told
 * to place a `cachePoint` that Nova 400s on — the exact failure the tool-message
 * gate exists to prevent, on the path where no catalog row can correct it.
 */
const BEDROCK_NOVA = /nova/;

/** Cross-region inference-profile prefix a Bedrock model id may carry. */
const BEDROCK_REGION_PREFIX = "(?:(?:eu|us|apac|global)\\.)?";

/** The adaptive-Claude releases (Opus 4.7/4.8, Opus 5, Sonnet 5, Haiku 5, Fable 5): adaptive thinking wire, no sampling params. */
const ADAPTIVE_CLAUDE = "opus-4-[78]|opus-5|sonnet-5|haiku-5|fable-5";
const ADAPTIVE_CLAUDE_ANTHROPIC = new RegExp(`^claude-(${ADAPTIVE_CLAUDE})`);
const ADAPTIVE_CLAUDE_BEDROCK = new RegExp(`^${BEDROCK_REGION_PREFIX}anthropic\\.claude-(${ADAPTIVE_CLAUDE})`);
const ADAPTIVE_CLAUDE_ANY = new RegExp(`claude-(?:${ADAPTIVE_CLAUDE})`);

/** Bedrock families that support Converse prompt caching (`cachePoint`). */
const BEDROCK_CACHE_CAPABLE = new RegExp(`anthropic|${BEDROCK_NOVA.source}`);

/** Reasoning-capability fallback — the historical per-provider heuristic. */
export function reasoningCapableFallback(provider: string, modelId: string): boolean {
  if (!provider || !modelId) return false;
  switch (provider) {
    case "openai":
      // Reasoning families: o1, o3, o4 (any suffix) and the gpt-5 / gpt-6 lines.
      return /^(o[134]|gpt-5|gpt-6)/.test(modelId);
    case "anthropic":
      // Claude 3.7 + the Claude 4 family (sonnet, opus, haiku), sonnet-5, opus-5,
      // haiku-5, fable-5 (which also covers fable-5-1).
      return /^claude-(3-7|opus-4|opus-5|sonnet-4|sonnet-5|haiku-4|haiku-5|fable-5)/.test(modelId);
    case "bedrock":
      // Anthropic Claude 4+ (haiku/sonnet/opus — haiku LIVE-VERIFIED to reason on
      // Bedrock) + OpenAI gpt-oss (effort) + MiniMax M (live-verified), with or
      // without a cross-region inference-profile prefix (eu./us./apac./global.).
      return /^(?:(?:eu|us|apac|global)\.)?(?:anthropic\.claude-(?:haiku-4|haiku-5|sonnet-4|sonnet-5|opus-4|opus-5)|openai\.gpt-oss)|^minimax\.minimax-m/.test(modelId);
    case "nebius":
      // Reasoning families served by Nebius (emit reasoning_content). IDs carry an
      // org prefix, so match the model segment case-insensitively.
      return /(qwen3\.5|-thinking|deepseek-v4|glm-5|gpt-oss|kimi-k[23]|minimax-m|hermes-4|nemotron|reasoner)/i.test(modelId);
    default:
      return false;
  }
}

/**
 * Always-on-reasoning fallback. LIVE-VERIFIED families that reason on every call
 * even with reasoning OFF (no true off-switch, only effort is tunable):
 *   - gpt-oss (open-weight, Harmony CoT) — whatever provider serves it
 *   - OpenAI o-series (o1/o3/o4) — pure reasoning models
 *   - MiniMax M (Bedrock `minimax.minimax-m*` AND Nebius `MiniMaxAI/MiniMax-M*`) — both
 *     reason on every call, no working off-switch (live-verified).
 *   - Nebius Kimi K2 + Qwen `-Thinking` — enable_thinking:false is a no-op (live-verified,
 *     still emit reasoning), unlike the toggleable Qwen3.5/GLM which DO turn off.
 */
export function reasoningAlwaysOnFallback(modelId: string): boolean {
  if (!modelId) return false;
  // The alternatives that name a POINT release are anchored and terminated on
  // purpose: `claude-opus-5-5` and `-5-6` cannot be switched off and `claude-opus-5` can
  // (nor can `claude-sonnet-5-6`, unlike `claude-sonnet-5-5`),
  // and one is a prefix of the other (on Bedrock too, behind a profile prefix).
  // Same for the always-on GPT-6 Astra and Sol releases against the rest of their family.
  // Both Fable releases are always-on.
  return (
    /gpt-oss|^o[134]\b|minimax-m|kimi-k[23]|-thinking/i.test(modelId) ||
    /^gpt-6-astra$|^gpt-6\.2-astra$|^gpt-6\.3-astra$|^gpt-6\.2-sol$|^gpt-6\.1-sol$|^(?:(?:eu|us|apac|global)\.anthropic\.)?claude-(?:opus-5-[56]|sonnet-5-6)$|^claude-fable-5(?:-1)?$/i.test(modelId)
  );
}

/**
 * Temperature-REJECTION fallback (true = model rejects the `temperature` param).
 *   - OpenAI models that cannot switch reasoning off reject it: o-series (o1/o3/o4),
 *     gpt-6-astra and gpt-6.1-sol. gpt-5.6, gpt-6-sol/luna and gpt-6.1-terra accept it
 *     at effort `none` (live-verified 2026-11-23). gpt-5.4 does NOT — LIVE-VERIFIED it accepts temperature with
 *     reasoning OFF (200) and 400s only with reasoning ON, so it is temperature:true
 *     (the reasoning-ON case is handled by temperatureSupported, not by omitting the
 *     param wholesale). Mirrors reasoningAlwaysOnFallback's OpenAI split.
 *   - Anthropic removed sampling params on Opus 4.7/4.8, Sonnet 5, Haiku 5, Fable 5.
 *   - Bedrock serves the same Claude models via optional region profiles.
 */
export function temperatureRejectedFallback(provider: string, modelId: string): boolean {
  switch (provider) {
    case "openai":
      // Every alternative is anchored: `^` binds only to the first branch of a
      // top-level `|`, so without the group `my-o3-tune` would match too.
      return /^(?:o[134]\b|gpt-6-astra$|gpt-6\.2-astra$|gpt-6\.3-astra$|gpt-6\.2-sol$|gpt-6\.1-sol$)/.test(modelId);
    case "anthropic":
      return ADAPTIVE_CLAUDE_ANTHROPIC.test(modelId);
    case "bedrock":
      return ADAPTIVE_CLAUDE_BEDROCK.test(modelId);
    default:
      return false;
  }
}

/**
 * Reasoning-CONTROL fallback — how a reasoning-capable model is driven on the
 * wire, for un-catalogued ids. Consolidates the last two mechanism regexes here
 * (adaptive-Claude + Bedrock gpt-oss effort) so NO provider file branches on a
 * model-id regex. Returns `undefined` for non-reasoning ids.
 *   - adaptive: Anthropic/Bedrock Claude Opus 4.7/4.8, Sonnet 5, Haiku 5, Fable 5 (reject
 *     the legacy `enabled`+budgetTokens shape with a 400 — live-verified).
 *   - effort: OpenAI/Nebius reasoning_effort; Bedrock gpt-oss + MiniMax
 *     maxReasoningEffort (MiniMax ignores the level — always reasons — but the effort
 *     shape is the one the SDK forwards without a warning, unlike budgetTokens).
 *   - budget: Anthropic/Bedrock Claude 4.6-and-earlier.
 */
export function reasoningControlFallback(
  provider: string,
  modelId: string,
): "effort" | "budget" | "adaptive" | undefined {
  if (!reasoningCapableFallback(provider, modelId)) return undefined;
  const claudeAdaptive =
    (provider === "anthropic" || provider === "bedrock") &&
    ADAPTIVE_CLAUDE_ANY.test(modelId);
  if (claudeAdaptive) return "adaptive";
  switch (provider) {
    case "openai":
    case "nebius":
      return "effort";
    case "bedrock":
      return /openai\.gpt-oss|minimax\.minimax-m/i.test(modelId) ? "effort" : "budget";
    case "anthropic":
      return "budget";
    default:
      return undefined;
  }
}

/** Cache-eligibility fallback: Nebius none, Bedrock anthropic/nova only, else yes. */
export function cacheCapableFallback(provider: string, model: string): boolean {
  switch (provider) {
    case "nebius":
      return false;
    case "bedrock":
      return BEDROCK_CACHE_CAPABLE.test(model);
    default:
      return true;
  }
}

/**
 * Tool-message cache-marker fallback for un-catalogued ids: Amazon Nova on
 * Bedrock rejects a `cachePoint` on a message carrying tool content (400,
 * "extraneous key [cachePoint] is not permitted"); every other cache-capable
 * family accepts one anywhere.
 */
export function cacheOnToolMessagesFallback(provider: string, model: string): boolean {
  return !(provider === "bedrock" && BEDROCK_NOVA.test(model));
}

/** One-shot warning (deduped per gate+provider+model) when a regex fallback fires. */
const catalogFallbackWarned = new Set<string>();
export function warnCatalogFallback(gate: string, provider: string, modelId: string): void {
  const key = `${gate}:${provider}:${modelId}`;
  if (catalogFallbackWarned.has(key)) return;
  catalogFallbackWarned.add(key);
  log.warn(
    "ai-gateway",
    `${gate}: no catalog entry for ${provider || "?"}/${modelId || "?"} — using regex fallback`,
  );
}

/* ------------------------------------------------------------------ */
/*  Cost estimation                                                    */
/* ------------------------------------------------------------------ */

/** Cached-token breakdown for a single call, as normalized by the AI SDK. */
export interface CacheTokenUsage {
  /** Input tokens served from a prompt cache (billed at a reduced rate). */
  cachedInputTokens?: number;
  /** Input tokens written to the prompt cache (Anthropic bills these at a premium). */
  cacheCreationInputTokens?: number;
  /**
   * The part of `cacheCreationInputTokens` the provider reported as 5-minute-TTL
   * writes (Anthropic's `cache_creation.ephemeral_5m_input_tokens`). Absent when
   * the provider reports no TTL split: every write is then billed at `cacheWrite`.
   */
  cacheCreation5mInputTokens?: number;
}

/** The rates one model call is billed at. */
type CallRates = Pick<ModelCapabilities, "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite5m">;

/**
 * The rates of ONE model call with a prompt of `promptTokens`: the model's
 * `longPrompt` rates past its threshold, its base rates otherwise.
 */
function ratesForPrompt(pricing: ModelCapabilities, promptTokens: number): CallRates {
  const long = pricing.longPrompt;
  return long && promptTokens > long.above ? long : pricing;
}

/**
 * Resolve the ABSOLUTE per-1M cache read/write rates for a model. Cache rates
 * live directly on the catalog entry (`cacheRead`/`cacheWrite`, published $/1M —
 * not multipliers). When a rate is absent they fall back to the full `input`
 * rate: the correct default for providers that report cached tokens but give no
 * discount (Nebius) and for non-cacheable families. This is the single pricing
 * source — there is no separate multiplier table.
 */
function resolveCacheRates(pricing: CallRates): { read: number; write: number; write5m: number } {
  const write = pricing.cacheWrite ?? pricing.input;
  return {
    read: pricing.cacheRead ?? pricing.input,
    write,
    // A model with one write tier bills a reported 5m write like any other write.
    write5m: pricing.cacheWrite5m ?? write,
  };
}

/**
 * Estimate the USD cost of a single LLM call.
 *
 * `promptTokens` is the AI SDK's normalized TOTAL input count
 * (`inputTokens` = noCache + cacheRead + cacheWrite). When a `cache` breakdown
 * is supplied, cache reads and writes are priced with the model's ABSOLUTE cache
 * rates (`resolveCacheRates`, falling back to the input rate) and the remainder
 * at the full input rate. Omitting `cache` reproduces full-price behaviour.
 */
export function estimateCost(
  provider: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
  cache?: CacheTokenUsage,
): number {
  return estimateCostBreakdown(provider, model, promptTokens, completionTokens, cache).total;
}

/**
 * Like `estimateCost`, but returns the per-bucket split (regular input, cache
 * read+write, output) alongside the total. Persisted per-message on
 * `pipeline_traces` so the admin panel can show input/cache/output costs.
 *
 * The tokens are those of ONE model call when the model is priced by prompt
 * length (`longPrompt`), since its threshold is judged per call; a turn of
 * several calls goes through `estimateTurnCostBreakdown`.
 */
export function estimateCostBreakdown(
  provider: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
  cache?: CacheTokenUsage,
  fast = false,
): CostBreakdown {
  const pricing = getModelCapabilities(provider, model);
  if (!pricing) return { input: 0, cache: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
  // A call the provider reports as fast costs a multiple of every rate. One
  // reported fast on a model without a catalogued multiplier stays at list
  // price rather than guessing one.
  const scale = fast ? pricing.fastMultiplier ?? 1 : 1;

  const cacheRead = Math.max(0, cache?.cachedInputTokens ?? 0);
  const cacheWrite = Math.max(0, cache?.cacheCreationInputTokens ?? 0);
  // The reported 5m writes are a subset of all writes; the rest (1h, or TTL
  // not reported) are billed at `cacheWrite`, exactly as before the split.
  const cacheWrite5m = Math.min(cacheWrite, Math.max(0, cache?.cacheCreation5mInputTokens ?? 0));
  const regularInput = Math.max(0, promptTokens - cacheRead - cacheWrite);
  const callRates = ratesForPrompt(pricing, promptTokens);
  const rates = resolveCacheRates(callRates);

  const input = (regularInput * callRates.input * scale) / 1_000_000;
  const cacheReadCost = (cacheRead * rates.read * scale) / 1_000_000;
  const cacheWriteCost = (((cacheWrite - cacheWrite5m) * rates.write + cacheWrite5m * rates.write5m) * scale) / 1_000_000;
  const cacheCost = cacheReadCost + cacheWriteCost;
  const output = (completionTokens * callRates.output * scale) / 1_000_000;

  return {
    input,
    cache: cacheCost,
    cacheRead: cacheReadCost,
    cacheWrite: cacheWriteCost,
    output,
    total: input + cacheCost + output,
  };
}

/**
 * A cost in USD rounded to whole nano-dollars. Costs are sums of products of
 * token counts and per-million rates, so a double carries noise in its last
 * digits (0.000042000000000000004); a nano-dollar is far below any price a
 * provider bills, and an integer count of them divided back gives the shortest
 * decimal.
 */
export function roundUsd(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/** Every field of a cost breakdown rounded with `roundUsd`. */
export function roundCostBreakdown(cost: CostBreakdown): CostBreakdown {
  return {
    input: roundUsd(cost.input),
    cache: roundUsd(cost.cache),
    cacheRead: roundUsd(cost.cacheRead),
    cacheWrite: roundUsd(cost.cacheWrite),
    output: roundUsd(cost.output),
    total: roundUsd(cost.total),
  };
}

/** The token usage of one model call: one step of a tool loop, or a whole turn. */
export interface CallUsage extends CacheTokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** The provider reported that this call ran in fast mode. */
  fast?: boolean;
}

/**
 * The cost of a turn, which can be several model calls (the steps of a tool
 * loop). A model priced by prompt length is priced call by call from `calls`,
 * because its threshold applies to each call: three 40K-token steps are three
 * calls under a 100K threshold, while their 120K sum is over it. Every other
 * model costs the same per token at any length, so it is priced on `total`,
 * exactly as before; so is a priced-by-length turn whose calls were not
 * reported, which is then billed at the rates its total falls in. A turn with
 * a fast call is priced call by call too, because a provider can serve some
 * calls of a fast turn at standard speed.
 */
export function estimateTurnCostBreakdown(
  provider: string,
  model: string,
  total: CallUsage,
  calls: readonly CallUsage[] | undefined,
): CostBreakdown {
  const ofCall = (u: CallUsage) =>
    estimateCostBreakdown(provider, model, u.promptTokens, u.completionTokens, {
      cachedInputTokens: u.cachedInputTokens,
      cacheCreationInputTokens: u.cacheCreationInputTokens,
      cacheCreation5mInputTokens: u.cacheCreation5mInputTokens,
    }, u.fast);
  const perCall = !!getModelCapabilities(provider, model)?.longPrompt || !!calls?.some((c) => c.fast);
  if (!perCall || !calls?.length) return ofCall(total);
  const sum: CostBreakdown = { input: 0, cache: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
  for (const call of calls) {
    const c = ofCall(call);
    sum.input += c.input;
    sum.cache += c.cache;
    sum.cacheRead += c.cacheRead;
    sum.cacheWrite += c.cacheWrite;
    sum.output += c.output;
    sum.total += c.total;
  }
  return sum;
}

/**
 * Embedding prices, USD per 1M input tokens, keyed by embedder name
 * (`instances.embedding_provider`) and model id. OpenAI from its pricing page;
 * Titan from the AWS Price List API at eu-south-1 (Milan), the Region every
 * deployment calls from (2026-10-06). A registered OpenAI-compatible embedder
 * has no row, so its calls are logged with their tokens and a cost of 0.
 */
export const embeddingPricingPerMillion: Record<string, Record<string, number>> = {
  openai: { "text-embedding-3-small": 0.02 },
  bedrock: { "amazon.titan-embed-text-v2:0": 0.023 },
};

export function estimateEmbeddingCost(provider: string, model: string, tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  const perMillion = embeddingPricingPerMillion[provider]?.[model];
  return perMillion == null ? 0 : (tokens * perMillion) / 1_000_000;
}

/**
 * Speech-to-text prices, USD per minute of audio, keyed by provider and the
 * model the response reports. List prices, never promotional ones:
 * - Deepgram Nova-3 monolingual, pre-recorded pay-as-you-go (the engine posts
 *   the whole file to /v1/listen), from deepgram.com/pricing.
 * - Amazon Transcribe standard streaming, $0.0001667 per second in every
 *   Region that offers it, from the AWS Price List API (published 2026-09-11).
 *   Billed per second with no minimum.
 */
export const sttPricingPerMinute: Record<string, Record<string, number>> = {
  openai: {
    "whisper-1": 0.006,
  },
  deepgram: {
    "nova-3": 0.0043,
  },
  aws: {
    "transcribe-streaming": 0.0001667 * 60,
  },
};

export function estimateSttCost(
  provider: string,
  model: string,
  durationSec: number,
): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  const providerPricing = sttPricingPerMinute[provider];
  if (!providerPricing) return 0;
  const pricePerMinute = providerPricing[model];
  if (pricePerMinute == null) return 0;
  return (durationSec / 60) * pricePerMinute;
}

/* ------------------------------------------------------------------ */
/*  Capability gates (catalog lookup, regex fallback)                  */
/* ------------------------------------------------------------------ */

type CatalogEntry = NonNullable<ReturnType<typeof getModelCapabilities>>;

/**
 * The catalog-or-fallback read every capability accessor shares: the catalog
 * row answers when there is one; otherwise the fallback does, and the miss is
 * logged under the accessor's name.
 */
function fromCatalog<T>(
  gate: string,
  provider: string,
  modelId: string,
  pick: (entry: CatalogEntry) => T,
  fallback: () => T,
): T {
  const entry = getModelCapabilities(provider, modelId);
  if (entry) return pick(entry);
  warnCatalogFallback(gate, provider, modelId);
  return fallback();
}

/**
 * Returns true when the (provider, model) pair supports extended thinking /
 * reasoning. Reads the catalog `reasoning` field; falls back to the historical
 * per-provider regex (logged) for un-catalogued ids.
 *
 * Consumed by GET /api/instances/models (frontend toggle hint) and by
 * config-resolver (runtime gate so a stale `thinkingEnabled=true` in DB cannot
 * leak into a non-capable model's request).
 */
export function isThinkingCapable(provider: string, modelId: string): boolean {
  if (!provider || !modelId) return false;
  return fromCatalog("isThinkingCapable", provider, modelId, (e) => e.reasoning, () => reasoningCapableFallback(provider, modelId));
}

/**
 * Returns true when the model reasons on EVERY call and cannot be switched off —
 * only the effort (low|medium|high) is adjustable, there is no "off" (gpt-oss,
 * the OpenAI o-series and gpt-6-astra — all live-verified). A model that is always-on is necessarily
 * thinking-capable, so callers use this to REFINE the `isThinkingCapable`
 * verdict — not replace it.
 *
 * Takes the PROVIDER as well as the model id, and every caller has one. It used
 * to look the id up across providers on the premise that "gpt-oss is gpt-oss
 * whatever serves it" — true of the capability, false of the lookup: a model id
 * is unique within its provider and nothing makes it unique across providers
 * (open-weight models are served under the same bare name by more than one),
 * each with its own prices and effort levels, so a cross-provider lookup answers
 * from whichever row was declared first, with nothing in the log.
 *
 * Consumed by GET /api/instances/models (frontend locks the toggle ON + shows an
 * "always reasons" hint) and by ai-gateway resolveCallConfig (never send an
 * off-switch kwarg to a model that ignores it).
 */
export function isReasoningAlwaysOn(provider: string, modelId: string): boolean {
  if (!provider || !modelId) return false;
  return fromCatalog("isReasoningAlwaysOn", provider, modelId, (e) => e.reasoningAlwaysOn ?? false, () => reasoningAlwaysOnFallback(modelId));
}

/**
 * How a (provider, model)'s reasoning is CONTROLLED on the wire — `effort` |
 * `budget` | `adaptive`, or `undefined` for non-reasoning models. The ai-gateway
 * builds the per-model thinking payload from this instead of any model-id regex.
 * Catalog lookup (`reasoningControl`) with a logged fallback. Sending the wrong
 * shape is a hard 400 for adaptive Claude (Opus 4.7/4.8, Sonnet 5, Fable 5).
 */
export function reasoningControlFor(
  provider: string,
  modelId: string,
): "effort" | "budget" | "adaptive" | undefined {
  if (!provider || !modelId) return undefined;
  return fromCatalog("reasoningControlFor", provider, modelId, (e) => e.reasoningControl, () => reasoningControlFallback(provider, modelId));
}

/**
 * Reasoning-LEVELS fallback (which efforts a model accepts) for un-catalogued
 * ids. Derived from the control + the one live-verified per-model exception:
 * OpenAI gpt-5.x add `xhigh` (gpt-5.6 and gpt-6 also `max`); adaptive Claude add `xhigh`+`max`; everything else
 * (o3, gpt-oss, Nebius, budget presets) is low/medium/high. Empty for non-reasoning.
 */
export function reasoningLevelsFallback(provider: string, modelId: string): readonly ReasoningLevel[] {
  const control = reasoningControlFallback(provider, modelId);
  if (!control) return [];
  if (control === "adaptive") return ["low", "medium", "high", "xhigh", "max"];
  // gpt-6 and gpt-5.6 accept `max` as well; earlier gpt-5.x stop at `xhigh`.
  if (control === "effort" && provider === "openai" && /^(?:gpt-6|gpt-5\.6)/.test(modelId)) {
    return ["low", "medium", "high", "xhigh", "max"];
  }
  if (control === "effort" && provider === "openai" && /^gpt-5/.test(modelId)) {
    return ["low", "medium", "high", "xhigh"];
  }
  return ["low", "medium", "high"];
}

/**
 * The reasoning-effort levels a (provider, model) accepts. Catalog lookup
 * (`reasoningLevels`, LIVE-VERIFIED) with a logged fallback. Consumed by the
 * frontend (renders the level picker), the API (validation), and the gateway
 * (clamps a requested level). Empty for non-reasoning models.
 */
export function reasoningLevelsFor(provider: string, modelId: string): readonly ReasoningLevel[] {
  if (!provider || !modelId) return [];
  return fromCatalog("reasoningLevelsFor", provider, modelId, (e) => e.reasoningLevels ?? [], () => reasoningLevelsFallback(provider, modelId));
}

/**
 * Clamp a requested reasoning level to what the model actually accepts, falling
 * back to a level it does accept — `medium` where the model takes it, otherwise
 * the first of its published set. Prevents a direct API caller from sending an
 * out-of-range effort that the provider 400s on: the single enforcement point at
 * the ai-gateway boundary.
 */
export function resolveReasoningLevel(provider: string, modelId: string, requested: string): ReasoningLevel {
  const levels = reasoningLevelsFor(provider, modelId);
  if ((levels as readonly string[]).includes(requested)) return requested as ReasoningLevel;
  // The fallback has to be a level THIS model accepts. It used to be `medium`
  // unconditionally, which held only while every catalogued model accepted it.
  // Providers do publish effort sets without it (high|max only, or xhigh in place
  // of high), and there the old fallback sent the one value the endpoint 400s on
  // — from inside the clamp whose job is to prevent exactly that.
  if ((levels as readonly string[]).includes("medium")) return "medium";
  return levels[0] ?? "medium";
}

/** Reasoning levels from least to most effort. */
const REASONING_LEVEL_ORDER: readonly ReasoningLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** The least effort the model accepts, for a model that cannot stop reasoning; `low` when the catalog lists none. */
export function lowestReasoningLevel(provider: string, modelId: string): ReasoningLevel {
  const levels = reasoningLevelsFor(provider, modelId);
  return REASONING_LEVEL_ORDER.find((level) => levels.includes(level)) ?? "low";
}

/**
 * Clamp a sampling temperature into the valid [0, 2] range. `null`/`undefined`
 * pass through as `null` (meaning "use the provider default"); non-finite
 * inputs are treated as unset.
 */
export function clampTemperature(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.min(2, Math.max(0, value));
}

/**
 * Whether a (provider, model, thinking) combination accepts a custom temperature.
 * Two gates, both LIVE-VERIFIED against the provider APIs:
 *   1. The catalog `temperature` field — `false` means the param is rejected on
 *      EVERY call (OpenAI o-series + gpt-6-astra; Anthropic Opus 4.7/4.8, Sonnet 5,
 *      Fable 5). These are blocked regardless of thinking.
 *   2. Under thinking, a custom temperature is rejected ONLY by the proprietary
 *      strict-reasoning APIs — Anthropic extended thinking (forces temperature=1)
 *      and OpenAI 1P reasoning (gpt-5.4: 200 on temp-only vs 400 on temp+reasoning).
 *      Anthropic-on-Bedrock is those same models (budget/adaptive control). Every
 *      open-weight / vLLM reasoner ACCEPTS temperature alongside reasoning —
 *      gpt-oss, Bedrock MiniMax, and ALL Nebius reasoners (Qwen3.5/GLM/DeepSeek/
 *      Kimi/MiniMax/Hermes/Nemotron/Cosmos — live-verified: every one 200s on
 *      temp+reasoning_effort). (`reasoningAlwaysOn` used to proxy this but wrongly
 *      blocked the toggleable Nebius reasoners.)
 * Un-catalogued ids keep the conservative blanket block under thinking + the
 * logged regex fallback.
 */
export function temperatureSupported(provider: string, modelId: string, thinking: boolean): boolean {
  const entry = getModelCapabilities(provider, modelId);
  if (entry) {
    if (!entry.temperature) return false;
    if (thinking) {
      if (provider === "anthropic" || provider === "openai") return false;
      // Bedrock hosts both: Anthropic Claude (budget/adaptive → reject) and
      // open-weight gpt-oss/MiniMax (effort → accept).
      if (provider === "bedrock" && entry.reasoningControl !== "effort") return false;
    }
    return true;
  }
  if (thinking) return false;
  warnCatalogFallback("temperatureSupported", provider, modelId);
  return !temperatureRejectedFallback(provider, modelId);
}

/**
 * Whether a provider+model's prompt cache yields a COST DISCOUNT (and, for
 * Anthropic/Bedrock, whether we inject a marker). Reads the catalog `cache`
 * field; falls back to the regex heuristic (logged) for un-catalogued ids.
 * Consumed by both the cost display (GET /api/instances/models) and the Bedrock
 * runtime marker gate (providers/bedrock.ts) — ONE source of truth.
 */
export function cacheSupported(provider: string, model: string): boolean {
  return fromCatalog("cacheSupported", provider, model, (e) => e.cache, () => cacheCapableFallback(provider, model));
}

/**
 * Whether a provider+model runs in fast mode. Catalog only, with no fallback:
 * an uncatalogued model has no fast price to bill, so it never asks for fast.
 */
export function fastSupported(provider: string, model: string): boolean {
  return getModelCapabilities(provider, model)?.fastMultiplier !== undefined;
}

/**
 * Whether a cache marker may ride on a message carrying TOOL content. Separate
 * from {@link cacheSupported} because the two answers genuinely differ: Nova
 * caches its system prefix happily and 400s only once a tool call enters the
 * transcript, so collapsing them would cost the whole cache to fix the tool
 * turn. Absent field → true (the Anthropic behaviour every other row has).
 */
export function cacheOnToolMessagesSupported(provider: string, model: string): boolean {
  return fromCatalog("cacheOnToolMessagesSupported", provider, model, (e) => e.cacheOnToolMessages ?? true, () => cacheOnToolMessagesFallback(provider, model));
}

/**
 * The wire dialect the gateway speaks to a provider — the switch `resolveCallConfig`
 * keys its thinking payload on, so a new provider costs a catalog row and no
 * branch there. `undefined` for a provider with no catalog (which `resolveModel`
 * would already have rejected), and the caller then sends no thinking config.
 */
export function wireDialectFor(provider: string): WireDialect | undefined {
  return providerConfigs[provider]?.wireDialect;
}

/**
 * How to switch a model's thinking OFF on the wire: the model's own
 * `reasoningOff` when it disagrees with its provider, else the provider's
 * `defaultReasoningOff`. An un-catalogued model id therefore still gets its
 * provider's off-switch, which is what keeps a drifting Nebius id from silently
 * reasoning through a turn the operator switched thinking off for.
 *
 * `undefined` = nothing to send; absence of a thinking payload IS off (every
 * OpenAI/Anthropic/Bedrock model). Callers must skip `reasoningAlwaysOn` models:
 * they have no off, and sending one a kwarg it ignores is noise at best.
 */
export function reasoningOffFor(provider: string, modelId: string): ReasoningToggle | undefined {
  if (!provider) return undefined;
  const config = providerConfigs[provider];
  if (!config) return undefined;
  const model = config.models[modelId];
  if (model?.reasoningOff) return model.reasoningOff;
  // A model that has to be switched ON is already off when we send nothing, so
  // the provider default does not apply to it — handing it one would send a
  // parameter it never declared (an effort value the endpoint does not accept is
  // a 400).
  if (model?.reasoningOn) return undefined;
  return config.defaultReasoningOff;
}

/**
 * How to switch a model's thinking ON, for the models that do not reason by
 * default and need more than an effort level to start. `undefined`
 * for everything else — the effort payload alone starts them.
 */
export function reasoningOnFor(provider: string, modelId: string): ReasoningToggle | undefined {
  if (!provider) return undefined;
  return providerConfigs[provider]?.models[modelId]?.reasoningOn;
}
