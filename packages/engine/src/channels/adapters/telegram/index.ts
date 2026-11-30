// SPDX-License-Identifier: AGPL-3.0-or-later

import { Bot, BotError } from "grammy";
import type { ChannelAdapter, Attachment, InboundContext, MessageHandler, OutgoingMessage, SendOptions } from "../../types.js";
import { AuthorityLostError, sendDirectReply, type ReplyChunk } from "../../turn-authority.js";
import { CHANNEL_MAX_LENGTH } from "../../types.js";
import { toTelegramMarkdownV2 } from "./markdown-v2.js";
import { splitMessage } from "../../split-message.js";
import { transcribeInbound } from "../../audio-transcription.js";
import { InboundOrder } from "../../inbound-order.js";
import type { InstanceSlug } from "../../../instances/identifiers.js";
import { createLogger, shouldLog } from "../../../utils/create-logger.js";
import { contactConversationId } from "../../outbound-conversation.js";
import { readLimitedBody, ResponseTooLargeError } from "../../../utils/read-limited-body.js";
import { errMsg } from "../../../utils/error.js";

// Webhook registration logs go through the structured logger, which sanitizes
// the agent id and the Telegram error text (both reach the log line).
const log = createLogger();

export interface TelegramConfig {
  botToken: string;
  allowedUserIds?: string;
  /** The per-channel `secret_token` the store minted; see `ensureTelegramWebhookSecret`. */
  webhookSecret: string;
}

/** The only update type this adapter handles; also what the registration asks for. */
const ALLOWED_UPDATES = ["message"] as const;

/**
 * Inbound file downloads: Telegram's Bot API serves files up to 20 MB, and a
 * download that neither finishes nor fails would hold the turn forever.
 */
export const FILE_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const FILE_DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Read a response body, giving up past `maxBytes`. Returns undefined when the
 * declared or actual size is over the cap. Exported for testing.
 */
export async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  try {
    return await readLimitedBody(res, maxBytes);
  } catch (err) {
    if (err instanceof ResponseTooLargeError) return undefined;
    throw err;
  }
}

/**
 * Waits between webhook registration attempts. A 429 waits for the
 * `retry_after` Telegram names instead, when that is longer.
 */
export const WEBHOOK_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

/** A Bot API error code, when the error carries one (grammY's `GrammyError`). */
function telegramErrorCode(err: unknown): number | undefined {
  const code = (err as { error_code?: unknown } | null)?.error_code;
  return typeof code === "number" ? code : undefined;
}

/**
 * True when the Bot API refused a message for its formatting: a 400 whose
 * description names the entity parsing. Nothing was sent then, so the same
 * chunk can go again as plain text. Any other failure (a timeout, a network
 * error, a 5xx) may have delivered it.
 */
export function isFormatRejection(err: unknown): boolean {
  if (telegramErrorCode(err) !== 400) return false;
  const description = (err as { description?: unknown }).description;
  return typeof description === "string" && /can't parse entities/i.test(description);
}

