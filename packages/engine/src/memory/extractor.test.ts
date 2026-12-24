// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asInstanceSlug } from "../instances/identifiers.js";

const mockChat = vi.fn();
const mockUnreadMessages = vi.fn();
const mockEmbedMany = vi.fn();
const mockResolveEmbeddingContext = vi.fn();
const mockUpsertMemory = vi.fn();

vi.mock("../ai-gateway/index.js", () => ({
  chat: (...args: unknown[]) => mockChat(...args),
}));

vi.mock("../embeddings-gateway/index.js", () => ({
  embed: (...args: unknown[]) => mockEmbedMany(...args),
  embedMany: (...args: unknown[]) => mockEmbedMany(...args),
  resolveEmbeddingContext: (...args: unknown[]) => mockResolveEmbeddingContext(...args),
}));

vi.mock("./memory-store.js", () => ({
  SourceConversationGoneError: class extends Error {},
  upsertMemory: (...args: unknown[]) => mockUpsertMemory(...args),
}));

vi.mock("../conversations/index.js", () => ({
  conversationStore: {
    // The unread messages; these tests give the extraction no earlier context.
    getMessagesToExtract: async (...args: unknown[]) => ({
      context: [],
      fresh: await mockUnreadMessages(...args),
      through: 1,
      memoryThrough: null,
      conversationRowId: "row-1",
    }),
    advanceMemoryThrough: async () => undefined,
  },
}));

import { extractMemories } from "./extractor.js";

// The dedup threshold is the agent's, resolved ONCE per extraction from its
// cached config. Mocked so the suite stays about extraction rather than the lookup.
const agentConfig = vi.hoisted(() => ({
  dedupSimilarityThreshold: 0.8,
  datetime: { timezone: "UTC", locale: "en-US" },
}));
vi.mock("../instances/config-resolver.js", () => ({
  resolveInstanceConfig: async () => agentConfig,
}));

describe("extractMemories", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockResolveEmbeddingContext.mockResolvedValue({
      instanceId: "user-1",
      dimensions: 1024,
      // `providerName` is what the row records — the embedder's own name, not
      // the transport its credentials speak.
      providerName: "openai",
      credentials: { provider: "openai", apiKey: "k" },
    });
  });

  it("loads recent messages, calls LLM, embeds, and upserts results", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "I live in Rome", createdAt: new Date() },
      { role: "assistant", content: "Noted!", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: '[{"content":"The user lives in Rome","category":"fact","importance":8}]',
    });

    mockEmbedMany.mockResolvedValue([[0.1, 0.2, 0.3]]);

    mockUpsertMemory.mockResolvedValue({
      id: "m1",
      content: "The user lives in Rome",
      event: "ADD",
    });

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    expect(mockUnreadMessages).toHaveBeenCalledWith("conv-1", { limit: 15, context: 2 });
    expect(mockChat).toHaveBeenCalledWith(
      expect.objectContaining({
        tier: "fast",
        messages: [{ role: "user", content: expect.stringContaining("I live in Rome") }],
      }),
      { conversationId: "conv-1", instanceId: "user-1", callType: "service", purpose: "memory" },
    );
    expect(mockEmbedMany).toHaveBeenCalledWith(
      ["The user lives in Rome"],
      expect.objectContaining({ dimensions: 1024 }),
    );
    expect(mockUpsertMemory).toHaveBeenCalledWith({
      instanceId: "user-1",
      content: "The user lives in Rome",
      category: "fact",
      importance: 8,
      sourceConversationRowId: "row-1",
      embedding: [0.1, 0.2, 0.3],
      dimensions: 1024,
      provider: "openai",
      // The agent's resolved threshold, from its cached config. The store's own
      // fallback is for the two callers that have no agent config to resolve from.
      dedupSimilarityThreshold: 0.8,
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      id: "m1",
      content: "The user lives in Rome",
      event: "ADD",
    });
  });

  it("passes langsmith config to chat when provided", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "Test message", createdAt: new Date() },
    ]);
    mockChat.mockResolvedValue({ text: "[]" });

    await extractMemories("conv-1", asInstanceSlug("user-1"), undefined, undefined, { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null });

    expect(mockChat).toHaveBeenCalledWith(
      expect.objectContaining({
        langsmith: { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null },
      }),
      expect.objectContaining({ callType: "service" }),
    );
  });

  it("returns early when no messages found", async () => {
    mockUnreadMessages.mockResolvedValue([]);

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    expect(results).toEqual([]);
    expect(mockChat).not.toHaveBeenCalled();
    expect(mockEmbedMany).not.toHaveBeenCalled();
    expect(mockUpsertMemory).not.toHaveBeenCalled();
  });

  it("filters out messages with empty content", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "Hello", createdAt: new Date() },
      { role: "assistant", content: "", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: '[{"content":"The user said hello","category":"general","importance":2}]',
    });

    mockEmbedMany.mockResolvedValue([[0.1, 0.2]]);
    mockUpsertMemory.mockResolvedValue({
      id: "m1",
      content: "The user said hello",
      event: "ADD",
    });

    await extractMemories("conv-1", asInstanceSlug("user-1"));

    // The transcript sent to the LLM should only contain the non-empty message
    const chatCall = mockChat.mock.calls[0];
    const transcript = chatCall[0].messages[0].content as string;
    expect(transcript).toContain("User: Hello");
    expect(transcript).not.toContain("Assistant: ");
  });

  it("returns early when all messages have empty content", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "", createdAt: new Date() },
      { role: "assistant", content: "", createdAt: new Date() },
    ]);

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    expect(results).toEqual([]);
    expect(mockChat).not.toHaveBeenCalled();
  });

  it("handles non-string content gracefully", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: { type: "tool_result" }, createdAt: new Date() },
      { role: "assistant", content: "Reply", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: '[{"content":"The user received a reply","category":"general","importance":3}]',
    });

    mockEmbedMany.mockResolvedValue([[0.4, 0.5]]);
    mockUpsertMemory.mockResolvedValue({
      id: "m1",
      content: "The user received a reply",
      event: "ADD",
    });

    await extractMemories("conv-1", asInstanceSlug("user-1"));

    // Non-string content becomes "" and gets filtered out of the transcript
    const chatCall = mockChat.mock.calls[0];
    const transcript = chatCall[0].messages[0].content as string;
    expect(transcript).toContain("Assistant: Reply");
    expect(transcript).not.toContain("User:");
  });

  it("returns empty when LLM extracts nothing (no summary log)", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "Hi", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: "[]",
    });

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    expect(results).toEqual([]);
    expect(mockEmbedMany).not.toHaveBeenCalled();
    expect(mockUpsertMemory).not.toHaveBeenCalled();

    // No summary log when there are zero facts
    const output = stdoutSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).not.toContain("[MemoryExtractor]");
  });

  it("logs a summary line after extraction", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "I like pizza", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: '[{"content":"The user likes pizza","category":"preference","importance":6}]',
    });

    mockEmbedMany.mockResolvedValue([[0.1, 0.2]]);
    mockUpsertMemory.mockResolvedValue({
      id: "m1",
      content: "The user likes pizza",
      event: "ADD",
    });

    await extractMemories("conv-1", asInstanceSlug("user-1"));

    const output = stdoutSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("1 fact(s)");
    expect(output).toContain("added=1");
    expect(output).toContain("updated=0");
  });

  it("handles invalid JSON from LLM gracefully (returns empty array)", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "Something", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: "This is not valid JSON at all",
    });

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    expect(results).toEqual([]);
    expect(mockEmbedMany).not.toHaveBeenCalled();
    expect(mockUpsertMemory).not.toHaveBeenCalled();
  });

  it("batch-embeds all extracted facts in one call", async () => {
    mockUnreadMessages.mockResolvedValue([
      { role: "user", content: "I live in Rome and I like pasta", createdAt: new Date() },
    ]);

    mockChat.mockResolvedValue({
      text: JSON.stringify([
        { content: "The user lives in Rome", category: "fact", importance: 8 },
        { content: "The user likes pasta", category: "preference", importance: 6 },
      ]),
    });

    mockEmbedMany.mockResolvedValue([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);

    mockUpsertMemory
      .mockResolvedValueOnce({ id: "m1", content: "The user lives in Rome", event: "ADD" })
      .mockResolvedValueOnce({ id: "m2", content: "The user likes pasta", event: "ADD" });

    const results = await extractMemories("conv-1", asInstanceSlug("user-1"));

    // All facts embedded in a single batch call
    expect(mockEmbedMany).toHaveBeenCalledTimes(1);
    expect(mockEmbedMany).toHaveBeenCalledWith(
      ["The user lives in Rome", "The user likes pasta"],
      expect.objectContaining({ dimensions: 1024 }),
    );

    // Each fact upserted with its corresponding embedding
    expect(mockUpsertMemory).toHaveBeenCalledTimes(2);
    expect(mockUpsertMemory).toHaveBeenNthCalledWith(1, expect.objectContaining({
      content: "The user lives in Rome",
      embedding: [0.1, 0.2],
    }));
    expect(mockUpsertMemory).toHaveBeenNthCalledWith(2, expect.objectContaining({
      content: "The user likes pasta",
      embedding: [0.3, 0.4],
    }));

    expect(results).toHaveLength(2);
  });
});

