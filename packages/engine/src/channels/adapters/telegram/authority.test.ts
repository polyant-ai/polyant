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

const { transcribeInbound, file } = vi.hoisted(() => ({
  transcribeInbound: vi.fn(),
  /** What getFile answers: a path makes the adapter download the file. */
  file: { path: undefined as string | undefined },
}));
vi.mock("../../audio-transcription.js", () => ({ transcribeInbound }));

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
    const result =
      method === "getFile"
        ? { file_id: "v1", file_unique_id: "u1", ...(file.path ? { file_path: file.path, file_size: 3 } : {}) }
        : { message_id: 9, date: 0, chat: { id: 42, type: "private" } };
    return { ok: true, result } as never;
  });
  return adapter;
}

function conversation(refuse?: TurnEffect) {
  const runs: string[][] = [];
  const attempts: number[] = [];
  const finishes: string[] = [];
  const state = { valid: true };
  const owner: ConversationAuthority = {
    valid: () => state.valid,
    beginRun: (refs): TurnAuthority => {
      runs.push(refs);
      return {
        signal: new AbortController().signal,
        valid: () => true,
        admit: async (effect) => effect !== refuse,
        fence: async () => true,
        deliver: (send) => send(async (chunk) => void attempts.push(chunk.index)),
        forCallee() { return this; },
        finish: async (outcome) => void finishes.push(outcome),
      };
    },
  };
  return { owner, runs, attempts, finishes, state };
}

const update = (message: Record<string, unknown>) => ({
  update_id: 1,
  message: { message_id: 1, date: 0, chat: { id: 42, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ada" }, ...message },
});
const voiceNote = update({ voice: { file_id: "v1", file_unique_id: "u1", duration: 2 } });

describe("Telegram adapter under a conversation's authority (real grammY)", () => {
  beforeEach(() => {
    calls = [];
    file.path = undefined;
    transcribeInbound.mockReset();
    vi.spyOn(Bot.prototype, "init").mockImplementation(async function (this: Bot) {
      this.botInfo = BOT_INFO;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not send a voice note to transcription once the conversation's authority is lost", async () => {
    const adapter = await startedAdapter(async () => ({ text: "" }));
    const { owner, state } = conversation();
    file.path = "voice/1.oga";
    vi.stubGlobal("fetch", vi.fn(async () => {
      state.valid = false; // the lease runs out during the download
      return new Response(new Uint8Array([1, 2, 3]));
    }));

    await expect(adapter.processInbound(voiceNote as never, { deliveryRef: "inbox-9", authority: owner })).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(transcribeInbound).not.toHaveBeenCalled();
  });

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
    const { owner, attempts, finishes } = conversation();

    await adapter.processInbound(voiceNote as never, { deliveryRef: "inbox-1", authority: owner });

    expect(attempts).toEqual([0]);
    expect(finishes).toEqual(["replied"]);
    expect(calls.map((c) => c.method)).toEqual(["getFile", "sendMessage"]);
  });

  it("carries the delivery and the conversation's authority onto the message", async () => {
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = await startedAdapter(onMessage);
    const { owner } = conversation();

    await adapter.processInbound(update({ text: "hi" }) as never, { deliveryRef: "inbox-2", authority: owner });

    expect(onMessage.mock.calls[0]![0]).toMatchObject({ text: "hi", deliveryRef: "inbox-2", conversationAuthority: owner });
  });

  it("closes as silent, under its own run, an update the bot does not hand to the agent", async () => {
    const owner = conversation();
    const adapter = await startedAdapter(async () => ({ text: "" }));
    const sticker = { update_id: 77, message: { message_id: 5, date: 0, chat: { id: 42, type: "private" }, from: { id: 7, is_bot: false, first_name: "Ann" }, sticker: { file_id: "s", file_unique_id: "s", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } } };

    await adapter.processInbound(sticker as never, { deliveryRef: "d-sticker", authority: owner.owner });

    expect(owner.runs).toEqual([["d-sticker"]]);
    expect(owner.finishes).toEqual(["silent"]);
  });
});
