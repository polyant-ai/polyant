// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asInstanceSlug } from "../instances/identifiers.js";

/* ── hoisted mocks ─────────────────────────────────────────────── */

const {
  mockSupervise,
  mockResolveInstanceConfig,
  mockConversationStore,
  mockListAndMarkPendingEvents,
  mockMarkEventsCompleted,
  mockAppendDailyLog,
  mockSetRoomConversationId,
  mockTraceStore,
  mockExtractMemories,
  mockChat,
  mockGenerateTitle,
  mockRunHooks,
  mockChannelManager,
} = vi.hoisted(() => ({
  mockSupervise: vi.fn(),
  mockResolveInstanceConfig: vi.fn(),
  mockConversationStore: {
    ensureConversation: vi.fn(),
    getRecentMessages: vi.fn(),
    appendMessages: vi.fn(),
    getTitle: vi.fn(),
    updateTitle: vi.fn(),
  },
  mockListAndMarkPendingEvents: vi.fn(),
  mockMarkEventsCompleted: vi.fn(),
  mockAppendDailyLog: vi.fn(),
  mockSetRoomConversationId: vi.fn(),
  mockTraceStore: {
    record: vi.fn(),
  },
  mockExtractMemories: vi.fn(),
  mockChat: vi.fn(),
  mockGenerateTitle: vi.fn(),
  mockRunHooks: vi.fn(),
  mockChannelManager: { sendOutbound: vi.fn() },
}));

vi.mock("../utils/title-generator.js", () => ({ generateConversationTitle: mockGenerateTitle }));
vi.mock("../agents/supervisor/index.js", () => ({ supervise: mockSupervise }));
vi.mock("../instances/config-resolver.js", () => ({ resolveInstanceConfig: mockResolveInstanceConfig }));
vi.mock("../conversations/index.js", () => ({ conversationStore: mockConversationStore }));
vi.mock("../webhooks/webhook-backlog.store.js", () => ({
  listAndMarkPendingEventsProcessing: mockListAndMarkPendingEvents,
  markEventsCompleted: mockMarkEventsCompleted,
}));
vi.mock("./activity-log.store.js", () => ({ appendDailyLog: mockAppendDailyLog }));
vi.mock("./room.store.js", () => ({
  setRoomConversationId: mockSetRoomConversationId,
}));
const mockRoomLeaseHeld = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./room-lease-check.js", () => ({ roomLeaseHeld: mockRoomLeaseHeld }));
const mockRoomLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
// The definition lookup answers no rows here: which definitions a cycle reads,
// and how their source type renders a payload, run on Postgres in
// room-engine.integration.test.ts.
vi.mock("../database/client.js", () => ({
  db: { select: () => ({ from: () => ({ innerJoin: () => ({ where: async () => [] }) }) }) },
}));
vi.mock("../database/prepared-read.js", () => ({
  preparedRead: (_name: string, build: () => unknown) => () => ({ execute: () => build() }),
}));
vi.mock("../analytics/trace.store.js", () => ({ traceStore: mockTraceStore }));
vi.mock("../memory/extractor.js", () => ({ extractMemories: mockExtractMemories }));
vi.mock("../ai-gateway/index.js", () => ({ chat: mockChat }));
vi.mock("../utils/create-logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/create-logger.js")>()),
  createLogger: () => mockRoomLog,
}));
vi.mock("../config.js", () => ({
  config: {
    datetime: { locale: "en-US", timezone: "UTC" },
    backgroundJobs: { turnConcurrency: 4, memoryConcurrency: 2 },
  },
}));
vi.mock("../hooks/hook-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/hook-runner.js")>()),
  runHooks: mockRunHooks,
}));
const { MockOutboundSuppressedError } = vi.hoisted(() => ({
  MockOutboundSuppressedError: class OutboundSuppressedError extends Error {},
}));
vi.mock("../channels/channel-manager.js", () => ({
  channelManager: mockChannelManager,
  OutboundSuppressedError: MockOutboundSuppressedError,
}));

