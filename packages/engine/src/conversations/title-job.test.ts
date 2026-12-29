// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The conversation title runs as a job that names the saved exchange; the job
 * reads its text when it runs. A job that runs late or twice must not write
 * over a title, nor title a conversation that was deleted meanwhile.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockStore, mockTitle } = vi.hoisted(() => ({
  mockStore: { getTitle: vi.fn(), getRowId: vi.fn(), getMessagesById: vi.fn() },
  mockTitle: vi.fn(async () => undefined),
}));

vi.mock("./index.js", () => ({ conversationStore: mockStore }));
vi.mock("../utils/title-generator.js", () => ({ generateConversationTitle: mockTitle }));
vi.mock("../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ provider: "openai", apiKeys: { openai: "k" }, langsmith: { enabled: false } })),
}));

import { CONVERSATION_TITLE_JOB, enqueueConversationTitle, type ConversationTitleJob } from "./title-job.js";
import { jobKind } from "../background/jobs.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";

const run = (job: ConversationTitleJob) => jobKind(CONVERSATION_TITLE_JOB)!.run(job, { signal: new AbortController().signal });

const exchange = [
  { id: "u1", role: "user", content: "look", metadata: { attachmentKinds: ["image"] }, attachments: null },
  { id: "r1", role: "assistant", content: "A red bike", metadata: null, attachments: null },
];

describe("conversation.title job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.getTitle.mockResolvedValue(null);
    mockStore.getRowId.mockResolvedValue("row-1");
    mockStore.getMessagesById.mockResolvedValue(exchange);
  });

  it("titles the conversation the messages were read from, not one that takes its address right after", async () => {
    mockStore.getMessagesById.mockImplementation(async () => {
      mockStore.getRowId.mockResolvedValue("row-after-reset");
      return exchange;
    });

    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });

    expect(mockTitle).toHaveBeenCalledWith(expect.objectContaining({ conversationRowId: "row-1" }));
  });

  it("titles the conversation from the saved exchange, attachments named", async () => {
    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });

    expect(mockStore.getMessagesById).toHaveBeenCalledWith("c1", ["r1", "u1"]);
    expect(mockTitle).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "c1", provider: "openai", content: "User: look [attached: image]\nAssistant: A red bike" }),
    );
  });

  it("reads only the opening of a long exchange, whole characters, attachments still named", async () => {
    mockStore.getMessagesById.mockResolvedValue([
      { ...exchange[0], content: `${"a".repeat(1_999)}🚲 end of the message` },
      { ...exchange[1], content: `${"b".repeat(2_000)} end of the reply` },
    ]);

    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });

    expect(mockTitle).toHaveBeenCalledWith(
      expect.objectContaining({ content: `User: ${"a".repeat(1_999)} [attached: image]\nAssistant: ${"b".repeat(2_000)}` }),
    );
  });

  it("draws a turn the engine started from its label and the start of the reply", async () => {
    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userLine: "Webhook trigger: order", replyChars: 5, context: "hint" });

    expect(mockTitle).toHaveBeenCalledWith(expect.objectContaining({ content: "Webhook trigger: order\nAssistant: A red", context: "hint" }));
  });

  it("writes nothing over a title the conversation has by now", async () => {
    mockStore.getTitle.mockResolvedValue("🚲 Bike");

    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });

    expect(mockStore.getMessagesById).not.toHaveBeenCalled();
    expect(mockTitle).not.toHaveBeenCalled();
  });

  it("titles nothing once the conversation's messages are gone", async () => {
    mockStore.getMessagesById.mockResolvedValue([exchange[1]]);

    await run({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });

    expect(mockTitle).not.toHaveBeenCalled();
  });

  it("does not log the phone-bearing conversation id when messages are missing", async () => {
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      mockStore.getMessagesById.mockResolvedValue([]);
      await run({ conversationId: "shop:whatsapp:+390123456789", instanceId: "shop", replyId: "reply-uuid" });
      const logs = JSON.stringify(output.mock.calls);
      expect(logs).toContain("reply-uuid");
      expect(logs).not.toContain("+390123456789");
    } finally {
      output.mockRestore();
    }
  });

  it("queues nothing for a conversation that already has a title", async () => {
    mockStore.getTitle.mockResolvedValue("🚲 Bike");

    await enqueueConversationTitle({ conversationId: "c1", instanceId: "shop", replyId: "r1" });
    await drainBackgroundTurns(1_000);

    expect(mockStore.getTitle).toHaveBeenCalledOnce();
    expect(mockTitle).not.toHaveBeenCalled();
  });

  it("queues a job for an untitled conversation and fails it when the model call fails", async () => {
    mockTitle.mockRejectedValueOnce(new Error("provider down"));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await enqueueConversationTitle({ conversationId: "c1", instanceId: "shop", replyId: "r1", userMessageId: "u1" });
    expect(await drainBackgroundTurns(1_000)).toEqual({ pending: 0 });

    expect(mockTitle).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(process.stderr.write).mock.calls)).toContain("conversation.title job failed");
  });
});
