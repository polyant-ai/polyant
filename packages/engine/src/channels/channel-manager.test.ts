// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import { AgentChannelAdapter } from "./adapters/agent.adapter.js";
import { ChannelManager } from "./channel-manager.js";
import type { MessageHandler } from "./types.js";
import { asInstanceSlug } from "../instances/identifiers.js";

const { mockFindInstanceBySlug, mockResolveInstanceConfig, mockTelegramInitialize, mockSlackInitialize, mockTelegramDeregister, mockTelegramShutdown, mockEnsureTelegramWebhookSecret } = vi.hoisted(() => ({
  mockSlackInitialize: vi.fn().mockResolvedValue(undefined),
  mockFindInstanceBySlug: vi.fn(),
  mockResolveInstanceConfig: vi.fn(),
  mockEnsureTelegramWebhookSecret: vi.fn().mockResolvedValue("minted-secret"),
  mockTelegramShutdown: vi.fn().mockResolvedValue(undefined),
  mockTelegramInitialize: vi.fn().mockResolvedValue(undefined),
  mockTelegramDeregister: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../instances/store.js", () => ({ findInstanceBySlug: mockFindInstanceBySlug }));
// The agent's resolved configuration, which the turn reads anyway and which is cached.
vi.mock("../instances/config-resolver.js", () => ({ resolveInstanceConfig: mockResolveInstanceConfig }));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: vi.fn().mockResolvedValue({ baseUrl: "https://engine.example.test" }),
}));

// Mock DB-dependent imports
vi.mock("../instances/channels.store.js", () => ({
  listEnabledChannelConfigs: vi.fn().mockResolvedValue([]),
  ensureTelegramWebhookSecret: mockEnsureTelegramWebhookSecret,
  // Keep in sync with the real tuple in instances/channels.store.ts —
  // any new API-configurable channel type must be added here.
  CHANNEL_TYPES: ["telegram", "slack", "whatsapp", "agent"],
}));

vi.mock("./adapters/telegram/index.js", () => ({
  TelegramAdapter: vi.fn().mockImplementation(function (this: any, _instanceId: string) {
    this.name = "telegram";
    this.initialize = mockTelegramInitialize;
    this.sendMessage = vi.fn().mockResolvedValue(undefined);
    this.shutdown = mockTelegramShutdown;
    this.deregister = mockTelegramDeregister;
  }),
}));

vi.mock("./adapters/slack/index.js", () => ({
  SlackAdapter: vi.fn().mockImplementation(function (this: any, _instanceId: string) {
    this.name = "slack";
    this.initialize = mockSlackInitialize;
    this.sendMessage = vi.fn().mockResolvedValue(undefined);
    this.shutdown = vi.fn().mockResolvedValue(undefined);
  }),
}));

vi.mock("./adapters/whatsapp/index.js", () => ({
  WhatsAppAdapter: vi.fn().mockImplementation(function (this: any, _instanceId: string) {
    this.name = "whatsapp";
    this.initialize = vi.fn().mockResolvedValue(undefined);
    this.sendMessage = vi.fn().mockResolvedValue(undefined);
    this.shutdown = vi.fn().mockResolvedValue(undefined);
  }),
}));

