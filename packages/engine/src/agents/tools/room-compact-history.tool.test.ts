// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect, it, vi } from "vitest";

const { getMessages, replace, chat } = vi.hoisted(() => ({ getMessages: vi.fn(), replace: vi.fn(), chat: vi.fn() }));
vi.mock("../../conversations/index.js", () => ({ conversationStore: { getMessages, replaceOldestMessages: replace } }));
vi.mock("../../ai-gateway/index.js", () => ({ chat }));
vi.mock("../../instances/config-resolver.js", () => ({ resolveInstanceConfig: async () => ({}) }));
vi.mock("../../instances/resolve-instance-id.js", () => ({ resolveInstanceId: async () => "uuid" }));
vi.mock("../../room/room.store.js", () => ({ getRoomByInstanceId: async () => ({ conversationId: "room" }) }));

import tool from "./room-compact-history.tool.js";

it("does not equip compaction with the room harness", () => {
  expect(tool.harness).toBe(true);
  expect(tool.category).not.toBe("room");
});

it("replaces only the rows sent to the summarizer and reports a stale snapshot", async () => {
  getMessages.mockResolvedValue({ messages: [
    { id: "new", role: "user", content: "newest" },
    { id: "two", role: "assistant", content: "second" },
    { id: "one", role: "user", content: "first" },
  ] });
  chat.mockResolvedValue({ text: "summary" });
  replace.mockResolvedValue(false);
  const result = await tool.execute({ keepRecent: 1 }, { instanceId: "agent", conversationId: "room" } as never);
  expect(chat.mock.calls[0]![0].messages[0].content).toBe("Human: first\nAssistant: second");
  expect(replace).toHaveBeenCalledWith("room", ["one", "two"], "summary");
  expect(result).toEqual({ error: "History changed during compaction; try again" });
});

it("does not compact the previous room cycle", async () => {
  getMessages.mockClear();
  replace.mockClear();
  const result = await tool.execute({ keepRecent: 1 }, { instanceId: "agent", conversationId: "current" } as never);
  expect(result).toEqual({ error: "No room conversation to compact" });
  expect(getMessages).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});
