// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { reasoningAlwaysOnFallback, temperatureRejectedFallback, resolveModel, estimateCost, estimateCostBreakdown, estimateTurnCostBreakdown, estimateSttCost, providerConfigs, isThinkingCapable, isReasoningAlwaysOn, reasoningControlFor, reasoningLevelsFor, resolveReasoningLevel, clampTemperature, temperatureSupported, cacheSupported, roundUsd } from "./config.js";

describe("resolveModel", () => {
  // The gpt-4o family these used to name is in OpenAI's deprecated list; the
  // tiers are where an agent lands when nobody chose a model.
  it("resolves openai fast tier", () => {
    expect(resolveModel("openai", "fast")).toBe("gpt-6-luna");
  });

  it("resolves openai standard tier", () => {
    expect(resolveModel("openai", "standard")).toBe("gpt-6.1-terra");
  });

  it("resolves openai heavy tier", () => {
    expect(resolveModel("openai", "heavy")).toBe("gpt-6.3-astra");
  });

  it("resolves anthropic fast tier", () => {
    expect(resolveModel("anthropic", "fast")).toBe("claude-haiku-5-5");
  });

  it("resolves anthropic standard tier", () => {
    expect(resolveModel("anthropic", "standard")).toBe("claude-sonnet-5");
  });

  it("resolves anthropic heavy tier", () => {
    expect(resolveModel("anthropic", "heavy")).toBe("claude-opus-4-8");
  });

  it("throws for unknown provider", () => {
    expect(() => resolveModel("gemini", "fast")).toThrow("Unknown provider: gemini");
  });

  it("throws for unknown tier", () => {
    expect(() => resolveModel("openai", "turbo")).toThrow("Unknown tier: turbo");
  });
});

