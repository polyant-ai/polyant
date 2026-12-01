// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, it, expect, vi } from "vitest";
import { AuthorityLostError, runWithTurnAuthority, type TurnAuthority } from "./turn-authority.js";
import { RoomHandOffError } from "../room/room-errors.js";
import type { IncomingMessage, MessageHandler } from "./types.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { drainBackgroundTurns } from "./background-turns.js";

const { initialize, telegramSend, optoutStatus, sent, config } = vi.hoisted(() => {
  const sent: string[] = [];
  return {
    sent,
    initialize: vi.fn().mockResolvedValue(undefined),
    // As the real adapters do: an attempt right before each chunk leaves (two
    // here, as for a chunk retried), a refusal stops it.
    telegramSend: vi.fn(async (_id: string, msg: { text: string }, opts?: { attempt?: (c: { index: number; text: string }) => Promise<void> }) => {
      for (const part of [`${msg.text} (1)`, `${msg.text} (2)`]) {
        await opts?.attempt?.({ index: 0, text: part });
        sent.push(part);
      }
    }),
    optoutStatus: vi.fn().mockResolvedValue("opted_in"),
    config: { optout: { enabled: true } },
  };
});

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
  resolveInstanceConfig: vi.fn(async () => ({
    messageTimings: { softDebounceMs: 5, typingDelayMs: 60_000, maxRestarts: 3 },
    optout: config.optout,
  })),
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
    // Marked as the apology it is, so the run ends as failed.
    await expect(handler(msg)).resolves.toMatchObject({ text: expect.stringContaining("error occurred"), outcome: "failed" });
  });

  it("sends no apology for a failed hand-off to a Room: the failure goes up untouched", async () => {
    const failed = new RoomHandOffError("my-agent", new Error("db"));
    const handler = await wrappedAround(vi.fn().mockRejectedValue(failed));
    await expect(handler(msg)).rejects.toBe(failed);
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

  beforeEach(() => {
    sent.length = 0;
    config.optout = { enabled: true };
    optoutStatus.mockReset().mockResolvedValue("opted_in");
  });

  /** Hand a message to the coordinated handler and wait until the burst is over: its reply sent or refused. */
  async function answer(pipeline: MessageHandler, msg: IncomingMessage): Promise<void> {
    const handler = await telegramHandler(pipeline);
    await handler(msg);
    // The coordinator tracks the burst until its run has ended, after the send.
    expect((await drainBackgroundTurns(5_000)).pending).toBe(0);
    expect(pipeline).toHaveBeenCalled();
  }

  it("does not send a reply to a contact who opted out while the turn ran", async () => {
    optoutStatus.mockResolvedValue("opted_out");
    await answer(vi.fn().mockResolvedValue({ text: "answer" }), { ...inbound, channelId: "44" });
    expect(sent).toEqual([]);
  });

  it("checks again at each attempt, so a retry does not leave after an opt-out", async () => {
    optoutStatus.mockResolvedValueOnce("opted_in").mockResolvedValue("opted_out");
    await answer(vi.fn().mockResolvedValue({ text: "answer" }), { ...inbound, channelId: "45" });
    expect(sent).toEqual(["answer (1)"]);
  });

  it("does not suppress a reply while the agent's opt-out is switched off", async () => {
    config.optout = { enabled: false };
    optoutStatus.mockResolvedValue("opted_out");
    await answer(vi.fn().mockResolvedValue({ text: "answer" }), { ...inbound, channelId: "46" });
    expect(sent).toEqual(["answer (1)", "answer (2)"]);
  });

  it("sends the confirmation of an opt-out to the contact who just opted out", async () => {
    optoutStatus.mockResolvedValue("opted_out");
    await answer(vi.fn().mockResolvedValue({ text: "You are unsubscribed.", optoutConfirmation: true }), {
      ...inbound,
      channelId: "43",
      text: "STOP",
    });
    expect(sent).toEqual(["You are unsubscribed. (1)", "You are unsubscribed. (2)"]);
  });
});

describe("ChannelManager send made by a turn's tool or hook", () => {
  const turnAuthority = (valid: () => boolean, attempts: number[]): TurnAuthority => ({
    signal: new AbortController().signal,
    valid,
    admit: async () => true,
    fence: async () => true,
    deliver: (send) => send(async (chunk) => void attempts.push(chunk.index)),
    forCallee() { return this; },
    finish: async () => undefined,
  });

  async function startedManager() {
    const manager = new ChannelManager();
    manager.setMessageHandler(vi.fn());
    await manager.startChannel("my-agent", "telegram", { botToken: "t", webhookSecret: "s" });
    return manager;
  }

  beforeEach(() => {
    sent.length = 0;
    optoutStatus.mockReset().mockResolvedValue("opted_in");
  });

  it("goes through the turn's authority: each chunk, a retry included, is an attempt", async () => {
    const manager = await startedManager();
    const attempts: number[] = [];

    await runWithTurnAuthority(turnAuthority(() => true, attempts), () => manager.sendOutbound("my-agent", "telegram", "50", "hi"));

    expect(attempts).toEqual([0, 0]);
    expect(sent).toEqual(["hi (1)", "hi (2)"]);
  });

  it("does not leave once the turn's authority is lost", async () => {
    const manager = await startedManager();

    await expect(
      runWithTurnAuthority(turnAuthority(() => false, []), () => manager.sendOutbound("my-agent", "telegram", "50", "hi")),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(sent).toEqual([]);
  });
});
