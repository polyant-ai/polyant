// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A Telegram update under a conversation's authority, through grammY's real
 * `handleUpdate`: only the Bot API calls are answered here. grammY wraps what a
 * handler throws in a `BotError`; a lost authority must reach the ingress as
 * itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { asInstanceSlug } from "../../../instances/identifiers.js";
import type { IncomingMessage, OutgoingMessage } from "../../types.js";
import {
  AuthorityLostError,
  type ConversationAuthority,
  type TurnAuthority,
  type TurnEffect,
} from "../../turn-authority.js";
import { TelegramAdapter } from "./index.js";

vi.mock("../../audio-transcription.js", () => ({ transcribeInbound: vi.fn() }));

const BOT_INFO = {
  id: 1,
  is_bot: true as const,
  first_name: "bot",
  username: "bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as unknown as Bot["botInfo"];

/** Every Bot API call, answered without a network: a file without a path, any message sent. */
let calls: Array<{ method: string; payload: unknown }>;

async function startedAdapter(onMessage: (msg: IncomingMessage) => Promise<OutgoingMessage>): Promise<TelegramAdapter> {
  // A plain-HTTP URL: the adapter skips the webhook registration.
  const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "1:fixture", webhookSecret: "channel-secret" }, "http://engine.test/x");
  await adapter.initialize(onMessage);
  const bot = (adapter as unknown as { bot: Bot }).bot;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    const result = method === "getFile" ? { file_id: "v1", file_unique_id: "u1" } : { message_id: 9, date: 0, chat: { id: 42, type: "private" } };
    return { ok: true, result } as never;
  });
  return adapter;
}

function conversation(refuse?: TurnEffect) {
  const runs: string[][] = [];
  const attempts: number[] = [];
  const owner: ConversationAuthority = {
    valid: () => true,
    beginRun: (refs): TurnAuthority => {
      runs.push(refs);
      return {
        signal: new AbortController().signal,
        valid: () => true,
        admit: async (effect) => effect !== refuse,
        fence: async () => true,
        deliver: (send) => send(async (chunk) => void attempts.push(chunk.index)),
        forCallee() { return this; },
      };
    },
  };
  return { owner, runs, attempts };
}

const update = (message: Record<string, unknown>) => ({
  update_id: 1,
  message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ada" }, ...message },
});
const voiceNote = update({ voice: { file_id: "v1", file_unique_id: "u1", duration: 2 } });

describe("Telegram adapter under a conversation's authority (real grammY)", () => {
  beforeEach(() => {
    calls = [];
    vi.spyOn(Bot.prototype, "init").mockImplementation(async function (this: Bot) {
      this.botInfo = BOT_INFO;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("lets a refused error reply reach the caller as AuthorityLostError, and sends nothing", async () => {
    const adapter = await startedAdapter(async () => ({ text: "" }));
    const { owner, runs } = conversation("reply-direct");

    await expect(adapter.processInbound(voiceNote as never, { deliveryRef: "inbox-1", authority: owner })).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(runs).toEqual([["inbox-1"]]);
    expect(calls.map((c) => c.method)).toEqual(["getFile"]);
  });

  it("sends an admitted error reply through the authority, as an attempt", async () => {
    const adapter = await startedAdapter(async () => ({ text: "" }));
    const { owner, attempts } = conversation();

    await adapter.processInbound(voiceNote as never, { deliveryRef: "inbox-1", authority: owner });

    expect(attempts).toEqual([0]);
    expect(calls.map((c) => c.method)).toEqual(["getFile", "sendMessage"]);
  });

  it("carries the delivery and the conversation's authority onto the message", async () => {
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = await startedAdapter(onMessage);
    const { owner } = conversation();

    await adapter.processInbound(update({ text: "hi" }) as never, { deliveryRef: "inbox-2", authority: owner });

    expect(onMessage.mock.calls[0]![0]).toMatchObject({ text: "hi", deliveryRef: "inbox-2", conversationAuthority: owner });
  });
});
