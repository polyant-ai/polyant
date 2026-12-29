// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Room and webhook turns run the same work after the reply as the pipeline.
 * They had their own copy of it, which already ran the title and the memory
 * extraction without the agent's LangSmith tracing, and outside the work that
 * shutdown waits for.
 */

import { describe, expect, it, vi } from "vitest";

const { mockTitle, mockExtract, instanceConfig } = vi.hoisted(() => ({
  mockTitle: vi.fn(),
  mockExtract: vi.fn(async () => []),
  instanceConfig: {
    provider: "openai",
    apiKeys: { openai: "sk-test" },
    memoryEnabled: true,
    langsmith: { enabled: true, apiKey: "ls-key", project: "rooms", region: "us", workspaceId: null },
  },
}));

vi.mock("../utils/title-generator.js", () => ({ generateConversationTitle: mockTitle }));
vi.mock("../instances/config-resolver.js", () => ({ resolveInstanceConfig: vi.fn(async () => instanceConfig) }));
vi.mock("../conversations/index.js", () => ({
  conversationStore: {
    getTitle: vi.fn(async () => null),
    getRowId: vi.fn(async () => "row-1"),
    getMessagesById: vi.fn(async () => [
      { id: "reply-1", role: "assistant", content: "Two leads came in overnight", metadata: null, attachments: null },
    ]),
  },
}));
vi.mock("../memory/index.js", () => ({ extractMemories: mockExtract }));
vi.mock("../memory/extractor.js", () => ({ extractMemories: mockExtract }));

import { postProcessDirectTurn } from "./direct-turn.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import type { InstanceConfig } from "../instances/config-resolver.js";

describe("postProcessDirectTurn", () => {
  it("runs the title and the memory with the agent's tracing, as work shutdown waits for", async () => {
    let finishTitle!: () => void;
    mockTitle.mockImplementationOnce(() => new Promise<void>((resolve) => (finishTitle = resolve)));
    postProcessDirectTurn({
      conversationId: "room:agent:1",
      instanceSlug: asInstanceSlug("agent"),
      instanceConfig: instanceConfig as unknown as InstanceConfig,
      title: { replyId: "reply-1", userLine: "Room cycle", replyChars: 9, context: "This is a room conversation." },
    });

    expect((await drainBackgroundTurns(50)).pending).toBeGreaterThan(0);
    finishTitle();
    expect(await drainBackgroundTurns(1_000)).toEqual({ pending: 0 });
    const tracing = { apiKey: "ls-key", project: "rooms", region: "us", workspaceId: null };
    expect(mockTitle).toHaveBeenCalledWith(
      expect.objectContaining({
        langsmith: tracing,
        content: "Room cycle\nAssistant: Two leads",
        context: "This is a room conversation.",
      }),
    );
    expect(mockExtract).toHaveBeenCalledWith("room:agent:1", "agent", { openai: "sk-test" }, "openai", tracing);
  });
});