describe("extractMemories — today's date", () => {
  afterEach(() => {
    vi.useRealTimers();
    agentConfig.datetime = { timezone: "UTC", locale: "en-US" };
  });

  it("dates the extraction in the agent's timezone, with a weekday that matches the date", async () => {
    // 23:30 UTC on Monday 2 November is already Tuesday 3 November in Rome.
    vi.useFakeTimers({ now: new Date("2026-11-02T23:30:00.000Z"), toFake: ["Date"] });
    agentConfig.datetime = { timezone: "Europe/Rome", locale: "it-IT" };
    mockUnreadMessages.mockResolvedValue([{ role: "user", content: "see you tomorrow", createdAt: new Date() }]);
    mockChat.mockResolvedValue({ text: "[]" });

    await extractMemories("conv-1", asInstanceSlug("user-1"));

    const [{ system }] = mockChat.mock.calls[0] as [{ system: string }];
    expect(system).toContain("TODAY'S DATE: 2026-11-03 (Tuesday)");
  });
});

describe("extractMemories unparseable reply logging", () => {
  const original = process.env.LOG_LEVEL;
  afterEach(() => {
    if (original === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = original;
    vi.restoreAllMocks();
  });

  async function outputAt(level: string): Promise<string> {
    vi.resetModules();
    process.env.LOG_LEVEL = level;
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    mockResolveEmbeddingContext.mockResolvedValue({});
    mockUnreadMessages.mockResolvedValue([{ role: "user", content: "x", createdAt: new Date() }]);
    mockChat.mockResolvedValue({ text: "SECRET-CONVERSATION-ECHO not json" });
    const { extractMemories: fresh } = await import("./extractor.js");
    await fresh("conv-1", asInstanceSlug("user-1"));
    return [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("\n");
  }

  it("does not print the model reply at info", async () => {
    const o = await outputAt("info");
    expect(o).toContain("Failed to parse");
    expect(o).not.toContain("SECRET-CONVERSATION-ECHO");
  });

  it("prints the model reply at debug", async () => {
    expect(await outputAt("debug")).toContain("SECRET-CONVERSATION-ECHO");
  });
});
