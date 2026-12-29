// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TierMapping } from "./types.js";
import { modelIdSchema } from "./model-id.js";

/** Reasoning-effort levels a model exposes (superset across providers). */
export type ReasoningLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * How the gateway expresses thinking ON THE WIRE for a provider's models. The
 * `resolveCallConfig` switch keys on this, NOT on the provider name, so a new
 * provider is a catalog row and zero lines in `ai-gateway/index.ts`:
 *   - `openai` / `anthropic` / `bedrock` → the three 1P `build*Options` helpers.
 *   - `openai-compatible` → the shared `/v1/chat/completions` dialect
 *     (`reasoning_effort` + `chat_template_kwargs`), driven per MODEL by
 *     `reasoningOff`/`reasoningOn` because vLLM chat templates disagree with each
 *     other inside one provider.
 */
export type WireDialect = "openai" | "anthropic" | "bedrock" | "openai-compatible";

/**
 * The wire toggle that switches a model's thinking off, for a model that reasons
 * BY DEFAULT. Sending no thinking config is "off" only for a model whose default
 * is off — which used to be every 1P model and is no longer true of the newest
 * ones, so this field is not the open-weight curiosity it started as:
 *   - `effort-none` → `reasoning_effort: "none"` is honoured (OpenAI gpt-6 sol
 *     and luna, whose default effort is `medium`, and open-weight endpoints that
 *     accept the same value).
 *   - `thinking-disabled` → Anthropic `thinking: { type: "disabled" }` (Claude
 *     Opus 5 and Sonnet 5, which run adaptive thinking when the parameter is
 *     omitted). On Bedrock the same object rides in `additionalModelRequestFields`,
 *     because the SDK's `reasoningConfig: {type:"disabled"}` sends nothing for
 *     Claude.
 *   - `thinking-between-tools` → Anthropic `thinking: { type: "between_tools" }`
 *     (Claude Sonnet 5.5, which answers `disabled` with a 400). It drops the
 *     up-front thinking and keeps only the short notes between tool calls, so it
 *     is the lowest setting that model has rather than a true off.
 *   - `template-kwarg` → a vLLM chat-template kwarg, forwarded verbatim into the
 *     request body by `@ai-sdk/openai-compatible` (`enable_thinking: false` on
 *     Nebius Qwen3.5 and GLM; the kwarg's NAME differs per model family, which is
 *     why it is data).
 * An ABSENT `reasoningOff` means the effort payload alone decides, which is still
 * true of most models. `reasoningAlwaysOn` models have no off at all and carry
 * neither field.
 */
export type ReasoningToggle =
  | { via: "effort-none" }
  | { via: "thinking-disabled" }
  | { via: "thinking-between-tools" }
  | { via: "template-kwarg"; kwarg: string; value: unknown };

/**
 * Single source of truth for per-`(provider, model)` metadata. Every capability
 * gate (reasoning / vision / temperature / cache) and the cost estimator read
 * from this catalog; the brittle per-provider regexes in `config.ts` survive
 * only as a LOGGED fallback for un-catalogued model ids (Bedrock/Nebius drift).
 *
 * Capability values were seeded from the current heuristics (see the
 * `model-catalog.test.ts` cross-check) — the migration is behaviour-preserving.
 * Correcting a value that live-verification shows the heuristic got wrong, and
 * adding new models, is the follow-up (see issue #189 split note).
 *
 * Adding a model = ONE entry here with every field filled in.
 */
