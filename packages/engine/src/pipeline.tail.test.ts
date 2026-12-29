// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Every turn after the history passes its window computes the same fold of its
 * oldest messages until one lands. Each of those turns used to queue its own
 * summary call, paid for and then thrown away by the conditional update, and in
 * a backlog the redundant calls made the queue that produced them longer.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockChat, mockGetSummaryThrough, mockAdvanceSummary, mockEnqueue, mockLogError, mockExtract } = vi.hoisted(() => ({
  mockChat: vi.fn(),
  mockEnqueue: vi.fn(),
  mockExtract: vi.fn(async () => []),
  mockLogError: vi.fn(),
  mockGetSummaryThrough: vi.fn(async (_conversationId: string): Promise<Date | null> => null),
  mockAdvanceSummary: vi.fn(async () => true),
}));

vi.mock("./conversations/title-job.js", () => ({ enqueueConversationTitle: mockEnqueue }));
vi.mock("./utils/create-logger.js", async (original) => ({ ...(await original<typeof import("./utils/create-logger.js")>()), createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: mockLogError }) }));
vi.mock("./ai-gateway/index.js", () => ({ chat: mockChat }));
vi.mock("./conversations/index.js", () => ({
  conversationStore: { getSummaryThrough: mockGetSummaryThrough, advanceSummary: mockAdvanceSummary },
}));
vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: vi.fn(async () => undefined) }));
vi.mock("./memory/index.js", () => ({ extractMemories: mockExtract }));

import { afterResponseTail, type TurnTailOptions } from "./pipeline.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import type { InstanceConfig } from "./instances/config-resolver.js";

const folded = new Date("2026-11-04T10:00:00.000Z");

function tail(conversationId: string, previousThrough: Date | null = null): TurnTailOptions {
  return {
    conversationId,
    instanceId: asInstanceSlug("agent"),
    instanceConfig: { memoryEnabled: false, langsmith: { enabled: false } } as InstanceConfig,
    summaryFold: { conversationRowId: "row-1", messages: [{ role: "user", content: "an old message" }], through: folded, previousThrough },
  };
}

describe("afterResponseTail — the summary fold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSummaryThrough.mockResolvedValue(null);
  });

  it("logs a reply id without the conversation or database error when title enqueue fails", async () => {
    mockEnqueue.mockRejectedValue(new Error("contact +390000"));
    const opts = tail("whatsapp:+390000");
    opts.summaryFold = undefined;
    opts.title = { replyId: "reply-1" };
    afterResponseTail(opts);
    await drainBackgroundTurns(1_000);
    expect(mockLogError).toHaveBeenCalledWith("pipeline", "Failed to queue the title for reply reply-1");
  });

  it("does not log contact-bearing errors from summary or memory work", async () => {
    mockChat.mockRejectedValue(new Error("contact +390000"));
    mockExtract.mockRejectedValueOnce(new Error("contact +390000"));
    const opts = tail("whatsapp:+390000");
    opts.instanceConfig.memoryEnabled = true;
    afterResponseTail(opts);
    await drainBackgroundTurns(1_000);
    expect(mockLogError).toHaveBeenCalledWith("pipeline", "Summary generation failed for agent agent");
    expect(mockLogError).toHaveBeenCalledWith("pipeline", "Memory extraction failed for agent agent");
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain("+390000");
  });

  it("makes one summary call when several turns queue the same fold", async () => {
    let answer!: (value: { text: string }) => void;
    mockChat.mockImplementation(() => new Promise((resolve) => (answer = resolve)));

    afterResponseTail(tail("conv-backlog"));
    await vi.waitFor(() => expect(mockChat).toHaveBeenCalledTimes(1));
    afterResponseTail(tail("conv-backlog"));
    afterResponseTail(tail("conv-backlog"));
    answer({ text: "summary" });
    await drainBackgroundTurns(1_000);

    expect(mockChat).toHaveBeenCalledTimes(1);
    expect(mockAdvanceSummary).toHaveBeenCalledTimes(1);
  });

  it("makes no summary call when the summary has moved since the turn read it", async () => {
    mockGetSummaryThrough.mockResolvedValue(new Date("2026-11-04T09:59:00.000Z"));

    afterResponseTail(tail("conv-moved"));
    await drainBackgroundTurns(1_000);

    expect(mockChat).not.toHaveBeenCalled();
  });

  it("folds again once the previous fold has finished", async () => {
    mockChat.mockResolvedValue({ text: "summary" });

    afterResponseTail(tail("conv-later"));
    await drainBackgroundTurns(1_000);
    mockGetSummaryThrough.mockResolvedValue(folded);
    afterResponseTail(tail("conv-later", folded));
    await drainBackgroundTurns(1_000);

    expect(mockChat).toHaveBeenCalledTimes(2);
  });
});
