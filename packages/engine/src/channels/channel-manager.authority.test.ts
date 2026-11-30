// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { AuthorityLostError } from "./turn-authority.js";
import type { IncomingMessage, MessageHandler } from "./types.js";
import { asInstanceSlug } from "../instances/identifiers.js";

const { initialize, telegramSend, optoutStatus } = vi.hoisted(() => ({
  initialize: vi.fn().mockResolvedValue(undefined),
  telegramSend: vi.fn().mockResolvedValue(undefined),
  optoutStatus: vi.fn().mockResolvedValue("opted_in"),
}));

vi.mock("../instances/store.js", () => ({ findInstanceBySlug: vi.fn() }));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: vi.fn().mockResolvedValue({ baseUrl: "http://localhost" }),
}));
vi.mock("../instances/channels.store.js", () => ({
  disableChannel: vi.fn(),
  ensureTelegramWebhookSecret: vi.fn().mockResolvedValue("s"),
}));
vi.mock("./adapters/telegram/index.js", () => ({
  TelegramAdapter: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.name = "telegram";
    this.initialize = initialize;
    this.sendMessage = telegramSend;
    this.shutdown = vi.fn();
  }),
}));
vi.mock("../optout/index.js", () => ({ getOptoutStatus: optoutStatus }));
vi.mock("../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn().mockResolvedValue({ messageTimings: { softDebounceMs: 5, typingDelayMs: 60_000, maxRestarts: 3 } }),
}));
vi.mock("../activity-stream/emit-helpers.js", () => ({ resolveInstanceMeta: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./adapters/whatsapp/index.js", () => ({ WhatsAppAdapter: vi.fn() }));
vi.mock("./adapters/slack/index.js", () => ({
  SlackAdapter: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.name = "slack";
    this.initialize = initialize;
    this.shutdown = vi.fn();
  }),
}));

const { ChannelManager } = await import("./channel-manager.js");

/** The handler the channel manager gives an adapter, around `pipeline`. */
async function wrappedAround(pipeline: MessageHandler): Promise<MessageHandler> {
  const manager = new ChannelManager();
  manager.setMessageHandler(pipeline);
  await manager.startChannel("my-agent", "slack", {});
  return initialize.mock.calls.at(-1)![0] as MessageHandler;
}

const msg: IncomingMessage = {
  channelType: "slack",
  channelId: "C1",
  instanceId: asInstanceSlug("my-agent"),
  text: "hi",
  metadata: {},
};

describe("ChannelManager error reply", () => {
  it("answers a failed turn with an apology", async () => {
    const handler = await wrappedAround(vi.fn().mockRejectedValue(new Error("boom")));
    await expect(handler(msg)).resolves.toMatchObject({ text: expect.stringContaining("error occurred") });
  });

  it("sends no apology for a turn that lost its authority: the loss goes up untouched", async () => {
    const lost = new AuthorityLostError("tool");
    const handler = await wrappedAround(vi.fn().mockRejectedValue(lost));
    await expect(handler(msg)).rejects.toBe(lost);
  });
});

describe("ChannelManager coordinated reply and opt-out", () => {
  async function telegramHandler(pipeline: MessageHandler): Promise<MessageHandler> {
    const manager = new ChannelManager();
    manager.setMessageHandler(pipeline);
    await manager.startChannel("my-agent", "telegram", { botToken: "t", webhookSecret: "s" });
    return initialize.mock.calls.at(-1)![0] as MessageHandler;
  }
  const inbound: IncomingMessage = { channelType: "telegram", channelId: "42", instanceId: asInstanceSlug("my-agent"), text: "hi", metadata: {} };

  it("does not send a reply to a contact who opted out while the turn ran", async () => {
    telegramSend.mockClear();
    optoutStatus.mockResolvedValue("opted_out");
    const pipeline = vi.fn().mockResolvedValue({ text: "here is your answer" });
    const handler = await telegramHandler(pipeline);

    await handler(inbound);
    await vi.waitFor(() => expect(pipeline).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(telegramSend).not.toHaveBeenCalled();
  });

  it("sends the confirmation of an opt-out to the contact who just opted out", async () => {
    telegramSend.mockClear();
    optoutStatus.mockResolvedValue("opted_out");
    const handler = await telegramHandler(vi.fn().mockResolvedValue({ text: "You are unsubscribed.", optoutConfirmation: true }));

    await handler({ ...inbound, channelId: "43", text: "STOP" });

    await vi.waitFor(() => expect(telegramSend).toHaveBeenCalledWith("43", expect.objectContaining({ text: "You are unsubscribed." })));
  });
});