// Conversation state buffer: a shared mock instance so we can assert flush was called.
const { mockStateBufferLoad, mockFlush, mockStateBuffer } = vi.hoisted(() => {
  const flush = vi.fn(async () => {});
  const buffer = {
    seedChannel: vi.fn(),
    flush,
    api: () => ({ get: () => undefined, set: () => {}, delete: () => {}, getAll: () => ({}), channel: undefined }),
  };
  return {
    mockStateBufferLoad: vi.fn(async () => buffer),
    mockFlush: flush,
    mockStateBuffer: buffer,
  };
});
vi.mock("../conversations/state.buffer.js", () => ({
  ConversationStateBuffer: Object.assign(
    function () { return mockStateBuffer; },
    { load: mockStateBufferLoad },
  ),
}));

/* ── import under test ─────────────────────────────────────────── */

import { executeRoomCycle } from "./room-engine.js";
import type { RoomConfig } from "./room.store.js";
import { asInstanceUuid } from "../instances/identifiers.js";

/* ── helpers ────────────────────────────────────────────────────── */

const OWNER = "lease-owner-1";
/** The signal of a lease still held. */
const HELD = new AbortController().signal;

/** A message from the Room's contact, queued as an event with no definition. */
function humanEvent(text: string, id = "msg-1") {
  return { id, eventDefinitionId: null, rawPayload: { text }, matchedAt: new Date(), createdAt: new Date() };
}

function makeRoom(overrides: Partial<RoomConfig> = {}): RoomConfig {
  return {
    id: "room-1",
    instanceId: asInstanceUuid("inst-1"),
    enabled: true,
    prompt: "You are a helpful room agent.",
    outboundChannel: "slack",
    outboundTarget: "#general",
    conversationId: expect.stringMatching(/^room:inst-1:\d+$/),
    ...overrides,
  };
}

const INSTANCE_CONFIG = {
  provider: "openai",
  model: "gpt-4o",
  apiKeys: { openai: "sk-test" },
  secrets: {},
  memoryEnabled: false,
  knowledgeEnabled: false,
  langsmith: { enabled: false },
  // The agent's datetime formatting rides on the resolved config now, so the
  // room engine reads it from here instead of from the environment.
  datetime: { timezone: "UTC", locale: "en-US" },
};

/* ── setup ──────────────────────────────────────────────────────── */

beforeEach(() => {
  vi.clearAllMocks();
  mockRoomLeaseHeld.mockResolvedValue(true);
  mockRunHooks.mockResolvedValue([]);
  mockResolveInstanceConfig.mockResolvedValue(INSTANCE_CONFIG);
  mockConversationStore.getRecentMessages.mockResolvedValue([]);
  mockConversationStore.appendMessages.mockResolvedValue(undefined);
  mockConversationStore.ensureConversation.mockResolvedValue(undefined);
  mockConversationStore.getTitle.mockResolvedValue("Existing Title");
  mockConversationStore.updateTitle.mockResolvedValue(undefined);
  mockListAndMarkPendingEvents.mockResolvedValue([]);
  mockAppendDailyLog.mockResolvedValue(undefined);
  mockSetRoomConversationId.mockResolvedValue(true);
  mockExtractMemories.mockResolvedValue(undefined);
  mockChat.mockResolvedValue({ text: "Room Title", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, durationMs: 100 });
  mockSupervise.mockResolvedValue({
    text: "I've processed the events.",
    steps: [],
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
    durationMs: 500,
    toolBuildingMs: 10,
  });
});

/* ── tests ──────────────────────────────────────────────────────── */

