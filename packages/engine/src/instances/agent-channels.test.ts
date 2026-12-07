// SPDX-License-Identifier: AGPL-3.0-or-later

// What activating and deactivating an agent does to its running channels, on
// the real channel manager. The agent row, the stored channel configs and the
// Telegram transport are stubbed.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { agent, mockListEnabledChannelConfigs, mockTelegramDeregister } = vi.hoisted(() => ({
  agent: { status: "active" },
  mockListEnabledChannelConfigs: vi.fn(),
  mockTelegramDeregister: vi.fn(),
}));

vi.mock("./store.js", () => ({ findInstanceBySlug: vi.fn(async () => ({ ...agent })) }));
vi.mock("./config-resolver.js", async () => {
  const { DEFAULT_MESSAGE_TIMINGS } = await import("./agent-settings.js");
  return { resolveInstanceConfig: async () => ({ messageTimings: DEFAULT_MESSAGE_TIMINGS }) };
});
vi.mock(import("./channels.store.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  listEnabledChannelConfigs: mockListEnabledChannelConfigs,
  ensureTelegramWebhookSecret: vi.fn().mockResolvedValue("secret"),
}));
vi.mock("./agent-tool-sync.js", () => ({ syncAgentTool: vi.fn() }));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: vi.fn().mockResolvedValue({ baseUrl: "https://engine.example.test" }),
}));
vi.mock("../channels/adapters/telegram/index.js", () => ({
  TelegramAdapter: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.name = "telegram";
    this.initialize = vi.fn().mockResolvedValue(undefined);
    this.sendMessage = vi.fn().mockResolvedValue(undefined);
    this.shutdown = vi.fn().mockResolvedValue(undefined);
    this.deregister = mockTelegramDeregister;
  }),
}));

import { channelManager } from "../channels/channel-manager.js";
import { applyAgentStatusChange, applyChannelSideEffects } from "./agent-channels.js";

const SLUG = "front-desk";
const TELEGRAM = { channelType: "telegram", config: { botToken: "t" } };

beforeEach(async () => {
  await channelManager.stopAllForInstance(SLUG);
  agent.status = "active";
  mockTelegramDeregister.mockReset().mockResolvedValue(undefined);
  mockListEnabledChannelConfigs.mockReset().mockResolvedValue([TELEGRAM]);
  channelManager.setMessageHandler(vi.fn().mockResolvedValue({ text: "ok" }));
});

describe("applyAgentStatusChange", () => {
  it("stops the running channels of a deactivated agent and removes their provider registration", async () => {
    await channelManager.startAllForInstance(SLUG);
    expect(channelManager.getAdapter(SLUG, "telegram")).toBeDefined();

    agent.status = "inactive";
    await applyAgentStatusChange(SLUG, false);

    expect(channelManager.getAdapter(SLUG, "telegram")).toBeUndefined();
    expect(mockTelegramDeregister).toHaveBeenCalledOnce();
  });

  it("starts the enabled channels of an activated agent from their saved config", async () => {
    agent.status = "inactive";
    await channelManager.startAllForInstance(SLUG);
    expect(channelManager.getAdapter(SLUG, "telegram")).toBeUndefined();

    agent.status = "active";
    await applyAgentStatusChange(SLUG, true);

    expect(channelManager.getAdapter(SLUG, "telegram")).toBeDefined();
  });
});

describe("applyChannelSideEffects", () => {
  it("saves a channel of an inactive agent without starting it", async () => {
    agent.status = "inactive";
    await applyChannelSideEffects(SLUG, "telegram", true, { botToken: "t" }, null);
    expect(channelManager.getAdapter(SLUG, "telegram")).toBeUndefined();
  });

  it("starts a saved channel of an active agent", async () => {
    await applyChannelSideEffects(SLUG, "telegram", true, { botToken: "t" }, null);
    expect(channelManager.getAdapter(SLUG, "telegram")).toBeDefined();
  });
});