export interface ModelCapabilities {
  // — pricing (USD per 1M tokens) —
  /** Regular (uncached) input rate. */
  input: number;
  /** Output rate. */
  output: number;
  /**
   * ABSOLUTE cache-read rate (NOT a multiplier of `input`). Omit when the model
   * has no cache discount — the estimator then bills cached reads at `input`
   * (correct for providers that report cached tokens but give no discount, e.g.
   * Nebius, and for non-cacheable families).
   */
  cacheRead?: number;
  /**
   * ABSOLUTE cache-write rate. Omit → bills writes at `input` (see `cacheRead`).
   * It is the rate of a write whose TTL the provider does not report, which on
   * Anthropic first-party is the 1h rate (the cross-turn TTL Polyant defaults to).
   */
  cacheWrite?: number;
  /**
   * ABSOLUTE rate for the cache writes the provider REPORTS as 5-minute TTL, set
   * only where it differs from `cacheWrite`: Anthropic first-party, where a 5m
   * write is 1.25× input and a 1h write 2× (its usage splits the two under
   * `cache_creation`). Writes without a reported TTL stay at `cacheWrite`.
   */
  cacheWrite5m?: number;
  /**
   * The rates of a REQUEST whose prompt is longer than `above` tokens, for a
   * model priced by prompt length (Claude Haiku 5.5: 5× every rate past 100K).
   * They replace the rates above for the WHOLE request — input, output and
   * cache alike, not only the tokens past the threshold. The prompt is the
   * provider's total input (uncached + cache read + cache write), and it is
   * measured per model call: one step of a tool loop, never the turn. Absent →
   * one price at every length, which is every other model.
   */
  longPrompt?: {
    above: number;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite5m?: number;
  };
  /**
   * The model also runs in the provider's fast mode, and this is what a fast call
   * costs as a multiple of every rate above, cache and long-prompt rates included
   * (both providers price it that way). Absent = no fast mode. A call is billed
   * at it only when the provider reports that it ran fast: OpenAI can serve a
   * fast request at standard speed and says so in `service_tier`.
   */
  fastMultiplier?: number;
  // — capabilities —
  /** Extended thinking / reasoning capable (drives `isThinkingCapable`). */
  reasoning: boolean;
  /**
   * Reasons on EVERY call with no off-switch — only the effort is tunable
   * (gpt-oss). Implies `reasoning: true`. Drives `isReasoningAlwaysOn`.
   */
  reasoningAlwaysOn?: boolean;
  /**
   * How reasoning is CONTROLLED on the wire, for reasoning-capable models. The
   * ai-gateway builds the thinking payload from this — NO model-id regex:
   *   - `"effort"`   → an effort level (OpenAI/Nebius reasoning_effort, Bedrock
   *                    gpt-oss maxReasoningEffort).
   *   - `"budget"`   → a token budget (Anthropic/Bedrock Claude 4.6-and-earlier
   *                    `thinking.type:"enabled"` + budgetTokens; MiniMax on Bedrock).
   *   - `"adaptive"` → Anthropic/Bedrock Claude Opus 4.7/4.8, Sonnet 5, Fable 5:
   *                    `thinking.type:"adaptive"` + effort. LIVE-VERIFIED that these
   *                    REJECT the legacy `enabled`+budgetTokens shape (400).
   * Present ⟺ `reasoning: true`. Drives `reasoningControlFor`.
   */
  reasoningControl?: "effort" | "budget" | "adaptive";
  /**
   * The reasoning-effort levels this model actually accepts, LIVE-VERIFIED against
   * the provider API (the API declares them, e.g. OpenAI's "Supported values are…").
   * Present ⟺ `reasoning: true`. Drives `reasoningLevelsFor` — the API validates and
   * the FE renders the picker from this set, so no model 400s on an out-of-range
   * effort. Budget-control models expose the three preset labels (low/medium/high →
   * token presets). Verified sets differ per model: gpt-5.x add `xhigh`; adaptive
   * Claude add `xhigh`+`max`; o3/gpt-oss/Nebius are low/medium/high only.
   */
  reasoningLevels?: readonly ReasoningLevel[];
  /** Accepts image/file input parts (drives `modelSupportsVision`). */
  vision: boolean;
  /**
   * Accepts the `temperature` sampling param when thinking is OFF. `false` =
   * the param must be omitted entirely (some OpenAI reasoning models, 2026-12-14; Anthropic
   * Opus 4.7/4.8, Sonnet 5, Fable 5). Drives `temperatureSupported`.
   */
  temperature: boolean;
  /**
   * Prompt cache yields a cost discount and (Anthropic/Bedrock) a marker is safe
   * to inject. `false` for families where a cache marker is rejected (Bedrock
   * non-anthropic/nova) or where caching gives no discount (Nebius). Drives
   * `cacheSupported` and the Bedrock runtime marker gate.
   */
  cache: boolean;
  /**
   * The model takes explicit cache breakpoints on top of the automatic one
   * (OpenAI from GPT-5.6). LIVE-VERIFIED that gpt-5.4-mini answers the field
   * with a 400, so an absent value, like an un-catalogued id, sends none. Read by
   * `applyOpenAIPromptCaching`.
   */
  cacheBreakpoints?: boolean;
  /**
   * Whether a cache marker may ride on a message that carries TOOL content (a
   * tool call or a tool result). Defaults to true — Anthropic accepts one
   * anywhere. LIVE-VERIFIED false for Amazon Nova on Bedrock: `cachePoint` is
   * accepted in `system` and in a text-only message, but a message holding a
   * `toolUse`/`toolResult` block 400s with "extraneous key [cachePoint] is not
   * permitted", which kills the whole turn the moment the agent uses a tool.
   * Drives `cacheOnToolMessagesSupported` and the Bedrock marker gate.
   */
  cacheOnToolMessages?: boolean;
  /**
   * How thinking is switched OFF for this model, overriding the provider's
   * `defaultReasoningOff`. Set it only where a model disagrees with its own
   * provider — one serving stack can host model families whose chat templates
   * switch off in different ways. Ignored for `reasoningAlwaysOn` models, which
   * have no off.
   */
  reasoningOff?: ReasoningToggle;
  /**
   * How thinking is switched ON, for a model that does NOT reason by default and
   * needs more than an effort level to start (a chat-template kwarg such as
   * `thinking = true`). Absent = the effort payload is enough.
   *
   * Declaring this also OPTS OUT of the provider's `defaultReasoningOff`: a model
   * that must be switched on is already off when nothing is sent, and handing it
   * the provider's off-switch would send a parameter it never declared.
   */
  reasoningOn?: ReasoningToggle;
}

export interface ProviderConfig {
  tiers: TierMapping;
  /**
   * Which wire dialect the gateway speaks to this provider. Drives the thinking
   * payload in `resolveCallConfig` — see {@link WireDialect}.
   */
  wireDialect: WireDialect;
  /**
   * The off-switch this provider's models use unless a row overrides it with its
   * own `reasoningOff`. A provider default rather than a per-row copy because it
   * is a property of the serving stack (a vLLM chat template, an API that honours
   * `reasoning_effort: "none"`), and because it is the only thing that can cover a
   * model id which drifts in before its catalog row exists. Absent = sending no
   * thinking config is off, which is the OpenAI/Anthropic/Bedrock behaviour.
   */
  defaultReasoningOff?: ReasoningToggle;
  /** Per-model capability + pricing catalog. Keyed by exact provider model id. */
  models: {
    [model: string]: ModelCapabilities;
  };
}

/**
 * The provider a request runs on when the agent names none: `provider` is
 * nullable on `instances`, and the gateway resolves an absent one to this.
 * Exported because anyone VALIDATING a model without a provider has to reach
 * the same answer the gateway will — a second literal elsewhere is how a model
 * gets checked against a catalog the agent does not run on.
 */
export const DEFAULT_PROVIDER = "openai";

