// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it, expect, vi } from "vitest";
import {
  generateWithReplay,
  EMPTY_SPEND,
  addPassSpend,
  type ResponseGeneratedOutcome,
} from "./response-replay.js";
import { ANSWERED } from "../channels/types.js";
import type { CostBreakdown } from "../ai-gateway/types.js";

const clean: ResponseGeneratedOutcome = { summaries: [] };
const wantRegen: ResponseGeneratedOutcome = { summaries: [], regenerate: { reason: "dirty" } };


/** A run's journal, as far as the replay loop uses it. */
const newJournal = () => ({ startPass: vi.fn() });

describe("generateWithReplay", () => {
  it("does not replace or retry a refusal on a replay pass", async () => {
    const evaluate = vi.fn(async () => wantRegen);
    const generate = vi.fn(async (pass: number) => pass === 0
      ? { text: "draft", outcome: { kind: "answered" } as const }
      : { text: "warning", outcome: { kind: "refused", reason: "content_filter" } as const });
    const replay = await generateWithReplay({ generate, evaluate, maxRegenerations: 3, journal: newJournal() });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(replay.result.outcome.kind).toBe("refused");
  });

  it("returns the first result when no hook asks to regenerate", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    const { result, finalText, outcome } = await generateWithReplay({
      generate, evaluate: async () => clean, maxRegenerations: 5, journal: newJournal(),
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledWith(0);
    expect(result.text).toBe("gen0");
    expect(finalText).toBe("gen0");
    expect(outcome).toBe(clean);
  });

  it("regenerates while requested, passing the incremented count", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    const evaluate = vi.fn(async (_t: string, r: number) => (r < 2 ? wantRegen : clean));
    const { result, finalText } = await generateWithReplay({ generate, evaluate, maxRegenerations: 5, journal: newJournal() });
    expect(generate.mock.calls.map((c) => c[0])).toEqual([0, 1, 2]);
    expect(result.text).toBe("gen2");
    expect(finalText).toBe("gen2");
  });

  it("stops at maxRegenerations even if the hook keeps asking", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    const { result } = await generateWithReplay({
      generate, evaluate: async () => wantRegen, maxRegenerations: 2, journal: newJournal(),
    });
    expect(generate).toHaveBeenCalledTimes(3); // initial + 2 replays
    expect(result.text).toBe("gen2");
  });

  it("applies replaceResponse when no regenerate is requested", async () => {
    const generate = vi.fn(async () => ({ text: "raw", outcome: ANSWERED }));
    const { finalText } = await generateWithReplay({
      generate,
      evaluate: async () => ({ summaries: [], replace: { message: "clean" } }),
      maxRegenerations: 5, journal: newJournal(),
    });
    expect(finalText).toBe("clean");
  });

  it("prefers regenerate over replace within the same pass", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    const evaluate = vi.fn(async (_t: string, r: number) =>
      r === 0 ? { summaries: [], regenerate: { reason: "x" }, replace: { message: "ignored" } } : clean,
    );
    const { finalText } = await generateWithReplay({ generate, evaluate, maxRegenerations: 5, journal: newJournal() });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(finalText).toBe("gen1");
  });

  it("delivers the raw last output (not replace) when the cap is hit with regenerate still requested", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    // Every pass asks to regenerate AND offers a replace — on cap exhaustion the replay
    // is denied, so regenerate still "wins" and the raw last text ships, not the replace.
    const { result, finalText } = await generateWithReplay({
      generate,
      evaluate: async () => ({ summaries: [], regenerate: { reason: "x" }, replace: { message: "should-not-ship" } }),
      maxRegenerations: 2, journal: newJournal(),
    });
    expect(result.text).toBe("gen2");
    expect(finalText).toBe("gen2");
  });

  it("does not regenerate when the signal is already aborted", async () => {
    const generate = vi.fn(async (r: number) => ({ text: `gen${r}`, outcome: ANSWERED }));
    const ac = new AbortController();
    ac.abort();
    await generateWithReplay({ generate, evaluate: async () => wantRegen, maxRegenerations: 5, journal: newJournal(), abortSignal: ac.signal });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("addPassSpend", () => {
  const cost = (n: number): CostBreakdown => ({
    input: n, cache: n, cacheRead: n, cacheWrite: n, output: n, total: n,
  });
  const pass = (n: number) => ({
    durationMs: n,
    toolBuildingMs: n,
    usage: { promptTokens: n, completionTokens: n, cachedInputTokens: n, cacheCreationInputTokens: n },
    cost: cost(n),
  });

  it("returns a single pass unchanged from the empty accumulator", () => {
    const spend = addPassSpend(EMPTY_SPEND, pass(3));
    expect(spend).toEqual({
      llmCallMs: 3, toolBuildingMs: 3, promptTokens: 3, completionTokens: 3,
      cachedInputTokens: 3, cacheCreationInputTokens: 3, cost: cost(3),
    });
    expect(EMPTY_SPEND.llmCallMs).toBe(0); // non-mutating
  });

  it("sums spend across passes (tokens, latency, and cost fields)", () => {
    const spend = addPassSpend(addPassSpend(EMPTY_SPEND, pass(2)), pass(5));
    expect(spend).toEqual({
      llmCallMs: 7, toolBuildingMs: 7, promptTokens: 7, completionTokens: 7,
      cachedInputTokens: 7, cacheCreationInputTokens: 7, cost: cost(7),
    });
  });

  it("keeps the accumulated cost when a pass reports no cost", () => {
    const withCost = addPassSpend(EMPTY_SPEND, pass(4));
    const noCost = addPassSpend(withCost, { durationMs: 1, toolBuildingMs: 1, usage: { promptTokens: 1, completionTokens: 1 } });
    expect(noCost.cost).toEqual(cost(4));
    expect(noCost.promptTokens).toBe(5);
    expect(noCost.cachedInputTokens).toBe(4); // undefined cache fields default to 0
  });

  it("sums the 5m cache writes of a replayed turn, and leaves them absent when no pass reported any", () => {
    const withSplit = (n: number, m5: number) => ({ ...pass(n), usage: { ...pass(n).usage, cacheCreation5mInputTokens: m5 } });
    const replayed = addPassSpend(addPassSpend(addPassSpend(EMPTY_SPEND, withSplit(3, 1)), pass(2)), withSplit(4, 2));
    expect(replayed.cacheCreation5mInputTokens).toBe(3);
    expect(addPassSpend(addPassSpend(EMPTY_SPEND, pass(2)), pass(5))).not.toHaveProperty("cacheCreation5mInputTokens");
  });
});

describe("generateWithReplay — one run across its passes", () => {
  it("starts a new pass of the run's journal before each regeneration, and never before the first", async () => {
    const order: string[] = [];
    const journal = { startPass: vi.fn(() => order.push("pass")) };
    let asked = 0;
    await generateWithReplay({
      generate: async (r: number) => {
        order.push(`gen${r}`);
        return { text: `gen${r}`, outcome: ANSWERED };
      },
      evaluate: async () => (asked++ < 2 ? { summaries: [], regenerate: { reason: "again" } } : { summaries: [] }),
      maxRegenerations: 5,
      journal,
    });
    expect(order).toEqual(["gen0", "pass", "gen1", "pass", "gen2"]);
  });
});
