// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Updates of one chat reach the agent in the order they were handed to the
 * adapter, through grammY's real `handleUpdate`: a voice note passes more of the
 * bot's middleware than a text before its handler, and its download and
 * transcription take longer, yet a text sent right after it must not overtake it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { asInstanceSlug } from "../../../instances/identifiers.js";
import type { IncomingMessage, OutgoingMessage } from "../../types.js";
import { TelegramAdapter } from "./index.js";

const { transcribeInbound } = vi.hoisted(() => ({ transcribeInbound: vi.fn() }));
vi.mock("../../audio-transcription.js", () => ({ transcribeInbound }));

const BOT_INFO = {
  id: 1, is_bot: true as const, first_name: "bot", username: "bot", can_join_groups: false,
  can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false,
} as unknown as Bot["botInfo"];

async function startedAdapter(onMessage: (msg: IncomingMessage) => Promise<OutgoingMessage>): Promise<TelegramAdapter> {
  const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "1:fixture", webhookSecret: "channel-secret" }, "http://engine.test/x");
  await adapter.initialize(onMessage);
  const bot = (adapter as unknown as { bot: Bot }).bot;
  bot.botInfo = BOT_INFO;
  bot.api.config.use(async (_prev, method) => {
    const result = method === "getFile" ? { file_id: "v1", file_unique_id: "u1", file_path: "voice/1.oga", file_size: 3 } : { message_id: 9, date: 0, chat: { id: 42, type: "private" } };
    return { ok: true, result } as never;
  });
  return adapter;
}

const chat = { id: 42, type: "private" as const };
const from = { id: 7, is_bot: false, first_name: "Ann" };
const voiceUpdate = { update_id: 1, message: { message_id: 1, date: 0, chat, from, voice: { file_id: "v1", file_unique_id: "u1", duration: 2, mime_type: "audio/ogg" } } };
const textUpdate = { update_id: 2, message: { message_id: 2, date: 0, chat, from, text: "and also this" } };

describe("Telegram updates of one chat", () => {
  beforeEach(() => {
    vi.spyOn(Bot.prototype, "init").mockImplementation(async function (this: Bot) {
      this.botInfo = BOT_INFO;
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    transcribeInbound.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { ok: true, text: "the voice note", metadata: {} };
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reach the agent in the order they were handed over, a voice note before the text after it", async () => {
    const seen: string[] = [];
    const adapter = await startedAdapter(async (msg) => {
      seen.push(msg.text);
      return { text: "" };
    });

    await Promise.all([adapter.processInbound(voiceUpdate as never), adapter.processInbound(textUpdate as never)]);

    expect(seen).toEqual(["the voice note", "and also this"]);
  });
});