export const providerConfigs: Record<string, ProviderConfig> = {
  openai: {
    wireDialect: "openai",
    // The gpt-4o and gpt-4.1 families the tiers used to point at are in OpenAI's
    // DEPRECATED list. They are catalogued still — an agent pinned to one keeps
    // its costs priced — but nothing defaults onto them: the tiers are where an
    // agent lands when nobody chose a model, including the service jobs (titles,
    // memory extraction, summaries) of every agent on this provider.
    // `standard` is gpt-6.1-terra since 2026-10-29: half the price of gpt-6-sol,
    // and live-verified to run a tool turn and to switch reasoning off with `none`.
    // `heavy` is gpt-6.3-astra since 2026-12-14.
    tiers: {
      fast: "gpt-6-luna",
      standard: "gpt-6.1-terra",
      heavy: "gpt-6.3-astra",
    },
    models: {
      // Cache-read rates are LIVE-VERIFIED per model against the published pricing
      // page — NOT a blanket multiplier. gpt-4o family = 0.5× input, gpt-4.1 gen =
      // 0.25×, gpt-5.4/5.6/6 = 0.1×. Cache WRITES are free before GPT-5.6
      // (cacheWrite 0); from GPT-5.6 on they cost 1.25× the uncached input rate —
      // "For GPT-5.6 and later, cache writes cost 1.25× the standard, uncached
      // input-token rate" (https://developers.openai.com/api/docs/pricing and the
      // prompt-caching guide, read 2026-09-29). OpenAI reports them in
      // `usage.input_tokens_details.cache_write_tokens`.
      // GPT-5.4, 5.6 and 6 are priced by prompt length (`longPrompt`): a call with
      // more than 272K input tokens pays the long-context rates for the whole
      // request, about 2× input and cache, 1.5× output (pricing page, 2026-10-08).
      // gpt-5.4-mini and -nano cap input at 272K, so they never reach it.
      // Fast mode (`service_tier: "fast"`, called priority processing until
      // 2026-07-30) is 2× every rate on GPT-5.6, 6 and 6.1 (pricing page,
      // 2026-10-29); the 6× Ultrafast tier is not offered.
      // GPT-4o family (cached 0.5× input)
      "gpt-4o-mini": { input: 0.15, output: 0.60, cacheRead: 0.075, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true },
      "gpt-4o": { input: 2.50, output: 10.00, cacheRead: 1.25, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true },
      // GPT-4.1 family (cached 0.25× input)
      "gpt-4.1": { input: 2.00, output: 8.00, cacheRead: 0.50, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true },
      "gpt-4.1-mini": { input: 0.40, output: 1.60, cacheRead: 0.10, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true },
      // GPT-5.4 family — reasoning with a REAL off-switch (NOT reasoningAlwaysOn).
      // temperature: true — LIVE-VERIFIED on /v1/responses: temperature accepted
      // (HTTP 200) with reasoning OFF, rejected (400) when reasoning is ON. So it
      // is temperature-capable, gated to reasoning-OFF by temperatureSupported
      // (which, under thinking, blocks a custom temperature for EVERY OpenAI +
      // Anthropic model regardless of reasoningAlwaysOn — so gpt-5.4 keeps
      // temperature only with reasoning OFF).
      // Cached 0.1× input (official).
      "gpt-5.4": { input: 2.50, output: 15.00, cacheRead: 0.25, cacheWrite: 0, longPrompt: { above: 272_000, input: 5.00, output: 22.50, cacheRead: 0.50, cacheWrite: 0 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh"], vision: true, temperature: true, cache: true },
      "gpt-5.4-mini": { input: 0.75, output: 4.50, cacheRead: 0.075, cacheWrite: 0, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh"], vision: true, temperature: true, cache: true },
      "gpt-5.4-nano": { input: 0.20, output: 1.25, cacheRead: 0.02, cacheWrite: 0, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh"], vision: true, temperature: true, cache: true },
      // GPT-5.6 family (Sol/Terra/Luna). Cache write is the published 1.25× input
      // column (see the family note above; pricing page read 2026-09-29).
      // Thinking OFF: omitting the effort still reasons (sol 105 / terra 51 / luna
      // 88 tokens), but an explicit `none` goes to 0, so they carry `reasoningOff`
      // like GPT-6. At `none` they take a custom temperature, and `max` is accepted
      // too (all re-verified live 2026-11-23).
      // Sol is catalogued at its FULL price, $5/$30, not the promotional $4/$20
      // OpenAI publishes "at least through November 21, 2026" (pricing page, read
      // 2026-10-08): the catalog carries no promotional or transitional rates, so
      // a spend cap never trips late because a promotion ended. Cache and the
      // long-context rates follow from it by the family's multipliers.
      "gpt-5.6-sol": { input: 5.00, output: 30.00, cacheRead: 0.50, cacheWrite: 6.25, longPrompt: { above: 272_000, input: 10.00, output: 45.00, cacheRead: 1.00, cacheWrite: 12.50 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      "gpt-5.6-terra": { input: 2.00, output: 12.00, cacheRead: 0.20, cacheWrite: 2.50, longPrompt: { above: 272_000, input: 4.00, output: 18.00, cacheRead: 0.40, cacheWrite: 5.00 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      "gpt-5.6-luna": { input: 0.20, output: 1.20, cacheRead: 0.02, cacheWrite: 0.25, longPrompt: { above: 272_000, input: 0.40, output: 1.80, cacheRead: 0.04, cacheWrite: 0.50 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      // GPT-6 family (Astra/Sol/Luna), the generation OpenAI now points at. Prices
      // and capabilities read from the published pricing and model pages
      // (2026-09-23); cache write is the published 1.25× input column, like
      // GPT-5.6 (pricing page re-read 2026-09-29).
      //
      // Two things here are NOT the shape earlier OpenAI rows have, and both bite
      // silently. Their default `reasoning_effort` is `medium`, so a turn with
      // thinking OFF reasons unless we send `none` — hence `reasoningOff`, which
      // until now only open-weight providers needed. And on /v1/chat/completions
      // they call tools ONLY at effort `none`; full tool use needs /v1/responses,
      // which `providers/openai.ts` already routes every thinking-capable model
      // through, so the agent path is on the right endpoint by construction.
      //
      // Astra is the exception inside its own family: its published effort set has
      // no `none`, so it cannot be switched off and is `reasoningAlwaysOn`.
      "gpt-6-astra": { input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 12.50, longPrompt: { above: 272_000, input: 20.00, output: 75.00, cacheRead: 2.00, cacheWrite: 25.00 }, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true, cacheBreakpoints: true },
      "gpt-6.2-astra": { input: 8.00, output: 40.00, cacheRead: 0.40, cacheWrite: 10.00, longPrompt: { above: 272_000, input: 16.00, output: 60.00, cacheRead: 0.80, cacheWrite: 20.00 }, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true, cacheBreakpoints: true },
      "gpt-6.3-astra": { input: 8.00, output: 40.00, cacheRead: 0.40, cacheWrite: 10.00, longPrompt: { above: 272_000, input: 16.00, output: 60.00, cacheRead: 0.80, cacheWrite: 20.00 }, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true, cacheBreakpoints: true },
      "gpt-6-sol": { input: 2.00, output: 10.00, cacheRead: 0.20, cacheWrite: 2.50, longPrompt: { above: 272_000, input: 4.00, output: 15.00, cacheRead: 0.40, cacheWrite: 5.00 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      "gpt-6-luna": { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { above: 272_000, input: 0.20, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      // GPT-6.1 (Sol/Terra), released 2026-10-26. Prices and effort sets read from
      // the pricing and model pages on 2026-10-29; neither lists a promotional
      // rate. Cache write is the default-retention column (1.25× input), as for
      // GPT-6. Terra lists `none` and switches off like gpt-6-sol; Sol 6.1 does
      // not, so it is `reasoningAlwaysOn` like Astra.
      "gpt-6.1-sol": { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50, longPrompt: { above: 272_000, input: 4.00, output: 15.00, cacheRead: 0.20, cacheWrite: 5.00 }, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true, cacheBreakpoints: true },
      "gpt-6.2-sol": { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50, longPrompt: { above: 272_000, input: 4.00, output: 15.00, cacheRead: 0.20, cacheWrite: 5.00 }, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true, cacheBreakpoints: true },
      "gpt-6.1-terra": { input: 1.00, output: 5.00, cacheRead: 0.05, cacheWrite: 1.25, longPrompt: { above: 272_000, input: 2.00, output: 7.50, cacheRead: 0.10, cacheWrite: 2.50 }, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "effort-none" }, fastMultiplier: 2, vision: true, temperature: true, cache: true, cacheBreakpoints: true },
      // Reasoning — o-series is a pure reasoning model: LIVE-VERIFIED it reasons
      // even with reasoning OFF (576 tokens), so reasoningAlwaysOn.
      "o3": { input: 2.00, output: 8.00, cacheRead: 0.50, cacheWrite: 0, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: false, cache: true },
    },
  },
  anthropic: {
    wireDialect: "anthropic",
    // `standard` is claude-sonnet-5 since 2026-11-03: two thirds of Sonnet 4.6's
    // input, output and cache prices, and already the model of production agents
    // running tool turns with thinking switched off through `disabled`. Sonnet
    // 5.5 costs the same with a cheaper cache read, but it has not been verified
    // on tool turns here and cannot switch thinking off (`between_tools` keeps it
    // reasoning between tool calls).
    tiers: {
      fast: "claude-haiku-5-5",
      standard: "claude-sonnet-5",
      heavy: "claude-opus-4-8",
    },
    models: {
      // Anthropic 1P: cache read 0.1× input; cache WRITE 2× input at the 1h
      // cross-turn TTL we default to (`cacheWrite`), 1.25× at 5m (`cacheWrite5m`:
      // the within-turn step marker, and every write of a `ttl: "5m"` instance).
      // Anthropic reports the split per call (`usage.cache_creation`), so each
      // write is billed at its own TTL; a write with no reported split is billed
      // at `cacheWrite`. Both columns from the published table, read 2026-09-29
      // (https://platform.claude.com/docs/en/about-claude/pricing).
      // Opus 4.7/4.8 + Sonnet 5 removed the sampling params → temperature:false.
      // Haiku 5.5 (fast; released 2026-10-07) is the one Claude priced by prompt
      // length: $0.10/$0.50 up to a 100K-token prompt, 5× every rate past it
      // (`longPrompt`), and its cache read is the standard 0.1×. It runs adaptive
      // when `thinking` is omitted and, unlike Sonnet 5.5, accepts `disabled` (at
      // effort high or below, which an off turn satisfies by sending none) — so
      // the service jobs on the fast tier, which never ask for thinking, get it
      // switched off rather than paying for reasoning nobody requested.
      "claude-haiku-5-5": { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.20, cacheWrite5m: 0.125, longPrompt: { above: 100_000, input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 1.00, cacheWrite5m: 0.625 }, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      // Haiku 4.5
      "claude-haiku-4-5-20251001": { input: 1.00, output: 5.00, cacheRead: 0.10, cacheWrite: 2.00, cacheWrite5m: 1.25, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      // Sonnet family (sonnet-5 and sonnet-5-5 use the adaptive thinking API).
      // Both run adaptive when `thinking` is omitted, so a turn with thinking off
      // keeps reasoning unless the row declares its off-switch. They differ in
      // which one: Sonnet 5 takes `disabled`; Sonnet 5.5 (released 2026-09-28,
      // same input/output prices, but cache read at 0.05× input like Opus 5.5 —
      // $0.10, no end date on the model page, read 2026-10-08) answers `disabled`
      // with a 400 and takes `between_tools`,
      // accepted only at effort high or below — which an off turn satisfies,
      // because it sends no effort at all.
      // Sonnet 5.6 has the prices of Sonnet 5.5 but always thinks: `disabled` and
      // `between_tools` are both refused. LIVE-VERIFIED with the model probe
      // (2026-12-22). It has no fast mode. No Bedrock row: the AWS table lists no
      // `eu.` profile, and the `global.` one was not tried.
      "claude-sonnet-5-6": { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 4.00, cacheWrite5m: 2.50, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "claude-sonnet-5-5": { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 4.00, cacheWrite5m: 2.50, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-between-tools" }, vision: true, temperature: false, cache: true },
      "claude-sonnet-5": { input: 2.00, output: 10.00, cacheRead: 0.20, cacheWrite: 4.00, cacheWrite5m: 2.50, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "claude-sonnet-4-6": { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 6.00, cacheWrite5m: 3.75, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "claude-sonnet-4-5-20250929": { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 6.00, cacheWrite5m: 3.75, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      // Opus family (4.7/4.8 use the adaptive thinking API; 4.6 uses legacy budget)
      "claude-opus-4-8": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 10.00, cacheWrite5m: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "claude-opus-4-7": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 10.00, cacheWrite5m: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "claude-opus-4-6": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 10.00, cacheWrite5m: 6.25, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      // Fable 5 — Claude-5 generation ($10/$50; cache read 0.1×, 1h write 2×).
      // LIVE-VERIFIED on Anthropic 1P: adaptive thinking (low..max, rejects the
      // legacy budget shape), vision, temperature rejected. Always-on, which this
      // row used to deny: with `thinking` omitted it still returns a thinking block,
      // and `disabled` is refused (re-verified 2026-09-29), so the panel's off
      // toggle did nothing but hide that it was reasoning. (Only on the anthropic
      // provider — Bedrock has no invocable fable-5 profile.)
      // Opus 5 and Opus 5.5, and Fable 5.1 beside Fable 5. Prices from the published
      // table (2026-09-23), where cache write is 2× input at the 1h TTL this
      // deployment uses and cache read is 0.1× — except on the two rows below that
      // break that multiplier, which is precisely what an ABSOLUTE `cacheRead`
      // expresses and a multiplier table could not: Fable 5.1 reads at 0.025×
      // ($0.25) and Opus 5.5 at 0.05× ($0.20).
      //
      // Opus 5 needs `reasoningOff`: omitting `thinking` runs ADAPTIVE on it,
      // the opposite of every earlier Claude, so a turn with thinking off keeps
      // reasoning unless the disable is sent. Opus 5.5 and Fable 5.1 cannot be
      // switched off at all (`disabled` is a 400), so they are reasoningAlwaysOn
      // and the panel locks their toggle.
      //
      // Fast mode is generally available on Opus 5.5 alone, at $8/$40 (2×), with
      // no beta header (fast-mode page, 2026-10-29). Opus 5 and 4.8 have it only
      // as a waitlisted research preview, and Bedrock does not offer it.
      //
      // Opus 5.6 has the prices and thinking of Opus 5.5, LIVE-VERIFIED with the
      // model probe (2026-12-22), but no fast mode on the Claude API: `speed:
      // "fast"` is refused there (fast-mode page, same date). It needs 30-day data
      // retention on the Anthropic organization (400 otherwise). No Bedrock row:
      // it has no `eu.` profile, and the `global.` one is refused until the AWS
      // account turns data retention on.
      "claude-opus-5": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 10.00, cacheWrite5m: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "claude-opus-5-5": { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 8.00, cacheWrite5m: 5.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], fastMultiplier: 2, vision: true, temperature: false, cache: true },
      "claude-opus-5-6": { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 8.00, cacheWrite5m: 5.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "claude-fable-5-1": { input: 10.00, output: 50.00, cacheRead: 0.25, cacheWrite: 20.00, cacheWrite5m: 12.50, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "claude-fable-5": { input: 10.00, output: 50.00, cacheRead: 1.00, cacheWrite: 20.00, cacheWrite5m: 12.50, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
    },
  },
  bedrock: {
    wireDialect: "bedrock",
    // Anthropic models on Bedrock require cross-region inference profiles
    // (raw model IDs fail with "Invocation ... with on-demand throughput isn't supported").
    // This catalog is EU-only: every entry is an eu.* / global. profile invocable
    // from EU endpoints (verified against list-inference-profiles in eu-south-1).
    // Tier defaults deliberately avoid Anthropic: on Bedrock the Claude families
    // sit behind a per-account use-case form, so an account that has not been
    // granted them fails EVERY tier at once — including the service jobs (title,
    // memory, summaries) an operator cannot redirect, since `instances.model`
    // overrides only the supervisor turn.
    //
    // `standard` is Nova Pro: the only non-Anthropic family here with BOTH prompt
    // caching and vision (`cacheCapableFallback` limits Bedrock caching to
    // anthropic|nova), which is what a multi-turn supervisor needs. The cost is
    // real and silent — Nova is `reasoning: false`, so an agent with thinking
    // enabled and no explicit `instances.model` loses reasoning on the supervisor
    // turn and on every `spawnTask`, with no error anywhere (ai-gateway/index.ts
    // gates thinking on the capability). No non-Anthropic Bedrock family offers
    // caching, vision AND reasoning together, so this is a choice between them.
    //
    // `heavy` is gpt-oss-120b for its reasoning. Nothing in the core engine asks
    // for `heavy`; it serves code that requests the tier itself, typically a short
    // one-shot prompt where the missing cache costs nothing.
    // CAVEAT, and it is the sharp one: this is a raw on-demand id, not an eu.*/
    // global. inference profile, so its availability is PER-REGION and verified
    // only in eu-south-1. In a region that does not serve it, fast and standard
    // keep working through the Nova profiles while heavy raises a
    // ValidationException. Deploying elsewhere means re-pointing `heavy` at a
    // model that region actually serves.
    tiers: {
      fast: "eu.amazon.nova-lite-v1:0",
      standard: "eu.amazon.nova-pro-v1:0",
      heavy: "openai.gpt-oss-120b-1:0",
    },
    models: {
      // Amazon Nova — EU inference profiles (the `fast` tier targets
      // eu.amazon.nova-lite-v1:0). Raw model IDs are omitted: they are not
      // invocable on-demand from EU regions, only via these eu.* profiles.
      // Nova is not reasoning-capable; nova-micro is text-only (no vision).
      // An inference profile is billed at the price of the Region that CALLS it,
      // not the US list price: these are eu-south-1 (Milan), the Region every
      // deployment calls from, read from the AWS Price List API (offer
      // AmazonBedrock, 2026-10-06). Frankfurt is ~20% cheaper. Nova reads its
      // cache at 0.25× input and writes it for nothing — the price list carries
      // a $0 cache-write SKU — so `cacheWrite` is 0, not a 1.25× premium.
      "eu.amazon.nova-micro-v1:0": { input: 0.056, output: 0.224, cacheRead: 0.014, cacheWrite: 0, reasoning: false, vision: false, temperature: true, cache: true, cacheOnToolMessages: false },
      "eu.amazon.nova-lite-v1:0": { input: 0.096, output: 0.384, cacheRead: 0.024, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true, cacheOnToolMessages: false },
      "eu.amazon.nova-2-lite-v1:0": { input: 0.528, output: 4.411, cacheRead: 0.132, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true, cacheOnToolMessages: false },
      "eu.amazon.nova-pro-v1:0": { input: 1.28, output: 5.21, cacheRead: 0.32, cacheWrite: 0, reasoning: false, vision: true, temperature: true, cache: true, cacheOnToolMessages: false },
      // Anthropic via Bedrock — EU inference profiles. Polyant caches at Bedrock's
      // default 5m TTL (its `cachePoint` names no ttl) → cache read 0.1× input,
      // cache WRITE 1.25× input (absolute rates below). Bedrock also sells a 1h
      // TTL, at 2× input; it is not used, so it is not priced here.
      // Token rates track Anthropic first-party, and for Claude 4.5 and later a
      // REGIONAL or multi-region endpoint — which an `eu.` inference profile is —
      // carries a 10% premium over the global one (Anthropic's pricing page,
      // "Regional and multi-region endpoint pricing", read 2026-09-23). This used
      // to say no surcharge was modeled; the eu rows for 4.5+ are +10% now, and
      // Sonnet 4 (pre-4.5) keeps its old price, as the premium does not reach it.
      // Opus 4.5+ is $5/$25 (not the old $15/$75). Sonnet 5+ / Opus 4.7+ reject
      // temperature (mirrors 1P).
      //
      // The Claude 5 rows mirror their 1P twins on thinking too, LIVE-VERIFIED on
      // these profiles from eu-south-1 (2026-09-29): Sonnet 5, Sonnet 5.5 and
      // Opus 5 reason when `thinking` is omitted and stop with `disabled` (Sonnet
      // 5.5: `between_tools`, which it names in the 400 it returns for
      // `disabled`); Opus 5.5 refuses `disabled` and has no off. Cache read on
      // Opus 5.5 is 0.05× input, as on 1P.
      // Haiku 4.5 on Bedrock DOES reason (live-verified: 1306 reasoning chars via
      // budgetTokens) — the old regex wrongly excluded it.
      // Haiku 5.5 keeps its 1P prompt-length pricing here (`longPrompt`, past
      // 100K) and its `disabled` off-switch; both profiles are listed in
      // eu-south-1, and LIVE-VERIFIED there (2026-10-08): with `thinking` omitted
      // it returns a signed thinking block, with `disabled` none; cache writes
      // and reads are reported. Prices match the AWS price list (Long Context SKUs
      // included). Sonnet 5.5 reads its cache at $0.10 here too, as on 1P.
      "eu.anthropic.claude-haiku-5-5": { input: 0.11, output: 0.55, cacheRead: 0.011, cacheWrite: 0.1375, longPrompt: { above: 100_000, input: 0.55, output: 2.75, cacheRead: 0.055, cacheWrite: 0.6875 }, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0": { input: 1.10, output: 5.50, cacheRead: 0.11, cacheWrite: 1.375, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-sonnet-4-20250514-v1:0": { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-sonnet-4-5-20250929-v1:0": { input: 3.30, output: 16.50, cacheRead: 0.33, cacheWrite: 4.125, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-sonnet-4-6": { input: 3.30, output: 16.50, cacheRead: 0.33, cacheWrite: 4.125, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-sonnet-5": { input: 2.20, output: 11.00, cacheRead: 0.22, cacheWrite: 2.75, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "eu.anthropic.claude-opus-4-5-20251101-v1:0": { input: 5.50, output: 27.50, cacheRead: 0.55, cacheWrite: 6.875, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-opus-4-6-v1": { input: 5.50, output: 27.50, cacheRead: 0.55, cacheWrite: 6.875, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "eu.anthropic.claude-opus-4-7": { input: 5.50, output: 27.50, cacheRead: 0.55, cacheWrite: 6.875, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "eu.anthropic.claude-opus-4-8": { input: 5.50, output: 27.50, cacheRead: 0.55, cacheWrite: 6.875, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "eu.anthropic.claude-opus-5": { input: 5.50, output: 27.50, cacheRead: 0.55, cacheWrite: 6.875, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "eu.anthropic.claude-opus-5-5": { input: 4.40, output: 22.00, cacheRead: 0.22, cacheWrite: 5.50, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      // (Bedrock EU has NO claude-fable-5 — "Model not found" live — so no entry.
      // Nor an eu. profile for Sonnet 5.5 or Fable 5.1 as of 2026-09-29: both are
      // global-only in eu-south-1's list-inference-profiles.)
      // Anthropic via Bedrock — Global inference profiles (use-case form may be required)
      "global.anthropic.claude-haiku-5-5": { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125, longPrompt: { above: 100_000, input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625 }, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "global.anthropic.claude-haiku-4-5-20251001-v1:0": { input: 1.00, output: 5.00, cacheRead: 0.10, cacheWrite: 1.25, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "global.anthropic.claude-sonnet-4-5-20250929-v1:0": { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "global.anthropic.claude-sonnet-4-6": { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "global.anthropic.claude-sonnet-5": { input: 2.00, output: 10.00, cacheRead: 0.20, cacheWrite: 2.50, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "global.anthropic.claude-sonnet-5-5": { input: 2.00, output: 10.00, cacheRead: 0.10, cacheWrite: 2.50, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-between-tools" }, vision: true, temperature: false, cache: true },
      "global.anthropic.claude-opus-4-5-20251101-v1:0": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "global.anthropic.claude-opus-4-6-v1": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, reasoning: true, reasoningControl: "budget", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: true },
      "global.anthropic.claude-opus-4-7": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "global.anthropic.claude-opus-4-8": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      "global.anthropic.claude-opus-5": { input: 5.00, output: 25.00, cacheRead: 0.50, cacheWrite: 6.25, reasoning: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], reasoningOff: { via: "thinking-disabled" }, vision: true, temperature: false, cache: true },
      "global.anthropic.claude-opus-5-5": { input: 4.00, output: 20.00, cacheRead: 0.20, cacheWrite: 5.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "adaptive", reasoningLevels: ["low", "medium", "high", "xhigh", "max"], vision: true, temperature: false, cache: true },
      // (Bedrock global claude-fable-5 and claude-fable-5-1 are unusable — "data retention mode 'default' not available" live, re-checked for 5.1 on 2026-09-29 — so no entry.)
      // Non-Anthropic models — direct on-demand IDs (NOT eu.* profiles). In
      // eu-south-1 these are In-Region / ON_DEMAND, so the raw model ID is used.
      // Prices are the Europe (Milan) Standard tier from the AWS pricing page.
      // No Converse prompt caching (cache:false) — a cachePoint 400s these families.
      // Qwen3 — dense + MoE. Text-only, non-reasoning on Bedrock.
      "qwen.qwen3-32b-v1:0": { input: 0.20, output: 0.79, reasoning: false, vision: false, temperature: true, cache: false },
      "qwen.qwen3-coder-30b-a3b-v1:0": { input: 0.20, output: 0.79, reasoning: false, vision: false, temperature: true, cache: false },
      "qwen.qwen3-235b-a22b-2507-v1:0": { input: 0.29, output: 1.16, reasoning: false, vision: false, temperature: true, cache: false },
      // Qwen3-Next 80B (MoE A3B) — newer arch than 235b-2507, eval candidate.
      "qwen.qwen3-next-80b-a3b": { input: 0.168, output: 1.44, reasoning: false, vision: false, temperature: true, cache: false },
      // NVIDIA Nemotron — reasoning-capable in general, but its Bedrock Converse
      // reasoning parameter is unverified, so reasoning:false until validated.
      "nvidia.nemotron-super-3-120b": { input: 0.18, output: 0.78, reasoning: false, vision: false, temperature: true, cache: false },
      // OpenAI open-weight (gpt-oss) — effort-based reasoning, always on (no off).
      "openai.gpt-oss-20b-1:0": { input: 0.09, output: 0.40, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "openai.gpt-oss-120b-1:0": { input: 0.20, output: 0.79, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // MiniMax M2.5 — reasoningAlwaysOn (LIVE-VERIFIED 2026-07-23): returns a
      // reasoningContent block on EVERY call with NO working off-switch (thinking:
      // disabled / enable_thinking:false in additionalModelRequestFields all still
      // reason), matching AWS's model card. NO effective reasoning control either:
      // `budgetTokens` is Anthropic-only (SDK warns + strips it — the prior
      // "budget" classification was wrong), and `maxReasoningEffort` is forwarded
      // cleanly but INERT (low≈high, ~3300-3600 chars). Classified reasoningControl
      // "effort" only so the gateway sends the clean (non-warning) wire shape;
      // MiniMax ignores the level. temperature:true coexists with the always-on
      // reasoning (temp accepted while reasoning — verified).
      "minimax.minimax-m2.5": { input: 0.36, output: 1.44, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
    },
  },
  nebius: {
    wireDialect: "openai-compatible",
    // Qwen3.5-family hybrids reason BY DEFAULT and `reasoning_effort` only tunes
    // intensity, so the vLLM chat-template kwarg is the real off-switch. Declared
    // once here so an un-catalogued model id drifting in still gets it.
    defaultReasoningOff: { via: "template-kwarg", kwarg: "enable_thinking", value: false },
    // Nebius Token Factory — OpenAI-compatible endpoint (see providers/nebius.ts).
    // Model IDs follow the HuggingFace `org/Model` convention and are the exact
    // strings returned by GET /v1/models for the account.
    //
    // Nebius caches automatically but passes NO cost discount (cache:false for all)
    // and accepts the temperature param on every model (temperature:true for all).
    // Reasoning models emit `reasoning_content` [R]; vision-language models [V].
    // Prices are USD per 1M tokens, confirmed from the console prices page.
    tiers: {
      fast: "Qwen/Qwen3-30B-A3B-Instruct-2507",
      standard: "Qwen/Qwen3-235B-A22B-Instruct-2507",
      heavy: "Qwen/Qwen3.5-397B-A17B",
    },
    models: {
      // — General chat (tool-capable, non-reasoning) —
      "meta-llama/Llama-3.3-70B-Instruct": { input: 0.13, output: 0.40, reasoning: false, vision: false, temperature: true, cache: false },
      "Qwen/Qwen3-32B": { input: 0.10, output: 0.30, reasoning: false, vision: false, temperature: true, cache: false },
      "Qwen/Qwen3-30B-A3B-Instruct-2507": { input: 0.10, output: 0.30, reasoning: false, vision: false, temperature: true, cache: false },
      "Qwen/Qwen3-235B-A22B-Instruct-2507": { input: 0.20, output: 0.60, reasoning: false, vision: false, temperature: true, cache: false },
      "google/gemma-3-27b-it": { input: 0.10, output: 0.30, reasoning: false, vision: false, temperature: true, cache: false },
      // — Reasoning [R] (emit reasoning_content) —
      "Qwen/Qwen3.5-397B-A17B": { input: 0.60, output: 3.60, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // Qwen3-Next "-Thinking" reasons on EVERY call — enable_thinking:false is a
      // no-op (LIVE-VERIFIED: still emits reasoning) → reasoningAlwaysOn.
      "Qwen/Qwen3-Next-80B-A3B-Thinking": { input: 0.15, output: 1.20, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "deepseek-ai/DeepSeek-V4-Pro": { input: 1.75, output: 3.50, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "zai-org/GLM-5.1": { input: 1.40, output: 4.40, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "zai-org/GLM-5.2": { input: 1.40, output: 4.40, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "openai/gpt-oss-120b": { input: 0.15, output: 0.60, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // Kimi K2 + MiniMax reason on every call (enable_thinking:false no-op, LIVE-VERIFIED) → reasoningAlwaysOn.
      "moonshotai/Kimi-K2.7-Code": { input: 0.95, output: 4.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "MiniMaxAI/MiniMax-M2.5": { input: 0.30, output: 1.20, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "NousResearch/Hermes-4-70B": { input: 0.13, output: 0.40, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "NousResearch/Hermes-4-405B": { input: 1.00, output: 3.00, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // NVIDIA Nemotron family [R]
      "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B": { input: 0.06, output: 0.24, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "nvidia/Nemotron-3-Nano-Omni": { input: 0.06, output: 0.24, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "nvidia/nemotron-3-super-120b-a12b": { input: 0.30, output: 0.90, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "nvidia/Llama-3_1-Nemotron-Ultra-253B-v1": { input: 0.60, output: 1.80, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "nvidia/Nemotron-3-Ultra-550b-a55b": { input: 1.00, output: 3.00, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // — Vision-language [V] (also reasoning where noted) —
      "nvidia/Cosmos3-Super-Reasoner": { input: 0.10, output: 0.30, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: false }, // [R][V]
      "moonshotai/Kimi-K2.6": { input: 0.95, output: 4.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: false }, // [R][V] always-on (LIVE-VERIFIED)
      "Qwen/Qwen2.5-VL-72B-Instruct": { input: 0.25, output: 0.75, reasoning: false, vision: true, temperature: true, cache: false },
      "openbmb/MiniCPM-V-4_5": { input: 0.658, output: 1.11, reasoning: false, vision: true, temperature: true, cache: false },
      // — New on the public endpoints page (2026-09-23), a curated set: the new
      //   generation of each family already here. Prices as published; the
      //   existing rows' prices were checked against the same page and are
      //   unchanged. Capabilities mirror the sibling of the same family on this
      //   provider — same serving stack, same chat template behaviour. The ids
      //   follow the HuggingFace `org/Model` form every Nebius row uses; the page
      //   shows display names, so they are inferred and want one pass against an
      //   authenticated `GET /v1/models` before an agent is pinned to them.
      //   Left out on purpose: `DeepSeek-V4-Flash-0731`, superseded by V4.1 Flash.
      "zai-org/GLM-5.3": { input: 1.40, output: 4.40, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "zai-org/GLM-5.3-Flash": { input: 0.15, output: 0.50, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: false },
      "deepseek-ai/DeepSeek-V4.1-Flash": { input: 0.30, output: 1.20, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: false },
      "deepseek-ai/DeepSeek-V4-Pro-0813": { input: 1.32, output: 3.96, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      // Kimi and MiniMax reason on every call on this provider (LIVE-VERIFIED on
      // their predecessors: enable_thinking:false is a no-op) → reasoningAlwaysOn.
      "moonshotai/Kimi-K3": { input: 3.00, output: 15.00, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: true, temperature: true, cache: false },
      "MiniMaxAI/MiniMax-M3": { input: 0.30, output: 1.20, reasoning: true, reasoningAlwaysOn: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
      "nvidia/Nemotron-3.5-Lightning": { input: 0.06, output: 0.24, reasoning: true, reasoningControl: "effort", reasoningLevels: ["low", "medium", "high"], vision: false, temperature: true, cache: false },
    },
  },
};

/** Per-`(provider, model)` catalog lookup. `undefined` for un-catalogued ids. */
export function getModelCapabilities(provider: string, modelId: string): ModelCapabilities | undefined {
  return providerConfigs[provider]?.models[modelId];
}

/** The provider names this file owns, captured before any registration runs. */
const BUILT_IN_PROVIDER_NAMES: ReadonlySet<string> = new Set(Object.keys(providerConfigs));

/**
 * Register a provider's catalog at boot — the extension point for a provider
 * that does not ship in this file (a deployment overlay, a plugin), so it is
 * added without editing the map every request reads. Every gate, the
 * `/api/instances/models` payload and the request validation pick the rows up
 * because they all read the live object rather than a copy.
 *
 * Idempotent by design — re-registering the same provider replaces its config
 * rather than throwing, so a double boot (tests, a warm reload) is harmless.
 * Registering a name the built-in catalog already owns is a programming error and
 * throws: silently shadowing `openai` would move every agent's cost and
 * capability answers with nothing in the log.
 */
export function registerProviderConfig(name: string, config: ProviderConfig): void {
  if (BUILT_IN_PROVIDER_NAMES.has(name)) {
    throw new Error(`Cannot register provider "${name}": the name is owned by the built-in catalog.`);
  }
  for (const id of [...Object.keys(config.models), ...Object.values(config.tiers)]) {
    modelIdSchema.parse(id);
  }
  providerConfigs[name] = config;
}