function telegramRetryAfterMs(err: unknown): number {
  const seconds = (err as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after;
  return typeof seconds === "number" ? seconds * 1000 : 0;
}

export class TelegramAdapter implements ChannelAdapter {
  name = "telegram" as const;
  private bot: Bot | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly inboundOrder = new InboundOrder();
  /** What the ingress handed along with each update being processed, by update. */
  private readonly inbound = new WeakMap<object, InboundContext>();
  /**
   * Per chat: settles once the latest update handed over has taken its place in
   * `inboundOrder` (or turned out not to be a message the handler takes). grammY
   * runs a voice note through more of the bot's middleware than a text before its
   * handler, so two updates handed over in order could reach the queue reversed.
   */
  private readonly chatEntries = new Map<string, Promise<void>>();
  /** Called by the handler once an update has taken its place in `inboundOrder`. */
  private readonly entered = new WeakMap<object, () => void>();
  /** Updates the handler queued for the agent; any other is closed as silent under its authority. */
  private readonly queued = new WeakSet<object>();
  readonly webhookSecret: string;

  constructor(
    private readonly instanceId: InstanceSlug,
    private readonly cfg: TelegramConfig,
    private readonly webhookUrl: string,
  ) {
    if (!cfg.webhookSecret) throw new Error("Telegram channel has no webhook secret");
    this.webhookSecret = cfg.webhookSecret;
  }

  async initialize(onMessage: MessageHandler): Promise<void> {
    const { botToken, allowedUserIds } = this.cfg;

    const allowedIds = allowedUserIds
      ?.split(",")
      .map((id) => id.trim())
      .filter(Boolean);

    // The handlers below use THIS bot, not `this.bot`: a channel save restarts
    // the adapter, `shutdown()` clears `this.bot`, and a turn already in flight
    // would otherwise lose its reply.
    const bot = new Bot(botToken);
    this.bot = bot;

    /** Download a Telegram file by file_id and return its Buffer. */
    const downloadFile = async (fileId: string): Promise<Buffer | undefined> => {
      try {
        const file = await bot.api.getFile(fileId);
        if (!file.file_path) return undefined;
        if (file.file_size !== undefined && file.file_size > FILE_DOWNLOAD_MAX_BYTES) {
          log.warn("telegram", `file ${fileId} is over the ${FILE_DOWNLOAD_MAX_BYTES}-byte download cap, skipping`);
          return undefined;
        }
        const url = `https://api.telegram.org/file/bot${botToken}/${file.file_path}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(FILE_DOWNLOAD_TIMEOUT_MS) });
        if (!res.ok) return undefined;
        const data = await readBodyCapped(res, FILE_DOWNLOAD_MAX_BYTES);
        if (!data) log.warn("telegram", `file ${fileId} is over the ${FILE_DOWNLOAD_MAX_BYTES}-byte download cap, skipping`);
        return data;
      } catch (err) {
        log.error("telegram", `file download failed (${fileId})`, err);
        return undefined;
      }
    };

    /** Shared handler for messages that may have text and/or attachments. */
    const handleMessage = async (ctx: any) => {
      // A message can come without a sender (a channel post, an anonymous admin):
      // with an allowlist it cannot be matched, so it is dropped rather than crashing.
      const fromId = ctx.from?.id;
      if (allowedIds?.length && (fromId === undefined || !allowedIds.includes(String(fromId)))) {
        return;
      }
      const chatId = String(ctx.chat.id);
      const inbound: InboundContext = (ctx.update && this.inbound.get(ctx.update)) ?? {};

      const ordered = this.inboundOrder.run(chatId, () => prepare(ctx, inbound), async (prepared) => {
        if (!prepared.ok) {
          // The error reply answers this delivery alone, under a run of its own.
          const authority = inbound.authority?.beginRun(inbound.deliveryRef ? [inbound.deliveryRef] : []);
          await sendDirectReply(authority, async (attempt) => {
            await attempt({ index: 0, text: prepared.reply });
            await ctx.reply(prepared.reply);
          });
          return;
        }
        const response = await onMessage({
          channelType: "telegram",
          channelId: chatId,
          instanceId: this.instanceId,
          userName: ctx.from
            ? ctx.from.first_name + (ctx.from.last_name ? ` ${ctx.from.last_name}` : "")
            : (ctx.chat.title ?? chatId),
          text: prepared.text,
          attachments: prepared.attachments.length > 0 ? prepared.attachments : undefined,
          metadata: {
            messageId: ctx.message.message_id,
            chatType: ctx.chat.type,
            ...prepared.audioMetadata,
          },
          ...(inbound.deliveryRef ? { deliveryRef: inbound.deliveryRef } : {}),
          ...(inbound.authority ? { conversationAuthority: inbound.authority } : {}),
        });

        if (response.text) await this.sendFormatted(bot, chatId, response.text);
      });
      // In the queue now: the next update of this chat may go through grammY.
      if (ctx.update) {
        this.queued.add(ctx.update);
        this.entered.get(ctx.update)?.();
      }
      await ordered;
    };

    type Prepared =
      | { ok: true; text: string; attachments: Attachment[]; audioMetadata?: Record<string, unknown> }
      | { ok: false; reply: string };

    /** Download the files and transcribe the audio: the slow part of an inbound message. */
    const prepare = async (ctx: Parameters<typeof handleMessage>[0], inbound: InboundContext = {}): Promise<Prepared> => {
      let text: string = ctx.message.text ?? ctx.message.caption ?? "";
      const attachments: Attachment[] = [];

      // Audio (voice note or audio file)
      let audioMetadata: Record<string, unknown> | undefined;
      const voiceOrAudio = ctx.message.voice ?? ctx.message.audio;
      if (voiceOrAudio) {
        const data = await downloadFile(voiceOrAudio.file_id);
        if (!data) return { ok: false, reply: "I couldn't download the audio. Please try again." };
        // After the download: a conversation whose authority was lost meanwhile
        // sends nothing to the transcription service.
        if (inbound.authority && !inbound.authority.valid()) throw new AuthorityLostError("transcription");
        const transcribed = await transcribeInbound({
          instanceSlug: this.instanceId,
          conversationId: contactConversationId(this.instanceId, "telegram", String(ctx.chat.id)),
          text,
          clips: [
            {
              audio: data,
              mimeType: voiceOrAudio.mime_type ?? (ctx.message.voice ? "audio/ogg" : "audio/mpeg"),
              durationSec: typeof voiceOrAudio.duration === "number" ? voiceOrAudio.duration : undefined,
            },
          ],
        });
        if (!transcribed.ok) return { ok: false, reply: transcribed.reply };
        text = transcribed.text;
        audioMetadata = transcribed.metadata;
      }

      // Photo: array of sizes, pick the largest
      if (ctx.message.photo?.length) {
        const largest = ctx.message.photo[ctx.message.photo.length - 1];
        const data = await downloadFile(largest.file_id);
        if (data) {
          attachments.push({ type: "image", data, mimeType: "image/jpeg", fileName: `photo_${largest.file_id}.jpg` });
        }
      }

      // Document (PDF, etc.)
      if (ctx.message.document) {
        const doc = ctx.message.document;
        const data = await downloadFile(doc.file_id);
        if (data) {
          const mimeType = doc.mime_type ?? "application/octet-stream";
          const isImage = mimeType.startsWith("image/");
          attachments.push({
            type: isImage ? "image" : "file",
            data,
            mimeType,
            fileName: doc.file_name ?? `document_${doc.file_id}`,
          });
        }
      }

      return { ok: true, text, attachments, audioMetadata };
    };

    bot.on("message:text", handleMessage);
    bot.on("message:photo", handleMessage);
    bot.on("message:document", handleMessage);
    bot.on("message:voice", handleMessage);
    bot.on("message:audio", handleMessage);

    // A token Telegram refuses fails the start: that is a credential problem
    // only an administrator can fix, and the channel manager disables the
    // channel for it.
    await bot.init();
    // The webhook registration does not. A plain-HTTP base URL or a 429 during a
    // fleet restart used to fail the start the same way, and the channel stayed
    // disabled in the database until someone switched it back on by hand.
    void this.registerWebhook(bot, 0);
    log.info("telegram", "bot started (webhook)");
  }

  /**
   * Point the bot's webhook at this deployment, retrying transient failures.
   * Telegram's `getWebhookInfo` shows the outcome — the URL it holds and its
   * last delivery error — so a failure here is visible from outside as well as
   * in the log.
   */
  private async registerWebhook(bot: Bot, attempt: number): Promise<void> {
    if (this.bot !== bot) return; // shut down or restarted meanwhile
    if (!this.webhookUrl.startsWith("https://")) {
      log.error(
        "telegram",
        `webhook not registered for ${this.instanceId}: Telegram requires an HTTPS URL; set the platform base URL to https`,
      );
      return;
    }
    try {
      // Always set it, even when Telegram already holds this URL: Telegram never
      // reports the secret it holds, so only a fresh setWebhook guarantees it
      // sends the stored one (a channel whose secret was just minted, or a new
      // bot token). The call is idempotent, and a fleet restart's 429 is retried below.
      await bot.api.setWebhook(this.webhookUrl, {
        secret_token: this.webhookSecret,
        allowed_updates: [...ALLOWED_UPDATES],
      });
    } catch (err) {
      const code = telegramErrorCode(err);
      // A 4xx other than 429 is Telegram refusing the request itself: repeating it changes nothing.
      const retryable = code === undefined || code === 429 || code >= 500;
      const delay = WEBHOOK_RETRY_DELAYS_MS[attempt];
      if (!retryable || delay === undefined || this.bot !== bot) {
        log.error("telegram", `webhook registration failed for ${this.instanceId}, giving up`, err);
        return;
      }
      const wait = Math.max(delay, telegramRetryAfterMs(err));
      log.error("telegram", `webhook registration failed for ${this.instanceId}, retrying in ${wait} ms`, err);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.registerWebhook(bot, attempt + 1);
      }, wait);
      this.retryTimer.unref?.();
    }
  }

  /**
   * The delivery id of an update: its `update_id`, prefixed by a part of the
   * channel's own secret, so two channels never share an id (a new bot starts
   * its ids again).
   */
  deliveryIdOf(update: { update_id: number }): string {
    return `${this.webhookSecret.slice(0, 16)}:${update.update_id}`;
  }

  /** Process one update, already deduplicated by the inbound ingress. */
  async processInbound(update: Parameters<Bot["handleUpdate"]>[0], inbound: InboundContext = {}): Promise<void> {
    if (!this.bot) throw new Error("Telegram bot not initialized");
    // grammY hands the handler a context whose `update` is this object.
    this.inbound.set(update, inbound);
    const chat = telegramConversationKey(update) ?? `update:${update.update_id}`;
    const previous = this.chatEntries.get(chat) ?? Promise.resolve();
    let markEntered!: () => void;
    const mine = new Promise<void>((resolve) => (markEntered = resolve));
    this.chatEntries.set(chat, mine);
    this.entered.set(update, markEntered);
    try {
      // The previous update of the chat takes its place in the queue first; its
      // download and transcription still run alongside this one's.
      await previous;
      const handling = this.bot.handleUpdate(update);
      // An update the handler never queues (dropped, filtered, failed) releases the next one too.
      void handling.then(markEntered, markEntered);
      await handling;
      // An update the bot does not hand to the agent (a sticker, a sender outside the
      // allowlist) is answered by nobody: under an authority it is closed as such, so
      // its delivery does not stay pending.
      if (!this.queued.has(update) && inbound.authority && inbound.deliveryRef) {
        await inbound.authority.beginRun([inbound.deliveryRef]).finish("silent");
      }
    } catch (err) {
      // grammY wraps what a handler throws; a lost authority goes up as itself.
      if (err instanceof BotError && err.error instanceof AuthorityLostError) throw err.error;
      throw err;
    } finally {
      markEntered();
      this.inbound.delete(update);
      if (this.chatEntries.get(chat) === mine) this.chatEntries.delete(chat);
    }
  }

  async sendMessage(channelId: string, msg: OutgoingMessage, opts?: SendOptions): Promise<void> {
    if (!this.bot) throw new Error("Telegram bot not initialized");
    await this.sendFormatted(this.bot, channelId, msg.text, opts?.attempt);
  }

  /**
   * Show the Telegram "typing…" indicator in the target chat. Auto-expires
   * after ~5s on Telegram's side, so the coordinator may re-invoke to keep
   * it visible during long pipeline runs.
   */
  async sendTyping(channelId: string): Promise<void> {
    if (!this.bot) return;
    try {
      await this.bot.api.sendChatAction(channelId, "typing");
    } catch (err) {
      log.error("telegram", `sendChatAction failed for ${channelId}`, err);
    }
  }

  /**
   * Send with MarkdownV2, split into as many messages as the length needs.
   * `attempt` is called right before each chunk leaves. A chunk Telegram
   * refuses for its formatting goes again as plain text; any other failure
   * stops the send, since the chunk may have been delivered.
   */
  private async sendFormatted(
    bot: Bot,
    chatId: string,
    text: string,
    attempt?: (chunk: ReplyChunk) => Promise<void>,
  ): Promise<void> {
    const chunks = splitMessage(text, CHANNEL_MAX_LENGTH.telegram);
    for (const [index, chunk] of chunks.entries()) {
      let v2: string | undefined;
      try {
        v2 = toTelegramMarkdownV2(chunk);
      } catch (err) {
        log.warn("telegram", `MarkdownV2 conversion failed, sending plain text: ${errMsg(err)}`);
      }
      await attempt?.({ index, text: chunk });
      if (v2 === undefined) {
        await bot.api.sendMessage(chatId, chunk);
        continue;
      }
      try {
        await bot.api.sendMessage(chatId, v2, { parse_mode: "MarkdownV2" });
      } catch (err) {
        if (!isFormatRejection(err)) throw err;
        // grammY's error carries the request payload, which holds the message text:
        // the full object is debug only.
        log.warn("telegram", `MarkdownV2 refused, sending plain text: ${errMsg(err)}`);
        if (shouldLog("debug")) console.debug("[telegram] MarkdownV2 send error detail:", err);
        // A second send of the chunk: an attempt of its own.
        await attempt?.({ index, text: chunk });
        await bot.api.sendMessage(chatId, chunk);
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.bot = null;
  }

  async deregister(): Promise<void> {
    if (this.bot) await this.bot.api.deleteWebhook();
  }
}

/**
 * The conversation an update belongs to: its chat. Null for an update the
 * adapter does not handle (only messages are), which is acknowledged and dropped.
 */
export function telegramConversationKey(update: unknown): string | null {
  const chatId = (update as { message?: { chat?: { id?: unknown } } }).message?.chat?.id;
  return typeof chatId === "number" || typeof chatId === "string" ? String(chatId) : null;
}
