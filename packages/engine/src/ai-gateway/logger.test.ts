// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AILogger, aiLogs, classifyProviderError } from "./logger.js";
import type { AILogEntry } from "./types.js";
import { asInstanceUuid } from "../instances/identifiers.js";

const agentId = asInstanceUuid("fd0ca410-01b4-40c4-86a8-9778eece1327");

function makeEntry(overrides: Partial<AILogEntry> = {}): AILogEntry {
  return {
    agentId,
    provider: "openai",
    model: "gpt-4o",
    tier: "standard",
    thinking: false,
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    estimatedCostUsd: 0.0075,
    durationMs: 500,
    reasoningChars: 0,
    stepCount: 0,
    callType: "conversation",
    ...overrides,
  };
}

describe("AILogger", () => {
  let logger: AILogger;

  beforeEach(() => {
    vi.useFakeTimers();
    logger = new AILogger();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("createEntry", () => {
    it("returns a properly structured entry with default callType", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o", "standard", false,
        100, 50, 150, 0.0075, 500,
        42, 3, // reasoningChars, stepCount
        "conv-1", agentId,
      );
      expect(entry).toEqual({
        provider: "openai",
        model: "gpt-4o",
        tier: "standard",
        thinking: false,
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        estimatedCostUsd: 0.0075,
        durationMs: 500,
        reasoningChars: 42,
        stepCount: 3,
        conversationId: "conv-1",
        agentId,
        callType: "conversation",
        // Defaults: an entry built without an explicit outcome describes a call
        // that RETURNED. Every row written before the column existed means the
        // same thing, which is why the DB default matches.
        outcome: "ok",
        errorKind: null,
      });
    });

    it("defaults cache token counts to 0 when omitted", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o", "standard", false,
        100, 50, 150, 0.0075, 500,
        0, 0,
      );
      expect(entry.cachedInputTokens).toBe(0);
      expect(entry.cacheCreationInputTokens).toBe(0);
    });

    it("records cache read/write token counts when supplied", () => {
      const entry = logger.createEntry(
        "anthropic", "claude-sonnet-4-6", "standard", false,
        1000, 200, 1200, 0.001, 800,
        0, 1,
        "conv-1", agentId, "conversation",
        750, 120,
      );
      expect(entry.cachedInputTokens).toBe(750);
      expect(entry.cacheCreationInputTokens).toBe(120);
    });

    it("clamps non-finite cache token counts to 0", () => {
      const entry = logger.createEntry(
        "anthropic", "claude-sonnet-4-6", "standard", false,
        1000, 200, 1200, 0.001, 800,
        0, 0,
        undefined, undefined, undefined,
        Number.NaN, Number.POSITIVE_INFINITY,
      );
      expect(entry.cachedInputTokens).toBe(0);
      expect(entry.cacheCreationInputTokens).toBe(0);
    });

    it("allows optional conversationId and agentId", () => {
      const entry = logger.createEntry(
        "anthropic", "claude-sonnet-4-5-20250929", "standard", true,
        200, 100, 300, 0.015, 1000,
        500, 5,
      );
      expect(entry.conversationId).toBeUndefined();
      expect(entry.agentId).toBeUndefined();
      expect(entry.callType).toBe("conversation");
      expect(entry.reasoningChars).toBe(500);
      expect(entry.stepCount).toBe(5);
    });

    it("accepts explicit callType 'service'", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o-mini", "fast", false,
        50, 20, 70, 0.001, 200,
        0, 0,
        "conv-1", agentId, "service",
      );
      expect(entry.callType).toBe("service");
    });

    it("clamps non-finite reasoningChars and stepCount to 0", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o", "fast", false,
        10, 10, 20, 0.001, 100,
        Number.NaN, Number.POSITIVE_INFINITY,
      );
      expect(entry.reasoningChars).toBe(0);
      expect(entry.stepCount).toBe(0);
    });
  });

  describe("log and buffer", () => {
    it("adds entry to buffer", () => {
      const mockDb = { insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }) };
      logger.initialize(mockDb);

      logger.log(makeEntry());
      // Buffer has 1 entry, not yet flushed (threshold is 10)
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it("stamps each entry with the time it was logged, not the time of the write", async () => {
      const valuesFn = vi.fn().mockResolvedValue(undefined);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);
      vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));

      logger.log(makeEntry());
      vi.setSystemTime(new Date("2026-01-01T12:00:04Z"));
      await logger.flush();

      expect(valuesFn).toHaveBeenCalledWith([expect.objectContaining({ createdAt: new Date("2026-01-01T12:00:00Z") })]);
    });

    it("auto-flushes when buffer reaches 10 entries", async () => {
      const valuesFn = vi.fn().mockResolvedValue(undefined);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);

      for (let i = 0; i < 10; i++) {
        logger.log(makeEntry({ promptTokens: i }));
      }

      // flush() is called fire-and-forget when 10th entry is added;
      // wait for microtasks to settle
      await vi.advanceTimersByTimeAsync(0);
      expect(mockDb.insert).toHaveBeenCalledWith(aiLogs);
      expect(valuesFn).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ promptTokens: 0 })]),
      );
    });
  });

  describe("flush", () => {
    it("does nothing when buffer is empty", async () => {
      const mockDb = { insert: vi.fn() };
      logger.initialize(mockDb);

      await logger.flush();
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it("keeps the entries until a database is set, then writes them", async () => {
      logger.log(makeEntry({ model: "before-db" }));
      await logger.flush();

      const valuesFn = vi.fn().mockResolvedValue(undefined);
      logger.initialize({ insert: vi.fn().mockReturnValue({ values: valuesFn }) });
      await logger.flush();

      expect(valuesFn).toHaveBeenCalledWith([expect.objectContaining({ model: "before-db" })]);
    });

    it("inserts entries into database", async () => {
      const valuesFn = vi.fn().mockResolvedValue(undefined);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);

      logger.log(makeEntry({ model: "gpt-4o-mini" }));
      await logger.flush();

      expect(mockDb.insert).toHaveBeenCalledWith(aiLogs);
      expect(valuesFn).toHaveBeenCalledWith([expect.objectContaining({ model: "gpt-4o-mini" })]);
    });

    it("re-adds entries to buffer on db error", async () => {
      const valuesFn = vi.fn().mockRejectedValue(new Error("DB connection lost"));
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);

      logger.log(makeEntry());
      await logger.flush();

      // Entry should be re-added; next flush attempt will retry
      const valuesFn2 = vi.fn().mockResolvedValue(undefined);
      mockDb.insert.mockReturnValue({ values: valuesFn2 });
      await logger.flush();
      expect(valuesFn2).toHaveBeenCalledWith([expect.objectContaining({ provider: "openai" })]);
    });

    it("caps buffer at MAX_BUFFER_SIZE (1000) on repeated failures", async () => {
      // Every insert stays pending until the database "fails" all at once, so
      // the failed entries come back together and overflow the cap. (The old
      // version flushed while auto-flushes were still in flight, recovered four
      // entries, and passed only because its assertion sat inside an `if`.)
      let failAll!: (err: Error) => void;
      const down = new Promise<never>((_, reject) => { failAll = reject; });
      down.catch(() => {});
      const valuesFn = vi.fn(() => down);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      for (let i = 0; i < 1010; i++) logger.log(makeEntry({ promptTokens: i }));
      failAll(new Error("DB down"));
      // Fake timers are on; let the rejected batch and its row-by-row retry settle.
      for (let i = 0; i < 200; i++) await Promise.resolve();

      const valuesFn2 = vi.fn().mockResolvedValue(undefined);
      mockDb.insert.mockReturnValue({ values: valuesFn2 });
      await logger.flush();

      expect(valuesFn2).toHaveBeenCalledOnce();
      expect((valuesFn2.mock.calls[0][0] as AILogEntry[]).length).toBe(1000);
    });
  });

  describe("overflow", () => {
    it("drops the oldest entries, keeping the newest, when the buffer overflows", async () => {
      const mockDb = { insert: vi.fn().mockReturnValue({ values: vi.fn().mockRejectedValue(new Error("DB down")) }) };
      logger.initialize(mockDb);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      // Seed the shared queue's buffer directly: pushing would flush at every tenth row.
      (logger as unknown as { queue: { buffer: AILogEntry[] } }).queue.buffer = Array.from(
        { length: 1005 },
        (_, i) => makeEntry({ promptTokens: i }),
      );

      await logger.flush();

      const valuesFn2 = vi.fn().mockResolvedValue(undefined);
      mockDb.insert.mockReturnValue({ values: valuesFn2 });
      await logger.flush();
      const kept = valuesFn2.mock.calls[0][0] as AILogEntry[];
      expect(kept).toHaveLength(1000);
      expect(kept[0].promptTokens).toBe(5);
      expect(kept[999].promptTokens).toBe(1004);
    });
  });

  describe("shutdown", () => {
    it("clears interval and performs final flush", async () => {
      const valuesFn = vi.fn().mockResolvedValue(undefined);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);

      logger.log(makeEntry());
      await logger.shutdown();

      expect(valuesFn).toHaveBeenCalledWith([expect.objectContaining({ provider: "openai" })]);
    });

    it("does not throw when no interval was set", async () => {
      // No initialize called
      await expect(logger.shutdown()).resolves.toBeUndefined();
    });
  });

  describe("periodic flush", () => {
    it("flushes every 5 seconds via interval", async () => {
      const valuesFn = vi.fn().mockResolvedValue(undefined);
      const mockDb = { insert: vi.fn().mockReturnValue({ values: valuesFn }) };
      logger.initialize(mockDb);

      logger.log(makeEntry());
      expect(valuesFn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5000);
      expect(valuesFn).toHaveBeenCalled();
    });
  });

  describe("outcome", () => {
    it("defaults to a returned call, with no error class", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o", "standard", false,
        100, 50, 150, 0.0075, 500, 0, 0,
      );
      expect(entry.outcome).toBe("ok");
      expect(entry.errorKind).toBeNull();
    });

    it("carries the failure class when one is given", () => {
      const entry = logger.createEntry(
        "openai", "gpt-4o", "standard", false,
        0, 0, 0, 0, 120, 0, 0,
        undefined, undefined, undefined, 0, 0,
        "error", "rate_limit",
      );
      expect(entry.outcome).toBe("error");
      expect(entry.errorKind).toBe("rate_limit");
    });
  });

  describe("classifyProviderError", () => {
    const withStatus = (statusCode: number) => Object.assign(new Error("boom"), { statusCode });

    it.each([
      [401, "auth"],
      [403, "auth"],
      [429, "rate_limit"],
      [400, "bad_request"],
      [503, "overloaded"],
      [529, "overloaded"],
    ])("maps HTTP %i to %s", (status, kind) => {
      expect(classifyProviderError(withStatus(status))).toBe(kind);
    });

    it("maps a TimeoutError (what AbortSignal.timeout rejects with) to timeout", () => {
      expect(classifyProviderError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe("timeout");
    });

    it("falls back to `unknown` rather than leaking an unrecognised shape", () => {
      // The message can quote the request, and the request is the prompt — an
      // unrecognised error must not put it in the database.
      expect(classifyProviderError(new Error("Prompt was: my secret question"))).toBe("unknown");
      expect(classifyProviderError(withStatus(418))).toBe("unknown");
      expect(classifyProviderError(null)).toBe("unknown");
      expect(classifyProviderError(undefined)).toBe("unknown");
      expect(classifyProviderError("a bare string")).toBe("unknown");
    });
  });

});