describe("executeRoomCycle", () => {
  describe("conversation management", () => {
    it("should create a new conversation for each cycle with timestamped ID", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: { type: "test" }, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockConversationStore.ensureConversation).toHaveBeenCalledWith(
        expect.stringMatching(/^room:inst-1:\d+$/),
        "test-slug",
        expect.objectContaining({ channel: "room", source: "room" }),
      );
    });

    it("should persist conversationId to room after cycle", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSetRoomConversationId).toHaveBeenCalledWith(
        "inst-1",
        expect.stringMatching(/^room:inst-1:\d+$/),
        OWNER,
      );
    });
  });

  describe("halt-and-respond", () => {
    it("halts without calling supervise and sends the canned reply outbound", async () => {
      mockRunHooks.mockResolvedValue([
        {
          hookId: "h", event: "message_received", actionType: "tool", toolName: "gate",
          success: true, durationMs: 1, halt: { message: "closed for maintenance" },
        },
      ]);

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("are you open?")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).not.toHaveBeenCalled();
      expect(mockChannelManager.sendOutbound).toHaveBeenCalledWith(
        "test-slug", "slack", "#general", "closed for maintenance", expect.objectContaining({ throwOnSuppressed: true }),
      );
      expect(mockConversationStore.appendMessages).toHaveBeenCalledWith(
        expect.any(String),
        [expect.objectContaining({ role: "assistant", content: "closed for maintenance" })],
      );
    });
  });

  describe("a lost lease", () => {
    const haltOn = (message: string) =>
      mockRunHooks.mockResolvedValue([
        { hookId: "h", event: "message_received", actionType: "tool", toolName: "gate", success: true, durationMs: 1, halt: { message } },
      ]);

    it("completes the events before it sends the halt reply", async () => {
      const order: string[] = [];
      haltOn("closed");
      mockChannelManager.sendOutbound.mockImplementationOnce(async () => { order.push("send"); });
      mockMarkEventsCompleted.mockImplementationOnce(async () => { order.push("complete"); });
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(order).toEqual(["complete", "send"]);
    });

    it("sends again a halt reply that left nothing while the channel was away, without running the hooks again", async () => {
      vi.useFakeTimers();
      try {
        haltOn("closed");
        // The adapter is absent (a channel restart): the send throws before calling it.
        mockChannelManager.sendOutbound.mockRejectedValueOnce(new Error("no adapter for slack"));
        mockChannelManager.sendOutbound.mockResolvedValueOnce(undefined);
        mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

        const cycle = executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);
        await vi.runAllTimersAsync();
        await cycle;

        expect(mockChannelManager.sendOutbound).toHaveBeenCalledTimes(2);
        expect(mockChannelManager.sendOutbound.mock.calls[1][3]).toBe("closed");
        expect(mockRunHooks).toHaveBeenCalledTimes(1);
        expect(mockMarkEventsCompleted).toHaveBeenCalledTimes(1);
        expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["msg-1"], "closed", "inst-1", OWNER);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends no halt reply once the database gave the Room to another cycle, though the local signal is still live", async () => {
      haltOn("closed");
      mockRoomLeaseHeld.mockResolvedValue(false);
      const adapter = vi.fn();
      mockChannelManager.sendOutbound.mockImplementationOnce(
        async (_slug: string, _ch: string, _to: string, text: string, opts: { beforeSend?: () => Promise<void> }) => {
          await opts.beforeSend?.();
          adapter(text);
        },
      );
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(adapter).not.toHaveBeenCalled();
      expect(mockChannelManager.sendOutbound).toHaveBeenCalledTimes(1);
    });

    it("stops sending again once the cycle's lease is lost", async () => {
      vi.useFakeTimers();
      try {
        const lease = new AbortController();
        haltOn("closed");
        mockChannelManager.sendOutbound.mockImplementationOnce(async () => {
          lease.abort(new Error("lease lost"));
          throw new Error("no adapter for slack");
        });
        mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

        const cycle = executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal);
        const settled = expect(cycle).rejects.toThrow("lease lost");
        await vi.runAllTimersAsync();
        await settled;

        expect(mockChannelManager.sendOutbound).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    type SendOpts = { beforeSend?: () => Promise<void>; attempt?: (chunk: unknown) => Promise<void> };

    it("a halt reply cut after its first chunk is not sent again: its events are completed", async () => {
      haltOn("closed for the holidays");
      mockChannelManager.sendOutbound.mockImplementationOnce(
        async (_slug: string, _ch: string, _to: string, _text: string, opts: SendOpts) => {
          await opts.beforeSend?.();
          await opts.attempt?.({ index: 0 });
          await opts.attempt?.({ index: 1 });
          throw new Error("chunk 2 failed");
        },
      );
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

      await executeRoomCycle(makeRoom({ outboundChannel: "telegram", outboundTarget: "42" }), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockChannelManager.sendOutbound).toHaveBeenCalledTimes(1);
      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["msg-1"], "closed for the holidays", "inst-1", OWNER);
    });

    it("a halt reply refused before its first chunk is sent again, and dropped after its last attempt", async () => {
      vi.useFakeTimers();
      try {
        haltOn("closed");
        mockChannelManager.sendOutbound.mockImplementation(
          async (_slug: string, _ch: string, _to: string, _text: string, opts: SendOpts) => {
            await opts.beforeSend?.();
            throw new Error("bot blocked before anything left");
          },
        );
        mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

        const cycle = executeRoomCycle(makeRoom({ outboundChannel: "telegram", outboundTarget: "42" }), asInstanceSlug("test-slug"), OWNER, HELD);
        await vi.runAllTimersAsync();
        await cycle;

        expect(mockChannelManager.sendOutbound).toHaveBeenCalledTimes(4);
        expect(mockRunHooks).toHaveBeenCalledTimes(1);
        expect(mockMarkEventsCompleted).toHaveBeenCalledTimes(1);
      } finally {
        mockChannelManager.sendOutbound.mockReset();
        vi.useRealTimers();
      }
    });

    it("a halt reply suppressed because the contact opted out completes its events", async () => {
      haltOn("closed");
      mockChannelManager.sendOutbound.mockRejectedValueOnce(new MockOutboundSuppressedError("opted out"));
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

      await executeRoomCycle(makeRoom({ outboundChannel: "telegram", outboundTarget: "42" }), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["msg-1"], "closed", "inst-1", OWNER);
    });

    it("a halt reply whose single call failed once made is uncertain: its events are completed", async () => {
      haltOn("closed");
      mockChannelManager.sendOutbound.mockImplementationOnce(
        async (_slug: string, _ch: string, _to: string, _text: string, opts: SendOpts) => {
          await opts.beforeSend?.();
          throw new Error("timeout");
        },
      );
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("open?")]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["msg-1"], "closed", "inst-1", OWNER);
    });

    it("lost while the activity log is written: no trace is recorded after it", async () => {
      const lease = new AbortController();
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hi")]);
      mockAppendDailyLog.mockImplementationOnce(async () => { lease.abort(new Error("lease lost")); });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockTraceStore.record).not.toHaveBeenCalled();
    });

    it("hands the cycle's signal to the hooks", async () => {
      const lease = new AbortController();
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hi")]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal);

      expect(mockRunHooks).toHaveBeenCalledWith("message_received", expect.anything(), expect.objectContaining({ abortSignal: lease.signal }));
      expect(mockRunHooks).toHaveBeenCalledWith("response_generated", expect.anything(), expect.objectContaining({ abortSignal: lease.signal }));
    });

    it("lost right after the claim: the cycle creates no conversation", async () => {
      const lease = new AbortController();
      mockListAndMarkPendingEvents.mockImplementationOnce(async () => {
        lease.abort(new Error("lease lost"));
        return [humanEvent("hi")];
      });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockConversationStore.ensureConversation).not.toHaveBeenCalled();
    });

    it("lost while the reply is saved: nothing is written after it, the active conversation least of all", async () => {
      const lease = new AbortController();
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hi")]);
      mockConversationStore.appendMessages.mockImplementation(async (_id: string, msgs: Array<{ role: string }>) => {
        if (msgs[0]?.role === "assistant") lease.abort(new Error("lease lost"));
      });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockSetRoomConversationId).not.toHaveBeenCalled();
      expect(mockConversationStore.updateTitle).not.toHaveBeenCalled();
      expect(mockAppendDailyLog).not.toHaveBeenCalled();
    });

    it("writes nothing after the active conversation is refused because the lease was taken", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hi")]);
      mockSetRoomConversationId.mockResolvedValueOnce(false);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSetRoomConversationId).toHaveBeenCalledWith("inst-1", expect.any(String), OWNER);
      expect(mockAppendDailyLog).not.toHaveBeenCalled();
    });

    it("writes no error to the activity log once the lease is lost while the failed events are completed", async () => {
      const lease = new AbortController();
      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hi")]);
      mockSupervise.mockRejectedValueOnce(new Error("model down"));
      mockMarkEventsCompleted.mockImplementationOnce(async () => { lease.abort(new Error("lease lost")); });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockAppendDailyLog).not.toHaveBeenCalled();
    });
  });

  describe("response_generated replace", () => {
    it("applies a post-LLM response replacement with hook provenance (not a halt)", async () => {
      // message_received returns nothing (no halt); response_generated replaces.
      mockRunHooks.mockImplementation(async (event: string) => {
        if (event === "response_generated") {
          return [
            {
              hookId: "h", event: "response_generated", actionType: "tool", toolName: "rewrite",
              success: true, durationMs: 1, replaceResponse: { message: "REPLACED" },
            },
          ];
        }
        return [];
      });

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hello")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      // Post-LLM: supervise WAS called (not short-circuited by a halt).
      expect(mockSupervise).toHaveBeenCalledTimes(1);
      // response_generated ran with the LLM's text on the payload.
      expect(mockRunHooks).toHaveBeenCalledWith(
        "response_generated",
        expect.objectContaining({ response: { text: "I've processed the events.", regenerationCount: 0 } }),
        expect.anything(),
      );
      // Persisted assistant reply is the replacement, badged with provenance.
      const appendCalls = mockConversationStore.appendMessages.mock.calls;
      const assistantCall = appendCalls.find(
        ([, msgs]) => Array.isArray(msgs) && msgs[0]?.role === "assistant",
      );
      expect(assistantCall![1][0].content).toBe("REPLACED");
      expect(assistantCall![1][0].metadata).toEqual({ source: "hook", hookName: "rewrite" });
      // State buffer committed after the post-LLM hook ran.
      expect(mockFlush).toHaveBeenCalledTimes(1);
    });
  });

  /*
    The turn's safety order, pinned as one sequence: the pre-LLM hook can stop the
    turn before the model is called, the post-LLM hook sees the model's text before
    anything is committed, and state is flushed only after both have run.
  */
  describe("turn order", () => {
    const order: string[] = [];
    const record = (label: string) => () => {
      order.push(label);
    };

    beforeEach(() => {
      order.length = 0;
      mockFlush.mockImplementation(async () => record("flush")());
      mockSupervise.mockImplementation(async () => {
        order.push("supervise");
        return { text: "model text", steps: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, durationMs: 1, toolBuildingMs: 1 };
      });
      mockConversationStore.appendMessages.mockImplementation(async (_id: string, msgs: Array<{ role: string }>) => {
        order.push(`append:${msgs[0]?.role}`);
      });
      mockChannelManager.sendOutbound.mockImplementation(async () => record("send")());
    });

    afterEach(() => {
      mockFlush.mockImplementation(async () => {});
      mockChannelManager.sendOutbound.mockReset();
    });

    it("runs message_received, supervise, response_generated, flush, then persists the reply", async () => {
      mockRunHooks.mockImplementation(async (event: string) => {
        order.push(`hook:${event}`);
        return [];
      });

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hello")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(order).toEqual([
        "append:user",
        "hook:message_received",
        "supervise",
        "hook:response_generated",
        "flush",
        "append:assistant",
      ]);
    });

    it("on a halt skips supervise and response_generated, flushes, sends, then persists the reply", async () => {
      mockRunHooks.mockImplementation(async (event: string) => {
        order.push(`hook:${event}`);
        return [
          {
            hookId: "h", event, actionType: "tool", toolName: "gate",
            success: true, durationMs: 1, halt: { message: "closed" },
          },
        ];
      });

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("hello")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(order).toEqual(["append:user", "hook:message_received", "flush", "send", "append:assistant"]);
    });
  });

  describe("control returns this engine cannot honor", () => {
    it("warns, naming the hook, when a hook asks to regenerate the turn", async () => {
      // The hook is accepted, executed and logged successful; the room engine is
      // supervise-direct, so the control return goes nowhere (#379).
      mockRunHooks.mockResolvedValue([
        {
          hookId: "h", event: "response_generated", actionType: "function", toolName: "requireTool",
          success: true, durationMs: 1, regenerate: { reason: "tool not called" },
        },
      ]);
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);
      mockRoomLog.warn.mockClear();

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const warned = mockRoomLog.warn.mock.calls.map((c) => String(c[1]));
      expect(warned.some((m) => m.includes("requireTool") && m.includes("regenerate") && m.includes("room"))).toBe(true);
    });
  });

  describe("early exit conditions", () => {
    it("should return early (no-op) when no pending events and no human message", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).not.toHaveBeenCalled();
      expect(mockConversationStore.appendMessages).not.toHaveBeenCalled();
      expect(mockAppendDailyLog).not.toHaveBeenCalled();
    });

    it("leaves no empty conversation and reads no configuration when it claims nothing", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockConversationStore.ensureConversation).not.toHaveBeenCalled();
      expect(mockResolveInstanceConfig).not.toHaveBeenCalled();
      expect(mockListAndMarkPendingEvents).toHaveBeenCalledWith("inst-1", OWNER);
    });

    it("completes the events it claimed in the name of its lease owner", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["evt-1"], expect.any(String), "inst-1", OWNER);
    });

    it("completes its events even when persisting the reply fails, so no later cycle repeats the turn", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);
      mockConversationStore.appendMessages.mockImplementation(async (_id: string, msgs: Array<{ role: string }>) => {
        if (msgs[0]?.role === "assistant") throw new Error("database unavailable");
      });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD)).rejects.toThrow("database unavailable");

      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["evt-1"], expect.any(String), "inst-1", OWNER);
    });

    it("a cycle whose lease is lost during the model call hands the signal to the model and writes nothing more", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);
      const lease = new AbortController();
      mockSupervise.mockImplementation(async (input: { abortSignal?: AbortSignal }) => {
        lease.abort(new Error("lease lost"));
        throw input.abortSignal?.reason ?? new Error("the model call never saw the lease's signal");
      });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockSupervise).toHaveBeenCalledWith(expect.objectContaining({ abortSignal: lease.signal }));
      // The events stay claimed until the requeue hands them to the cycle now holding the Room.
      expect(mockMarkEventsCompleted).not.toHaveBeenCalled();
      expect(mockAppendDailyLog).not.toHaveBeenCalled();
    });

    it("a cycle whose lease is lost after the model replied completes its events under the owner fence and writes nothing else", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);
      const lease = new AbortController();
      mockSupervise.mockImplementation(async () => {
        lease.abort(new Error("lease lost"));
        return { text: "done", steps: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, durationMs: 1, toolBuildingMs: 0 };
      });

      await expect(executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, lease.signal)).rejects.toThrow("lease lost");

      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["evt-1"], "done", "inst-1", OWNER);
      const replies = (mockConversationStore.appendMessages.mock.calls as Array<[string, Array<{ role: string }>]>)
        .filter(([, msgs]) => msgs[0]?.role === "assistant");
      expect(replies).toHaveLength(0);
      expect(mockAppendDailyLog).not.toHaveBeenCalled();
      expect(mockSetRoomConversationId).not.toHaveBeenCalled();
    });

    it("should proceed when there are pending events even without human message", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: { action: "test" }, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledTimes(1);
    });

    it("joins the queued messages of the Room's contact into one human message, outside the events", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        humanEvent("first", "msg-1"),
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: { a: 1 }, matchedAt: new Date(), createdAt: new Date() },
        humanEvent("second", "msg-2"),
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const message = mockSupervise.mock.calls[0][0].message as string;
      expect(message).toContain("## Pending Events (1)");
      expect(message).not.toContain("Event ID: msg-1");
      expect(message).toMatch(/## Human Message\n<human_message[^>]*>first\nsecond</);
      expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["msg-1", "evt-1", "msg-2"], expect.any(String), "inst-1", OWNER);
    });

    it("should proceed when there is a human message even without pending events", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("Hello, can you help?")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledTimes(1);
    });
  });

  describe("synthetic message construction", () => {
    it("should include human message section when provided", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("Please check the latest tickets")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const message = mockSupervise.mock.calls[0][0].message as string;
      expect(message).toContain("## Human Message");
      expect(message).toContain("Please check the latest tickets");
    });

    it("should include context usage estimate in the message", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const message = mockSupervise.mock.calls[0][0].message as string;
      expect(message).toContain("[Room context usage:");
      // The product formats with the process locale; build the expectation the same way.
      expect(message).toContain(`/ ${(128_000).toLocaleString()} tokens`);
    });
  });

  describe("conversation persistence", () => {
    it("should append human message to conversation history before calling supervisor", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("Human says hello")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      // Synthetic user message should be appended BEFORE supervise call
      const appendCalls = mockConversationStore.appendMessages.mock.calls;
      const firstCall = appendCalls[0];
      expect(firstCall[0]).toMatch(/^room:inst-1:\d+$/);
      expect(firstCall[1][0].role).toBe("user");
      expect(firstCall[1][0].content).toContain("Human says hello");
      // Then supervise should have been called
      expect(mockSupervise).toHaveBeenCalled();
    });

    it("should append assistant response to conversation after supervisor completes", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      // Second call to appendMessages is the assistant response
      const appendCalls = mockConversationStore.appendMessages.mock.calls;
      const lastCall = appendCalls[appendCalls.length - 1];
      expect(lastCall[0]).toMatch(/^room:inst-1:\d+$/);
      expect(lastCall[1][0].role).toBe("assistant");
      expect(lastCall[1][0].content).toBe("I've processed the events.");
    });
  });

  describe("supervisor invocation", () => {
    it("should pass correct instance config to supervisor", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledWith(
        expect.objectContaining({
          instanceId: "test-slug",
          conversationId: expect.stringMatching(/^room:inst-1:\d+$/),
          provider: "openai",
          model: "gpt-4o",
          apiKeys: { openai: "sk-test" },
          memoryEnabled: false,
          includeHarness: new Set(["room"]),
        }),
      );
    });

    it("delivers the room prompt to the supervisor as a system section", async () => {
      // Regression: the room prompt reached only the token estimate, so an
      // operator's saved mandate was never sent to the model (#380).
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom({ prompt: "Check for duplicates before acting." }), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledWith(
        expect.objectContaining({ roomPrompt: "Check for duplicates before acting." }),
      );
    });

    it("omits the room prompt when the room has none", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom({ prompt: "" }), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledWith(
        expect.objectContaining({ roomPrompt: undefined }),
      );
    });

    it("should pass memoryEnabled from instance config", async () => {
      mockResolveInstanceConfig.mockResolvedValue({ ...INSTANCE_CONFIG, memoryEnabled: true });
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledWith(
        expect.objectContaining({ memoryEnabled: true }),
      );
    });
  });

  describe("debug capture", () => {
    it("threads debugEnabled from instance config into supervise", async () => {
      mockResolveInstanceConfig.mockResolvedValue({ ...INSTANCE_CONFIG, debugEnabled: true });
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockSupervise).toHaveBeenCalledWith(
        expect.objectContaining({ debugEnabled: true }),
      );
    });

    it("persists debugPayload on the assistant message when supervise returns one", async () => {
      const debugPayload = { system: "sys", messages: [], tools: [] };
      mockSupervise.mockResolvedValue({
        text: "I've processed the events.",
        steps: [],
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        durationMs: 500,
        toolBuildingMs: 10,
        debugPayload,
      });
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const appendCalls = mockConversationStore.appendMessages.mock.calls;
      const assistantCall = appendCalls.find(
        ([, msgs]) => Array.isArray(msgs) && msgs[0]?.role === "assistant",
      );
      expect(assistantCall![1][0].debugPayload).toEqual(debugPayload);
    });

    it("omits debugPayload when supervise returns none (debug off)", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      const appendCalls = mockConversationStore.appendMessages.mock.calls;
      const assistantCall = appendCalls.find(
        ([, msgs]) => Array.isArray(msgs) && msgs[0]?.role === "assistant",
      );
      expect(assistantCall![1][0]).not.toHaveProperty("debugPayload");
    });
  });

  describe("activity logging", () => {
    it("should log event count and response preview to daily activity", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
        { id: "evt-2", eventDefinitionId: "def-2", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockAppendDailyLog).toHaveBeenCalledWith(
        "inst-1",
        expect.stringContaining("2 event(s)"),
        2,
      );
    });

    it("should mention human message in activity log when present", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([]);

      mockListAndMarkPendingEvents.mockResolvedValue([humanEvent("Help me")]);
      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockAppendDailyLog).toHaveBeenCalledWith(
        "inst-1",
        expect.stringContaining("I've processed the events."),
        0,
      );
    });
  });

  describe("pipeline tracing", () => {
    it("should record pipeline trace with channel room after cycle", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      expect(mockTraceStore.record).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: expect.stringMatching(/^room:inst-1:\d+$/),
          instanceId: "test-slug",
          channel: "room",
          isStreaming: false,
          llmCallMs: 500,
        }),
      );
    });
  });

  describe("post-processing", () => {
    it("should call extractMemories when memoryEnabled is true", async () => {
      mockResolveInstanceConfig.mockResolvedValue({ ...INSTANCE_CONFIG, memoryEnabled: true });
      mockConversationStore.getTitle.mockResolvedValue("Existing Title");
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      // Give fire-and-forget a tick to run
      await new Promise((r) => setTimeout(r, 10));

      expect(mockExtractMemories).toHaveBeenCalledWith(
        expect.stringMatching(/^room:inst-1:\d+$/),
        "test-slug",
        { openai: "sk-test" },
        "openai",
        undefined, // LangSmith is off for this agent
      );
    });

    it("titles the cycle's conversation by what it handled, with no model call and no history read", async () => {
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
        humanEvent("hello"),
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);
      await new Promise((r) => setTimeout(r, 10));

      expect(mockConversationStore.updateTitle).toHaveBeenCalledWith(
        expect.stringMatching(/^room:inst-1:\d+$/),
        "Room · 1 event(s) + human message",
      );
      expect(mockGenerateTitle).not.toHaveBeenCalled();
      expect(mockConversationStore.getRecentMessages).not.toHaveBeenCalled();
    });

    it("should NOT call extractMemories when memoryEnabled is false", async () => {
      mockResolveInstanceConfig.mockResolvedValue({ ...INSTANCE_CONFIG, memoryEnabled: false });
      mockConversationStore.getTitle.mockResolvedValue("Existing Title");
      mockListAndMarkPendingEvents.mockResolvedValue([
        { id: "evt-1", eventDefinitionId: "def-1", rawPayload: {}, matchedAt: new Date(), createdAt: new Date() },
      ]);

      await executeRoomCycle(makeRoom(), asInstanceSlug("test-slug"), OWNER, HELD);

      // Give fire-and-forget a tick to run
      await new Promise((r) => setTimeout(r, 10));

      expect(mockExtractMemories).not.toHaveBeenCalled();
    });
  });
});