describe("ChannelManager", () => {
  let manager: ChannelManager;

  beforeEach(() => {
    mockFindInstanceBySlug.mockReset().mockResolvedValue({ status: "active" });
    mockResolveInstanceConfig.mockReset();
    mockTelegramInitialize.mockClear();
    mockTelegramDeregister.mockReset().mockResolvedValue(undefined);
    mockTelegramShutdown.mockClear();
    manager = new ChannelManager();
    manager.setMessageHandler(vi.fn().mockResolvedValue({ text: "ok", outcome: { kind: "answered" } }));
  });

  it("marks the fallback warning as failed when a channel turn throws", async () => {
    const pipeline = vi.fn().mockRejectedValue(new Error("pipeline error"));
    manager.setMessageHandler(pipeline);
    await manager.startChannel("child", "agent", {});
    const adapter = manager.getAdapter("child", "agent");
    if (!(adapter instanceof AgentChannelAdapter)) throw new Error("missing agent adapter");
    const { signal } = new AbortController();
    await expect(adapter.dispatch({
      targetInstanceId: asInstanceSlug("child"), prompt: "hi", callerSlug: "parent", callerConversationId: "c", depth: 1, signal,
    })).rejects.toThrow("turn_error");
    expect(pipeline).toHaveBeenCalledWith(expect.objectContaining({ channelType: "agent" }), signal);
  });

  describe("a turn that failed after its tools ran", () => {
    const incoming = {
      channelType: "slack" as const,
      channelId: "D1",
      instanceId: asInstanceSlug("my-instance"),
      text: "book it",
      metadata: {},
    };
    const failed = { kind: "failed", reason: "provider_error" } as const;

    it("still tells the contact something went wrong, though the turn resolved with no text", async () => {
      manager.setMessageHandler(vi.fn().mockResolvedValue({ text: "", outcome: failed }));
      await manager.startChannel("my-instance", "slack", { botToken: "t", appToken: "a", signingSecret: "s" });
      const onMessage = mockSlackInitialize.mock.calls.at(-1)![0] as MessageHandler;

      const reply = await onMessage(incoming);

      expect(reply.outcome).toEqual(failed);
      expect(reply.text).toMatch(/^I apologize, an error occurred/);
    });

    it("leaves a failed turn that carries its own text as it is", async () => {
      manager.setMessageHandler(vi.fn().mockResolvedValue({ text: "No provider key is set.", outcome: { kind: "failed", reason: "missing_provider_key" } }));
      await manager.startChannel("my-instance", "slack", { botToken: "t", appToken: "a", signingSecret: "s" });
      const onMessage = mockSlackInitialize.mock.calls.at(-1)![0] as MessageHandler;

      expect((await onMessage(incoming)).text).toBe("No provider key is set.");
    });
  });

  describe("getActiveChannels", () => {
    it("returns empty array when no channels started", () => {
      expect(manager.getActiveChannels()).toEqual([]);
    });
  });

  describe("startChannel / stopChannel", () => {
    it("shuts down an adapter that failed to start", async () => {
      mockTelegramInitialize.mockRejectedValueOnce(new Error("bad token"));
      await manager.startChannel("my-instance", "telegram", { botToken: "t" });
      expect(manager.getAdapter("my-instance", "telegram")).toBeUndefined();
      expect(mockTelegramShutdown).toHaveBeenCalledOnce();
    });

    it("starts a telegram channel for an instance", async () => {
      await manager.startChannel("my-instance", "telegram", { botToken: "test-token" });
      const active = manager.getActiveChannels();
      expect(active).toEqual([{ instanceSlug: "my-instance", channelType: "telegram" }]);
    });

    it("mints and stores a secret for a Telegram channel saved without one, and starts with it", async () => {
      const { TelegramAdapter } = await import("./adapters/telegram/index.js");
      mockEnsureTelegramWebhookSecret.mockClear();

      await manager.startChannel("legacy", "telegram", { botToken: "test-token" });

      expect(mockEnsureTelegramWebhookSecret).toHaveBeenCalledWith("legacy");
      expect(vi.mocked(TelegramAdapter).mock.calls.at(-1)![1]).toMatchObject({ webhookSecret: "minted-secret" });
    });

    it("starts a Telegram channel on its stored secret without minting another", async () => {
      mockEnsureTelegramWebhookSecret.mockClear();
      await manager.startChannel("current", "telegram", { botToken: "test-token", webhookSecret: "stored" });
      expect(mockEnsureTelegramWebhookSecret).not.toHaveBeenCalled();
    });

    it("starts multiple channels for the same instance", async () => {
      await manager.startChannel("my-instance", "telegram", { botToken: "test" });
      await manager.startChannel("my-instance", "slack", { botToken: "t", appToken: "a", signingSecret: "s" });
      expect(manager.getActiveChannels()).toHaveLength(2);
    });

    it("stops a channel", async () => {
      await manager.startChannel("my-instance", "telegram", { botToken: "test" });
      await manager.stopChannel("my-instance", "telegram");
      expect(manager.getActiveChannels()).toEqual([]);
    });

    it("stopChannel is safe to call for non-existent channels", async () => {
      await expect(manager.stopChannel("nonexistent", "telegram")).resolves.not.toThrow();
    });

    it("starts a whatsapp channel for an instance", async () => {
      await manager.startChannel("my-instance", "whatsapp", {
        accountSid: "AC123",
        authToken: "token",
        whatsappNumber: "+14155238886",
      });
      const active = manager.getActiveChannels();
      expect(active).toEqual([{ instanceSlug: "my-instance", channelType: "whatsapp" }]);
    });

    it("restarts a channel when called again for same instance+type", async () => {
      await manager.startChannel("my-instance", "telegram", { botToken: "token1" });
      await manager.startChannel("my-instance", "telegram", { botToken: "token2" });
      expect(manager.getActiveChannels()).toHaveLength(1);
    });
  });

  describe("channel change transport", () => {
    it("announces a change through the registered transport, after the save", async () => {
      const announce = vi.fn().mockResolvedValue(undefined);
      manager.setChangeTransport({ announce });

      await manager.announceChange("inst", "telegram");
      await manager.announceChange("inst");

      expect(announce.mock.calls).toEqual([[{ instanceSlug: "inst", channelType: "telegram" }], [{ instanceSlug: "inst" }]]);
    });

    it("announces nothing and fails nothing without a transport", async () => {
      const announce = vi.fn().mockResolvedValue(undefined);
      manager.setChangeTransport({ announce });
      manager.setChangeTransport(null);

      await expect(manager.announceChange("inst", "telegram")).resolves.toBeUndefined();
      expect(announce).not.toHaveBeenCalled();
    });

    it("keeps the save when the transport fails to announce it", async () => {
      manager.setChangeTransport({ announce: vi.fn().mockRejectedValue(new Error("transport down")) });

      await expect(manager.announceChange("inst", "telegram")).resolves.toBeUndefined();
    });
  });

  describe("stopAllForInstance", () => {
    it("stops all channels for an instance", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t" });
      await manager.startChannel("inst1", "slack", { botToken: "t", appToken: "a", signingSecret: "s" });
      await manager.startChannel("inst2", "telegram", { botToken: "t" });

      await manager.stopAllForInstance("inst1");

      const active = manager.getActiveChannels();
      expect(active).toEqual([{ instanceSlug: "inst2", channelType: "telegram" }]);
    });
  });

  describe("an inactive agent", () => {
    it("gets no adapter when its channel is saved or started, and loses a running one", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t" });
      mockFindInstanceBySlug.mockResolvedValue({ status: "inactive" });
      mockTelegramInitialize.mockClear();

      await manager.startChannel("inst1", "telegram", { botToken: "t" });

      expect(mockTelegramInitialize).not.toHaveBeenCalled();
      expect(manager.getActiveChannels()).toEqual([]);
      expect(manager.getAdapter("inst1", "telegram")).toBeUndefined();
    });

    it("starts none of its enabled channels", async () => {
      const { listEnabledChannelConfigs } = await import("../instances/channels.store.js");
      vi.mocked(listEnabledChannelConfigs).mockResolvedValueOnce([
        { channelType: "telegram", config: { botToken: "t" } },
        { channelType: "agent", config: {} },
      ] as never);
      mockFindInstanceBySlug.mockResolvedValue({ status: "inactive" });

      await manager.startAllForInstance("inst1");

      expect(manager.getActiveChannels()).toEqual([]);
    });

    it("starts nothing for an agent that does not exist", async () => {
      mockFindInstanceBySlug.mockResolvedValue(undefined);
      await manager.startChannel("gone", "telegram", { botToken: "t" });
      expect(manager.getActiveChannels()).toEqual([]);
    });
  });

  describe("shutdownAll", () => {
    it("shuts down all channels across all instances", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t" });
      await manager.startChannel("inst2", "slack", { botToken: "t", appToken: "a", signingSecret: "s" });

      await manager.shutdownAll();

      expect(manager.getActiveChannels()).toEqual([]);
    });

    it("stops the message coordinator so its timers and in-flight pipelines end", async () => {
      const { MessageCoordinator } = await import("./message-coordinator.js");
      const shutdown = vi.spyOn(MessageCoordinator.prototype, "shutdown");
      await manager.startChannel("inst1", "telegram", { botToken: "t" });

      await manager.shutdownAll();

      expect(shutdown).toHaveBeenCalledTimes(1);
      shutdown.mockRestore();
    });

    it("leaves provider registrations alone, since a newer process may already own them", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t" });

      await manager.shutdownAll();

      expect(mockTelegramDeregister).not.toHaveBeenCalled();
    });
  });

  describe("provider registration", () => {
    it("is undone when a channel is switched off, and kept when the same channel restarts", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t1" });
      await manager.startChannel("inst1", "telegram", { botToken: "t2" });
      expect(mockTelegramDeregister).not.toHaveBeenCalled();

      await manager.stopChannel("inst1", "telegram", { deregister: true });
      expect(mockTelegramDeregister).toHaveBeenCalledOnce();
    });

    it("is undone for every channel of a deleted agent", async () => {
      await manager.startChannel("inst1", "telegram", { botToken: "t" });

      await manager.stopAllForInstance("inst1", { deregister: true });

      expect(mockTelegramDeregister).toHaveBeenCalledOnce();
    });

    it("still shuts the adapter down when removing the registration fails", async () => {
      // A failed deleteWebhook used to skip the shutdown, so the adapter's
      // pending registration retry could later re-register a disabled channel.
      const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      mockTelegramDeregister.mockRejectedValue(new Error("telegram unreachable"));

      await manager.startChannel("inst1", "telegram", { botToken: "t" });
      await manager.stopChannel("inst1", "telegram", { deregister: true });
      expect(mockTelegramShutdown).toHaveBeenCalledOnce();
      expect(manager.getActiveChannels()).toEqual([]);

      await manager.startChannel("inst2", "telegram", { botToken: "t" });
      await manager.stopAllForInstance("inst2", { deregister: true });
      expect(mockTelegramShutdown).toHaveBeenCalledTimes(2);
      expect(manager.getActiveChannels()).toEqual([]);
      error.mockRestore();
    });
  });

  describe("setMessageHandler", () => {
    it("throws when starting a channel without message handler", async () => {
      const freshManager = new ChannelManager();
      await expect(
        freshManager.startChannel("inst", "telegram", { botToken: "t" }),
      ).rejects.toThrow("Message handler not set");
    });
  });

  it("waits the agent's configured debounce without reading the agent row again for each burst", async () => {
    vi.useFakeTimers();
    try {
      mockResolveInstanceConfig.mockResolvedValue({
        messageTimings: { softDebounceMs: 40, typingDelayMs: 60_000, maxRestarts: 3 },
      });
      // An empty reply sends nothing, so outbound delivery reads nothing either.
      const pipeline = vi.fn().mockResolvedValue({ text: "", outcome: { kind: "answered" } });
      manager.setMessageHandler(pipeline);
      await manager.startChannel("my-instance", "telegram", { botToken: "test-token" });
      // Starting the channel read the agent's status; a burst must not read it again.
      mockFindInstanceBySlug.mockClear();
      const onMessage = mockTelegramInitialize.mock.calls.at(-1)![0] as MessageHandler;
      const fragment = (channelId: string) => ({
        channelType: "telegram" as const,
        channelId,
        instanceId: asInstanceSlug("my-instance"),
        text: "hello",
        metadata: {},
      });

      await onMessage(fragment("chat-1"));
      await onMessage(fragment("chat-2"));
      await vi.advanceTimersByTimeAsync(50);

      expect(pipeline).toHaveBeenCalledTimes(2);
      expect(mockFindInstanceBySlug).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("accepts an inbound fragment with default timings when the agent lookup fails", async () => {
    vi.useFakeTimers();
    const errorLog = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await manager.startChannel("my-instance", "telegram", { botToken: "test-token" });
      mockFindInstanceBySlug.mockRejectedValue(new Error("database unavailable"));
      mockResolveInstanceConfig.mockRejectedValue(new Error("database unavailable"));
      const onMessage = mockTelegramInitialize.mock.calls[0][0] as MessageHandler;

      await expect(onMessage({
        channelType: "telegram",
        channelId: "chat-1",
        instanceId: asInstanceSlug("my-instance"),
        text: "hello",
        metadata: {},
      })).resolves.toEqual({ text: "" });
      expect(errorLog).toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      errorLog.mockRestore();
    }
  });
});