describe("estimateCost", () => {
  it("calculates cost for gpt-4o-mini correctly", () => {
    const cost = estimateCost("openai", "gpt-4o-mini", 1_000_000, 1_000_000);
    expect(cost).toBeCloseTo(0.15 + 0.60, 5);
  });

  it("calculates cost for gpt-4o correctly", () => {
    const cost = estimateCost("openai", "gpt-4o", 500, 200);
    expect(cost).toBeCloseTo((500 * 2.50) / 1_000_000 + (200 * 10.0) / 1_000_000, 10);
  });

  it("calculates cost for anthropic claude-sonnet correctly", () => {
    const cost = estimateCost("anthropic", "claude-sonnet-4-5-20250929", 1000, 500);
    expect(cost).toBeCloseTo((1000 * 3.0) / 1_000_000 + (500 * 15.0) / 1_000_000, 10);
  });

  it("returns 0 for unknown provider", () => {
    expect(estimateCost("gemini", "gemini-pro", 1000, 1000)).toBe(0);
  });

  it("breakdown splits input/cache/output and sums to the total", () => {
    const b = estimateCostBreakdown("anthropic", "claude-sonnet-4-6", 1000, 500, {
      cachedInputTokens: 200,
      cacheCreationInputTokens: 100,
    });
    // regular input = 1000 - 200 - 100 = 700; cache = read + write; output = 500.
    expect(b.cache).toBeGreaterThan(0);
    expect(b.output).toBeGreaterThan(0);
    expect(b.input + b.cache + b.output).toBeCloseTo(b.total, 12);
    // cache splits into read + write, and a write costs more than a read (Anthropic 1.25× vs 0.1×).
    expect(b.cacheRead + b.cacheWrite).toBeCloseTo(b.cache, 12);
    expect(b.cacheRead).toBeGreaterThan(0);
    expect(b.cacheWrite).toBeGreaterThan(0);
    expect(b.cacheWrite).toBeGreaterThan(b.cacheRead);
    // total must match the scalar estimateCost for the same inputs.
    expect(b.total).toBeCloseTo(
      estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500, {
        cachedInputTokens: 200,
        cacheCreationInputTokens: 100,
      }),
      12,
    );
  });

  it("breakdown is all-zero for an unpriced model", () => {
    expect(estimateCostBreakdown("openai", "gpt-5-turbo", 1000, 1000)).toEqual({
      input: 0,
      cache: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      total: 0,
    });
  });

  it("returns 0 for unknown model", () => {
    expect(estimateCost("openai", "gpt-5-turbo", 1000, 1000)).toBe(0);
  });

  it("returns 0 for zero tokens", () => {
    expect(estimateCost("openai", "gpt-4o", 0, 0)).toBe(0);
  });

  it("is unchanged when no cache breakdown is passed (backward compatible)", () => {
    const withoutArg = estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500);
    const withEmpty = estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500, {});
    expect(withEmpty).toBeCloseTo(withoutArg, 12);
    expect(withEmpty).toBeCloseTo((1000 * 3.0) / 1_000_000 + (500 * 15.0) / 1_000_000, 12);
  });

  it("prices Anthropic cache reads at 0.1x the input rate", () => {
    // 1000 total input, 800 of them a cache hit → 200 full + 800 * 0.1
    const cost = estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500, {
      cachedInputTokens: 800,
    });
    const expected =
      (200 * 3.0) / 1_000_000 + (800 * 3.0 * 0.1) / 1_000_000 + (500 * 15.0) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
    // Cheaper than pricing everything at full input rate.
    expect(cost).toBeLessThan(estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500));
  });

  it("prices Anthropic cache writes at 2x the input rate (1h cross-turn TTL)", () => {
    // 1000 total input, 600 written to cache → 400 full + 600 * 2.0
    const cost = estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500, {
      cacheCreationInputTokens: 600,
    });
    const expected =
      (400 * 3.0) / 1_000_000 + (600 * 3.0 * 2.0) / 1_000_000 + (500 * 15.0) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
    // Cache writes cost MORE than the plain input rate (break-even trade-off).
    expect(cost).toBeGreaterThan(estimateCost("anthropic", "claude-sonnet-4-6", 1000, 500));
  });

  it("prices OpenAI cache reads at 0.5x and has no write cost", () => {
    const cost = estimateCost("openai", "gpt-4o", 1000, 200, {
      cachedInputTokens: 400,
    });
    const expected =
      (600 * 2.5) / 1_000_000 + (400 * 2.5 * 0.5) / 1_000_000 + (200 * 10.0) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("prices an OpenAI GPT-5.6+ cache write at 1.25x the uncached input rate", () => {
    // gpt-5.6-luna, published $/1M: input 0.20, cached input 0.02, cache write
    // 0.25, output 1.20. 1000 input = 200 full + 600 read + 200 write.
    const cost = estimateCost("openai", "gpt-5.6-luna", 1000, 500, {
      cachedInputTokens: 600,
      cacheCreationInputTokens: 200,
    });
    const expected = (200 * 0.2 + 600 * 0.02 + 200 * 0.25 + 500 * 1.2) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("prices a GPT-6 Luna cache write at the published $0.125/1M", () => {
    // Written as 0 before, so a GPT-6 turn's writes cost nothing and a cached
    // run looked ~2.5x cheaper than it was. (One call under the 272K long-context
    // threshold, so the base rate applies.)
    expect(estimateCost("openai", "gpt-6-luna", 200_000, 0, { cacheCreationInputTokens: 200_000 })).toBeCloseTo(
      0.025,
      12,
    );
  });

  it("recosts a cached GPT-6 Luna call with its cache writes", () => {
    // One call shaped like the average of a 148-conversation eval run.
    const cost = estimateCost("openai", "gpt-6-luna", 105_252, 365, {
      cachedInputTokens: 91_865,
      cacheCreationInputTokens: 13_362,
    });
    const expected = ((105_252 - 91_865 - 13_362) * 0.1 + 91_865 * 0.01 + 13_362 * 0.125 + 365 * 0.5) / 1_000_000;
    expect(cost).toBeCloseTo(expected, 12);
  });

  it("keeps pre-5.6 OpenAI cache writes free", () => {
    expect(estimateCost("openai", "gpt-5.4", 1000, 0, { cacheCreationInputTokens: 1000 })).toBe(0);
    expect(estimateCost("openai", "gpt-4.1", 1000, 0, { cacheCreationInputTokens: 1000 })).toBe(0);
  });

  it("clamps a cache breakdown larger than the prompt total to non-negative regular input", () => {
    const cost = estimateCost("anthropic", "claude-sonnet-4-6", 500, 0, {
      cachedInputTokens: 900,
    });
    // regularInput clamps to 0; only the cache read is billed.
    expect(cost).toBeCloseTo((900 * 3.0 * 0.1) / 1_000_000, 12);
  });

  it("prices a Bedrock eu.* Claude 4.5+ profile 10% over the global one", () => {
    // This used to assert no surcharge. Anthropic's pricing page states that a
    // regional or multi-region endpoint — which an `eu.` inference profile is —
    // carries a 10% premium over the global endpoint for Claude 4.5 and later.
    const global = (1000 * 3.0) / 1_000_000 + (500 * 15.0) / 1_000_000;
    expect(estimateCost("bedrock", "global.anthropic.claude-sonnet-4-6", 1000, 500)).toBeCloseTo(global, 12);
    expect(estimateCost("bedrock", "eu.anthropic.claude-sonnet-4-6", 1000, 500)).toBeCloseTo(global * 1.1, 12);
  });

  it("leaves a pre-4.5 Bedrock eu.* profile at its old price, as the premium does not reach it", () => {
    const base = (1000 * 3.0) / 1_000_000 + (500 * 15.0) / 1_000_000;
    expect(estimateCost("bedrock", "eu.anthropic.claude-sonnet-4-20250514-v1:0", 1000, 500)).toBeCloseTo(base, 12);
  });
});

/**
 * Claude Haiku 5.5 is priced by prompt length: past 100K prompt tokens EVERY rate
 * of that call is 5× (input, output, cache), and the threshold is judged per
 * model call — a step of a tool loop — never on the turn's sum.
 */
describe("prompt-length pricing (Claude Haiku 5.5)", () => {
  const usd = (n: number) => n / 1_000_000;

  it("bills a prompt of exactly 100K tokens at the base rates", () => {
    expect(estimateCost("anthropic", "claude-haiku-5-5", 100_000, 1_000)).toBeCloseTo(usd(100_000 * 0.1 + 1_000 * 0.5), 12);
  });

  it("bills every bucket of a longer prompt at the long rates, cache included", () => {
    const cost = estimateCostBreakdown("anthropic", "claude-haiku-5-5", 150_000, 2_000, {
      cachedInputTokens: 90_000,
      cacheCreationInputTokens: 20_000,
      cacheCreation5mInputTokens: 5_000,
    });
    expect(cost.input).toBeCloseTo(usd(40_000 * 0.5), 12);
    expect(cost.cacheRead).toBeCloseTo(usd(90_000 * 0.05), 12);
    expect(cost.cacheWrite).toBeCloseTo(usd(15_000 * 1.0 + 5_000 * 0.625), 12);
    expect(cost.output).toBeCloseTo(usd(2_000 * 2.5), 12);
  });

  it("counts cache reads and writes toward the threshold", () => {
    // 10K uncached, but a 95K cache read takes the prompt past 100K.
    const cost = estimateCostBreakdown("anthropic", "claude-haiku-5-5", 105_000, 0, { cachedInputTokens: 95_000 });
    expect(cost.input).toBeCloseTo(usd(10_000 * 0.5), 12);
  });

  it("prices a turn call by call, so steps under the threshold stay at the base rates", () => {
    const step = { promptTokens: 40_000, completionTokens: 500 };
    const total = { promptTokens: 120_000, completionTokens: 1_500 };
    const cost = estimateTurnCostBreakdown("anthropic", "claude-haiku-5-5", total, [step, step, step]);
    expect(cost.total).toBeCloseTo(usd(3 * (40_000 * 0.1 + 500 * 0.5)), 12);
    // Priced on the sum, the same turn would have crossed the threshold.
    expect(estimateTurnCostBreakdown("anthropic", "claude-haiku-5-5", total, undefined).total).toBeCloseTo(
      usd(120_000 * 0.5 + 1_500 * 2.5),
      12,
    );
  });

  it("prices only the calls that crossed the threshold at the long rates", () => {
    const cost = estimateTurnCostBreakdown(
      "anthropic",
      "claude-haiku-5-5",
      { promptTokens: 210_000, completionTokens: 0 },
      [{ promptTokens: 90_000, completionTokens: 0 }, { promptTokens: 120_000, completionTokens: 0 }],
    );
    expect(cost.total).toBeCloseTo(usd(90_000 * 0.1 + 120_000 * 0.5), 12);
  });

  it("leaves a model with one price at every length on the turn's total", () => {
    const total = { promptTokens: 120_000, completionTokens: 1_500, cachedInputTokens: 60_000 };
    expect(estimateTurnCostBreakdown("anthropic", "claude-sonnet-5", total, [{ promptTokens: 1, completionTokens: 1 }])).toEqual(
      estimateCostBreakdown("anthropic", "claude-sonnet-5", 120_000, 1_500, { cachedInputTokens: 60_000 }),
    );
  });

  it("keeps the long-prompt tier on the Bedrock profiles, with the EU 10% premium", () => {
    expect(estimateCost("bedrock", "global.anthropic.claude-haiku-5-5", 200_000, 0)).toBeCloseTo(usd(200_000 * 0.5), 12);
    expect(estimateCost("bedrock", "eu.anthropic.claude-haiku-5-5", 200_000, 0)).toBeCloseTo(usd(200_000 * 0.55), 12);
  });
});

describe("prompt-length pricing (OpenAI GPT-5.4 / 5.6 / 6, past 272K input tokens)", () => {
  const usd = (n: number) => n / 1_000_000;

  it("bills a call over 272K input tokens at the long-context rates, cache reads and writes included", () => {
    const cost = estimateCostBreakdown("openai", "gpt-6-sol", 300_000, 1_000, { cachedInputTokens: 200_000, cacheCreationInputTokens: 50_000 });
    expect(cost.input).toBeCloseTo(usd(50_000 * 4), 12);
    expect(cost.cacheRead).toBeCloseTo(usd(200_000 * 0.4), 12);
    expect(cost.cacheWrite).toBeCloseTo(usd(50_000 * 5), 12);
    expect(cost.output).toBeCloseTo(usd(1_000 * 15), 12);
  });

  it("bills a call of exactly 272K input tokens at the base rates", () => {
    expect(estimateCost("openai", "gpt-6-sol", 272_000, 1_000)).toBeCloseTo(usd(272_000 * 2 + 1_000 * 10), 12);
  });

  it("leaves the models capped at 272K on one price", () => {
    expect(estimateCost("openai", "gpt-5.4-mini", 400_000, 0)).toBeCloseTo(usd(400_000 * 0.75), 12);
  });
});

describe("estimateCostBreakdown – Anthropic cache writes priced by TTL", () => {
  // Sonnet 5.5, published $/1M: input 2, 5m write 2.50, 1h write 4, read 0.10, output 10.
  const INPUT = 16_840_640;
  const READ = 14_832_729;
  const WRITE = 1_429_569;
  const OUTPUT = 78_572;
  const base = (INPUT - READ - WRITE) * 2 + READ * 0.1 + OUTPUT * 10;

  it("bills a write with no reported TTL split at the 1h rate, as before the split existed", () => {
    const cost = estimateCostBreakdown("anthropic", "claude-sonnet-5-5", INPUT, OUTPUT, {
      cachedInputTokens: READ,
      cacheCreationInputTokens: WRITE,
    });
    expect(cost.cacheWrite).toBeCloseTo((WRITE * 4) / 1_000_000, 12);
    expect(cost.total).toBeCloseTo((base + WRITE * 4) / 1_000_000, 12);
    expect(cost.total).toBeCloseTo(9.144, 3);
  });

  it("bills writes reported as 5m at 1.25x input", () => {
    const cost = estimateCostBreakdown("anthropic", "claude-sonnet-5-5", INPUT, OUTPUT, {
      cachedInputTokens: READ,
      cacheCreationInputTokens: WRITE,
      cacheCreation5mInputTokens: WRITE,
    });
    expect(cost.total).toBeCloseTo((base + WRITE * 2.5) / 1_000_000, 12);
    expect(cost.total).toBeCloseTo(7.0, 3);
  });

  it("bills a turn mixing 5m and 1h writes at each one's own rate", () => {
    // A cross-turn 1h write plus the within-turn 5m step marker.
    const cost = estimateCostBreakdown("anthropic", "claude-sonnet-5-5", 10_000, 200, {
      cachedInputTokens: 6_000,
      cacheCreationInputTokens: 3_000,
      cacheCreation5mInputTokens: 1_000,
    });
    expect(cost.cacheWrite).toBeCloseTo((2_000 * 4 + 1_000 * 2.5) / 1_000_000, 12);
    expect(cost.cacheRead).toBeCloseTo((6_000 * 0.1) / 1_000_000, 12);
    expect(cost.input).toBeCloseTo((1_000 * 2) / 1_000_000, 12);
    expect(cost.total).toBeCloseTo((1_000 * 2 + 6_000 * 0.1 + 2_000 * 4 + 1_000 * 2.5 + 200 * 10) / 1_000_000, 12);
  });

  it("ignores a 5m count on a model with a single write rate", () => {
    // Bedrock caches at 5m only, and its cacheWrite is already that rate.
    const withSplit = estimateCost("bedrock", "global.anthropic.claude-sonnet-5-5", 1000, 0, {
      cacheCreationInputTokens: 1000,
      cacheCreation5mInputTokens: 1000,
    });
    expect(withSplit).toBeCloseTo((1000 * 2.5) / 1_000_000, 12);
  });

  it("never bills more 5m writes than there are writes", () => {
    const cost = estimateCostBreakdown("anthropic", "claude-sonnet-5-5", 1000, 0, {
      cacheCreationInputTokens: 100,
      cacheCreation5mInputTokens: 500,
    });
    expect(cost.cacheWrite).toBeCloseTo((100 * 2.5) / 1_000_000, 12);
  });
});

describe("cacheSupported", () => {
  it("is false for Nebius (caches automatically but passes no cost discount)", () => {
    expect(cacheSupported("nebius", "Qwen/Qwen3-235B-A22B-Instruct-2507")).toBe(false);
  });

  it("is true for OpenAI and Anthropic", () => {
    expect(cacheSupported("openai", "gpt-4o")).toBe(true);
    expect(cacheSupported("anthropic", "claude-sonnet-4-6")).toBe(true);
  });

  it("is family-gated for Bedrock (anthropic/nova only)", () => {
    expect(cacheSupported("bedrock", "eu.anthropic.claude-sonnet-4-6")).toBe(true);
    expect(cacheSupported("bedrock", "eu.amazon.nova-lite-v1:0")).toBe(true);
    expect(cacheSupported("bedrock", "qwen.qwen3-32b-v1:0")).toBe(false);
  });

  // Invariant guarding the latent mispricing trap: a model reported as
  // cache-supported (supportsCache=true in /models) but MISSING `cacheRead`
  // falls back to the full input rate in resolveCacheRates, so its cache-read
  // cost is OVER-estimated (never under) on the dashboard. Absence of a rate is
  // only correct when cacheSupported is false (Nebius / non-anthropic-nova Bedrock).
  it("every cache-supported model has an explicit cacheRead rate", () => {
    const offenders: string[] = [];
    for (const [provider, cfg] of Object.entries(providerConfigs)) {
      for (const [model, pricing] of Object.entries(cfg.models)) {
        if (cacheSupported(provider, model) && pricing.cacheRead == null) {
          offenders.push(`${provider}/${model}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("estimateSttCost", () => {
  it("computes whisper-1 at $0.006 per minute", () => {
    expect(estimateSttCost("openai", "whisper-1", 60)).toBeCloseTo(0.006, 10);
  });

  it("scales linearly with duration", () => {
    expect(estimateSttCost("openai", "whisper-1", 30)).toBeCloseTo(0.003, 10);
    expect(estimateSttCost("openai", "whisper-1", 120)).toBeCloseTo(0.012, 10);
  });

  // Every voice note on Deepgram or Amazon Transcribe was logged at $0, so the
  // spend those providers bill never reached the analytics.
  it("prices Deepgram Nova-3 at its pre-recorded list rate of $0.0043 per minute", () => {
    expect(estimateSttCost("deepgram", "nova-3", 60)).toBeCloseTo(0.0043, 10);
  });

  it("prices Amazon Transcribe streaming at $0.0001667 per second", () => {
    expect(estimateSttCost("aws", "transcribe-streaming", 90)).toBeCloseTo(90 * 0.0001667, 10);
  });

  it("returns 0 for unknown provider", () => {
    expect(estimateSttCost("other", "transcribe-streaming", 60)).toBe(0);
  });

  it("returns 0 for unknown model", () => {
    expect(estimateSttCost("openai", "whisper-2", 60)).toBe(0);
  });

  it("returns 0 for non-positive duration", () => {
    expect(estimateSttCost("openai", "whisper-1", 0)).toBe(0);
    expect(estimateSttCost("openai", "whisper-1", -5)).toBe(0);
    expect(estimateSttCost("openai", "whisper-1", Number.NaN)).toBe(0);
  });
});

describe("providerConfigs", () => {
  it("has openai and anthropic providers", () => {
    expect(Object.keys(providerConfigs)).toContain("openai");
    expect(Object.keys(providerConfigs)).toContain("anthropic");
  });

  it("has the nebius provider", () => {
    expect(Object.keys(providerConfigs)).toContain("nebius");
  });

  it("each provider has all three tiers", () => {
    for (const provider of Object.values(providerConfigs)) {
      expect(provider.tiers).toHaveProperty("fast");
      expect(provider.tiers).toHaveProperty("standard");
      expect(provider.tiers).toHaveProperty("heavy");
    }
  });

  it("each tier model has cost data", () => {
    for (const provider of Object.values(providerConfigs)) {
      for (const model of Object.values(provider.tiers)) {
        expect(provider.models).toHaveProperty(model);
        const pricing = provider.models[model];
        expect(pricing.input).toBeGreaterThan(0);
        expect(pricing.output).toBeGreaterThan(0);
      }
    }
  });
});

describe("isThinkingCapable", () => {
  describe("OpenAI", () => {
    it.each([
      ["o1", true],
      ["o1-mini", true],
      ["o3", true],
      ["o3-mini", true],
      ["o4", true],
      ["o4-mini", true],
      ["gpt-5", true],
      ["gpt-5.4", true],
      ["gpt-5.4-mini", true],
      ["gpt-5.4-nano", true],
      ["gpt-4o", false],
      ["gpt-4o-mini", false],
      ["gpt-4.1", false],
      ["gpt-4.1-mini", false],
    ])("openai/%s -> %s", (model, expected) => {
      expect(isThinkingCapable("openai", model)).toBe(expected);
    });
  });

  describe("Anthropic", () => {
    it.each([
      ["claude-3-7-sonnet-20250219", true],
      ["claude-sonnet-5", true],
      ["claude-fable-5", true],
      ["claude-sonnet-4-6", true],
      ["claude-sonnet-4-5-20250929", true],
      ["claude-opus-4-8", true],
      ["claude-opus-4-6", true],
      ["claude-haiku-4-5-20251001", true],
      ["claude-3-5-sonnet-20241022", false],
      ["claude-3-5-haiku-20241022", false],
      ["claude-3-opus-20240229", false],
    ])("anthropic/%s -> %s", (model, expected) => {
      expect(isThinkingCapable("anthropic", model)).toBe(expected);
    });
  });

  describe("Bedrock", () => {
    it.each([
      ["anthropic.claude-sonnet-4-20250514-v1:0", true],
      ["eu.anthropic.claude-sonnet-5", true],
      ["global.anthropic.claude-sonnet-5", true],
      ["anthropic.claude-opus-4-20250514-v1:0", true],
      // Haiku 4.5 DOES reason on Bedrock (live-verified) — catalogued as such.
      ["eu.anthropic.claude-haiku-4-5-20251001-v1:0", true],
      // MiniMax M2.5 reasons on Bedrock (live-verified).
      ["minimax.minimax-m2.5", true],
      // OpenAI open-weight (gpt-oss) — effort-based reasoning, raw IDs (no region prefix).
      ["openai.gpt-oss-120b-1:0", true],
      ["openai.gpt-oss-20b-1:0", true],
      ["anthropic.claude-3-5-haiku-20241022-v1:0", false],
      // Nova 2 excluded on purpose (its reasoningConfig rejects a set maxTokens,
      // verified live); Nova v1 is not a reasoning model at all.
      ["eu.amazon.nova-2-lite-v1:0", false],
      ["amazon.nova-lite-v1:0", false],
      ["eu.amazon.nova-lite-v1:0", false],
      ["amazon.nova-pro-v1:0", false],
      ["meta.llama4-scout-17b-instruct-v1:0", false],
      ["meta.llama3-1-70b-instruct-v1:0", false],
      ["qwen.qwen3-32b-v1:0", false],
      ["nvidia.nemotron-super-3-120b", false],
      ["mistral.mistral-large-2402-v1:0", false],
    ])("bedrock/%s -> %s", (model, expected) => {
      expect(isThinkingCapable("bedrock", model)).toBe(expected);
    });
  });

  describe("Nebius", () => {
    it.each([
      ["Qwen/Qwen3.5-397B-A17B", true],
      ["Qwen/Qwen3-Next-80B-A3B-Thinking", true],
      ["deepseek-ai/DeepSeek-V4-Pro", true],
      ["zai-org/GLM-5.1", true],
      ["zai-org/GLM-5.2", true],
      ["openai/gpt-oss-120b", true],
      ["moonshotai/Kimi-K2.6", true],
      ["MiniMaxAI/MiniMax-M2.5", true],
      ["NousResearch/Hermes-4-405B", true],
      ["nvidia/nemotron-3-super-120b-a12b", true],
      ["nvidia/Cosmos3-Super-Reasoner", true],
      ["meta-llama/Llama-3.3-70B-Instruct", false],
      ["Qwen/Qwen3-32B", false],
      ["Qwen/Qwen3-235B-A22B-Instruct-2507", false],
      ["Qwen/Qwen2.5-VL-72B-Instruct", false],
      ["google/gemma-3-27b-it", false],
    ])("nebius/%s -> %s", (model, expected) => {
      expect(isThinkingCapable("nebius", model)).toBe(expected);
    });
  });

  describe("edge cases", () => {
    it("returns false for unknown provider", () => {
      expect(isThinkingCapable("unknown", "claude-sonnet-4-5-20250929")).toBe(false);
    });

    it("returns false for empty model", () => {
      expect(isThinkingCapable("anthropic", "")).toBe(false);
    });

    it("returns false for empty provider", () => {
      expect(isThinkingCapable("", "o3")).toBe(false);
    });

    it("does not match Claude 3.5 Sonnet (must be 3.7+)", () => {
      expect(isThinkingCapable("anthropic", "claude-3-5-sonnet-20241022")).toBe(false);
      expect(isThinkingCapable("anthropic", "claude-3-7-sonnet-20250219")).toBe(true);
    });
  });
});

describe("isReasoningAlwaysOn", () => {
  // Provider + model, because two providers publish the same bare id: the gate
  // used to look the id up across providers and answered from the first row.
  it.each([
    // gpt-oss reasons on EVERY call (no off), whatever provider serves it.
    ["bedrock", "openai.gpt-oss-120b-1:0", true],
    ["bedrock", "openai.gpt-oss-20b-1:0", true],
    ["bedrock", "us.openai.gpt-oss-120b-1:0", true],
    ["nebius", "openai/gpt-oss-120b", true],
    // OpenAI o-series, gpt-6-astra and gpt-6.1-sol reason on every call; gpt-5.6
    // and gpt-5.4 switch off at effort `none` (live-verified 2026-11-23).
    ["openai", "o3", true],
    ["openai", "gpt-6-astra", true],
    ["openai", "gpt-6.2-astra", true],
    ["openai", "gpt-6.3-astra", true],
    ["openai", "gpt-6.2-sol", true],
    ["openai", "gpt-5.6-sol", false],
    ["openai", "gpt-5.6-luna", false],
    ["openai", "gpt-5.4", false],
    // MiniMax (Bedrock + Nebius), Kimi K2, Qwen3-Next-Thinking reason on every call,
    // no working off-switch (live-verified: enable_thinking:false still reasons).
    ["bedrock", "minimax.minimax-m2.5", true],
    ["nebius", "MiniMaxAI/MiniMax-M2.5", true],
    ["nebius", "moonshotai/Kimi-K2.6", true],
    ["nebius", "moonshotai/Kimi-K2.7-Code", true],
    ["nebius", "Qwen/Qwen3-Next-80B-A3B-Thinking", true],
    // Toggleable hybrids (Qwen3.5, GLM) / budget-based (Claude) have a real off.
    ["nebius", "Qwen/Qwen3.5-397B-A17B", false],
    ["nebius", "zai-org/GLM-5.2", false],
    ["bedrock", "eu.anthropic.claude-sonnet-5", false],
    // Claude that refuses `disabled` and has no lower setting (LIVE-VERIFIED
    // 2026-09-29): Fable 5 and 5.1, Opus 5.5 on both providers. Opus 5 and
    // Sonnet 5.5 are their switchable neighbours.
    ["anthropic", "claude-fable-5", true],
    ["anthropic", "claude-fable-5-1", true],
    ["anthropic", "claude-opus-5-5", true],
    ["anthropic", "claude-opus-5-6", true],
    ["anthropic", "claude-sonnet-5-6", true],
    ["anthropic", "claude-sonnet-5-5", false],
    ["bedrock", "eu.anthropic.claude-opus-5-5", true],
    ["anthropic", "claude-opus-5", false],
    ["bedrock", "global.anthropic.claude-opus-5", false],
    ["anthropic", "claude-sonnet-5-5", false],
    ["openai", "gpt-4o", false],
    ["openai", "", false],
    ["", "o3", false],
  ])("%s/%s -> %s", (provider, model, expected) => {
    expect(isReasoningAlwaysOn(provider, model)).toBe(expected);
  });

  it("anchors the GPT-6 always-on fallback to the complete model id", () => {
    expect(reasoningAlwaysOnFallback("gpt-6-astra")).toBe(true);
    expect(reasoningAlwaysOnFallback("gpt-6.2-astra")).toBe(true);
    expect(reasoningAlwaysOnFallback("gpt-6.2-astra-extra")).toBe(false);
    expect(reasoningAlwaysOnFallback("gpt-6.3-astra")).toBe(true);
    expect(reasoningAlwaysOnFallback("gpt-6.3-astra-extra")).toBe(false);
    expect(reasoningAlwaysOnFallback("gpt-6.2-sol")).toBe(true);
    expect(reasoningAlwaysOnFallback("gpt-6.2-sol-extra")).toBe(false);
  });

  it("falls back to the id heuristic for an un-catalogued id, per provider", () => {
    // The fallback is still id-only (a family name is a family name), but it is
    // reached through the provider, so a catalogued row always wins over it.
    expect(isReasoningAlwaysOn("nebius", "someorg/gpt-oss-42b")).toBe(true);
    expect(isReasoningAlwaysOn("nebius", "someorg/Llama-9")).toBe(false);
  });
});

describe("reasoningControlFor", () => {
  it.each([
    // adaptive — newer Claude (Anthropic 1P + Bedrock profiles).
    ["anthropic", "claude-opus-4-8", "adaptive"],
    ["anthropic", "claude-opus-4-7", "adaptive"],
    ["anthropic", "claude-sonnet-5", "adaptive"],
    ["bedrock", "eu.anthropic.claude-opus-4-8", "adaptive"],
    ["bedrock", "global.anthropic.claude-sonnet-5", "adaptive"],
    // budget — legacy Claude (enabled + budgetTokens) + Bedrock MiniMax.
    ["anthropic", "claude-opus-4-6", "budget"],
    ["anthropic", "claude-sonnet-4-6", "budget"],
    ["anthropic", "claude-haiku-4-5-20251001", "budget"],
    ["bedrock", "eu.anthropic.claude-opus-4-6-v1", "budget"],
    ["bedrock", "eu.anthropic.claude-haiku-4-5-20251001-v1:0", "budget"],
    ["bedrock", "minimax.minimax-m2.5", "effort"],
    // effort — OpenAI/Nebius reasoning + Bedrock gpt-oss.
    ["openai", "gpt-5.6-sol", "effort"],
    ["openai", "o3", "effort"],
    ["nebius", "Qwen/Qwen3.5-397B-A17B", "effort"],
    ["bedrock", "openai.gpt-oss-120b-1:0", "effort"],
    // non-reasoning / empty -> undefined.
    ["openai", "gpt-4o", undefined],
    ["bedrock", "eu.amazon.nova-lite-v1:0", undefined],
    ["anthropic", "", undefined],
  ])("%s/%s -> %s", (provider, model, expected) => {
    expect(reasoningControlFor(provider, model)).toBe(expected);
  });
});

describe("reasoningLevelsFor", () => {
  it.each([
    // Live-verified per-model sets.
    ["openai", "gpt-5.4", ["low", "medium", "high", "xhigh"]],
    ["openai", "gpt-5.6-sol", ["low", "medium", "high", "xhigh", "max"]],
    ["openai", "o3", ["low", "medium", "high"]],
    ["anthropic", "claude-opus-4-8", ["low", "medium", "high", "xhigh", "max"]],
    ["anthropic", "claude-sonnet-4-6", ["low", "medium", "high"]], // budget presets
    ["bedrock", "eu.anthropic.claude-sonnet-5", ["low", "medium", "high", "xhigh", "max"]],
    ["bedrock", "openai.gpt-oss-120b-1:0", ["low", "medium", "high"]],
    ["nebius", "Qwen/Qwen3.5-397B-A17B", ["low", "medium", "high"]],
  ])("%s/%s -> %j", (provider, model, expected) => {
    expect(reasoningLevelsFor(provider, model)).toEqual(expected);
  });

  it("is empty for non-reasoning models", () => {
    expect(reasoningLevelsFor("openai", "gpt-4o")).toEqual([]);
    expect(reasoningLevelsFor("bedrock", "eu.amazon.nova-lite-v1:0")).toEqual([]);
  });
});

describe("resolveReasoningLevel", () => {
  it("passes through a level the model accepts", () => {
    expect(resolveReasoningLevel("openai", "gpt-5.6-sol", "xhigh")).toBe("xhigh");
    expect(resolveReasoningLevel("anthropic", "claude-opus-4-8", "max")).toBe("max");
  });
  it("clamps an out-of-range level to medium (never 400s the provider)", () => {
    expect(resolveReasoningLevel("openai", "o3", "xhigh")).toBe("medium"); // o3 has no xhigh
    expect(resolveReasoningLevel("bedrock", "openai.gpt-oss-120b-1:0", "max")).toBe("medium");
    expect(resolveReasoningLevel("nebius", "Qwen/Qwen3.5-397B-A17B", "xhigh")).toBe("medium");
    expect(resolveReasoningLevel("openai", "gpt-5.4", "bogus")).toBe("medium");
  });
});

describe("clampTemperature", () => {
  it("passes through null/undefined", () => {
    expect(clampTemperature(null)).toBeNull();
    expect(clampTemperature(undefined)).toBeNull();
  });
  it("returns null for non-finite", () => {
    expect(clampTemperature(NaN)).toBeNull();
    expect(clampTemperature(Infinity)).toBeNull();
    expect(clampTemperature(-Infinity)).toBeNull();
  });
  it("keeps in-range values", () => {
    expect(clampTemperature(0)).toBe(0);
    expect(clampTemperature(0.7)).toBe(0.7);
    expect(clampTemperature(2)).toBe(2);
  });
  it("clamps out-of-range values", () => {
    expect(clampTemperature(-1)).toBe(0);
    expect(clampTemperature(5)).toBe(2);
  });
});

describe("temperatureSupported", () => {
  it("blocks temperature under thinking for proprietary strict-reasoning APIs (Anthropic + OpenAI)", () => {
    // Anthropic extended thinking forces temperature=1; OpenAI 1P reasoning 400s on
    // temp+reasoning (gpt-5.4: 200 temp-only vs 400 temp+reasoning). Verified.
    expect(temperatureSupported("anthropic", "claude-sonnet-4-6", true)).toBe(false);
    expect(temperatureSupported("openai", "gpt-5.4", true)).toBe(false);
    expect(temperatureSupported("openai", "gpt-5.4-mini", true)).toBe(false);
    expect(temperatureSupported("openai", "gpt-4o", true)).toBe(false);
    // Anthropic-on-Bedrock is the same models (budget/adaptive control) → blocked too.
    expect(temperatureSupported("bedrock", "eu.anthropic.claude-sonnet-4-6", true)).toBe(false);
    expect(temperatureSupported("bedrock", "eu.amazon.nova-lite-v1:0", true)).toBe(false);
  });
  it("keeps temperature under thinking for open-weight/vLLM reasoners (gpt-oss, MiniMax, all Nebius)", () => {
    // Live-verified: gpt-oss (Bedrock) accepts effort+temperature; MiniMax (Bedrock)
    // reasons always + accepts temp; EVERY Nebius reasoner 200s on temp+reasoning_effort.
    expect(temperatureSupported("bedrock", "openai.gpt-oss-120b-1:0", true)).toBe(true);
    expect(temperatureSupported("bedrock", "openai.gpt-oss-20b-1:0", true)).toBe(true);
    expect(temperatureSupported("bedrock", "minimax.minimax-m2.5", true)).toBe(true);
    expect(temperatureSupported("nebius", "openai/gpt-oss-120b", true)).toBe(true);
    expect(temperatureSupported("nebius", "Qwen/Qwen3.5-397B-A17B", true)).toBe(true);
    expect(temperatureSupported("nebius", "zai-org/GLM-5.2", true)).toBe(true);
    expect(temperatureSupported("nebius", "MiniMaxAI/MiniMax-M2.5", true)).toBe(true);
    expect(temperatureSupported("nebius", "deepseek-ai/DeepSeek-V4-Pro", true)).toBe(true);
  });
  it("blocks temperature entirely for always-on reasoners whose API rejects it (o3/gpt-6-astra)", () => {
    // reasoningAlwaysOn AND temperature:false → never usable, even the thinking-on path.
    expect(temperatureRejectedFallback("openai", "gpt-6-astra")).toBe(true);
    expect(temperatureRejectedFallback("openai", "gpt-6.2-astra")).toBe(true);
    expect(temperatureSupported("openai", "gpt-6.2-astra", false)).toBe(false);
    expect(temperatureRejectedFallback("openai", "gpt-6.3-astra")).toBe(true);
    expect(temperatureSupported("openai", "gpt-6.3-astra", false)).toBe(false);
    expect(temperatureRejectedFallback("openai", "gpt-6.2-sol")).toBe(true);
    expect(temperatureSupported("openai", "gpt-6.2-sol", false)).toBe(false);
    expect(temperatureSupported("openai", "o3", true)).toBe(false);
    expect(temperatureSupported("openai", "o3", false)).toBe(false);
    expect(temperatureSupported("openai", "gpt-6-astra", true)).toBe(false);
    expect(temperatureSupported("openai", "gpt-6-astra", false)).toBe(false);
  });
  it("applies the same split to a gpt-5.6 id the catalog does not list", () => {
    expect(reasoningAlwaysOnFallback("gpt-5.6-new")).toBe(false);
    expect(temperatureRejectedFallback("openai", "gpt-5.6-new")).toBe(false);
  });
  it("unlocks temperature with reasoning OFF for gpt-5.6 and gpt-6-luna (effort none)", () => {
    expect(temperatureSupported("openai", "gpt-5.6-sol", false)).toBe(true);
    expect(temperatureSupported("openai", "gpt-5.6-sol", true)).toBe(false);
    expect(temperatureSupported("openai", "gpt-6-luna", false)).toBe(true);
  });
  it("unlocks temperature with reasoning OFF for gpt-5.4 family (real off-switch)", () => {
    // Live-verified: /v1/responses returns 200 for temperature-only on gpt-5.4/mini/nano.
    expect(temperatureSupported("openai", "gpt-5.4", false)).toBe(true);
    expect(temperatureSupported("openai", "gpt-5.4-mini", false)).toBe(true);
    expect(temperatureSupported("openai", "gpt-5.4-nano", false)).toBe(true);
  });
  it.each(["gpt-6-sol", "gpt-6-luna", "gpt-6.1-terra"])("allows temperature for %s only with reasoning off", (model) => {
    expect(temperatureSupported("openai", model, false)).toBe(true);
    expect(temperatureSupported("openai", model, true)).toBe(false);
  });
  it("returns false for always-on OpenAI reasoning models (o-series), incl. un-catalogued via fallback", () => {
    expect(temperatureSupported("openai", "o3", false)).toBe(false);
    expect(temperatureSupported("openai", "o1", false)).toBe(false);
    expect(temperatureSupported("openai", "o4", false)).toBe(false);
  });
  it("returns true for standard chat models", () => {
    expect(temperatureSupported("openai", "gpt-4o", false)).toBe(true);
    expect(temperatureSupported("anthropic", "claude-sonnet-4-6", false)).toBe(true);
    expect(temperatureSupported("bedrock", "qwen.qwen3-32b-v1:0", false)).toBe(true);
  });
  it("returns false for Anthropic models that removed sampling params (Opus 4.7/4.8, Sonnet 5, Fable 5)", () => {
    expect(temperatureSupported("anthropic", "claude-opus-4-7", false)).toBe(false);
    expect(temperatureSupported("anthropic", "claude-opus-4-8", false)).toBe(false);
    expect(temperatureSupported("anthropic", "claude-sonnet-5", false)).toBe(false);
    expect(temperatureSupported("anthropic", "claude-fable-5", false)).toBe(false);
  });
  it("returns false for Bedrock cross-region profiles of those models", () => {
    expect(temperatureSupported("bedrock", "eu.anthropic.claude-opus-4-8", false)).toBe(false);
    expect(temperatureSupported("bedrock", "us.anthropic.claude-sonnet-5", false)).toBe(false);
    expect(temperatureSupported("bedrock", "anthropic.claude-opus-4-7", false)).toBe(false);
  });
  it("still allows temperature on Opus/Sonnet 4.6 and earlier (params not removed)", () => {
    expect(temperatureSupported("anthropic", "claude-opus-4-6", false)).toBe(true);
    expect(temperatureSupported("anthropic", "claude-opus-4-5", false)).toBe(true);
    expect(temperatureSupported("bedrock", "eu.anthropic.claude-sonnet-4-6", false)).toBe(true);
  });
});

describe("estimateTurnCostBreakdown – fast mode", () => {
  // gpt-6.1-terra, published $/1M: input 1, cache read 0.05, output 5; fast is 2×.
  const call = { promptTokens: 10_000, completionTokens: 1_000, cachedInputTokens: 4_000 };
  const standard = (6_000 * 1 + 4_000 * 0.05 + 1_000 * 5) / 1_000_000;

  it("bills a call the provider reports as fast at the catalogued multiple of every rate", () => {
    const cost = estimateCostBreakdown("openai", "gpt-6.1-terra", call.promptTokens, call.completionTokens, call, true);
    expect(cost.total).toBeCloseTo(standard * 2, 12);
    expect(cost.cacheRead).toBeCloseTo((4_000 * 0.05 * 2) / 1_000_000, 12);
  });

  it("prices a fast turn call by call, so a call served at standard speed stays at list price", () => {
    const turn = { promptTokens: 20_000, completionTokens: 2_000, cachedInputTokens: 8_000 };
    const cost = estimateTurnCostBreakdown("anthropic", "claude-opus-5-5", turn, [
      { ...call, fast: true },
      { ...call, fast: false },
    ]);
    const opus = (6_000 * 4 + 4_000 * 0.2 + 1_000 * 20) / 1_000_000;
    expect(cost.total).toBeCloseTo(opus * 2 + opus, 12);
  });

  it("keeps list price for a fast report on a model with no fast multiplier", () => {
    const cost = estimateCostBreakdown("anthropic", "claude-sonnet-5-5", 1_000, 100, undefined, true);
    expect(cost.total).toBeCloseTo((1_000 * 2 + 100 * 10) / 1_000_000, 12);
  });
});

describe("roundUsd", () => {
  it("drops the noise a floating-point sum leaves in a cost", () => {
    expect(roundUsd(0.000012 + 0.00003)).toBe(0.000042);
    expect(String(roundUsd(0.1 + 0.2))).toBe("0.3");
  });

  it("keeps a cost down to the nano-dollar", () => {
    expect(roundUsd(0.000000001)).toBe(0.000000001);
    expect(roundUsd(1.234567891)).toBe(1.234567891);
    expect(roundUsd(0)).toBe(0);
  });
});
