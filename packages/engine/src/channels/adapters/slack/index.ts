// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, timingSafeEqual } from "node:crypto";
import { App, webApi } from "@slack/bolt";
import type { ChannelAdapter, IncomingMessage, MessageHandler, OutboundDelivery, OutgoingMessage, TurnResult } from "../../types.js";
import { CHANNEL_MAX_LENGTH } from "../../types.js";
import { toSlackMrkdwn } from "./slack-mrkdwn.js";
import { splitMessage } from "../../split-message.js";
import { retryThrownRefusal } from "../../send-retry.js";
import { conversationIngress } from "../../conversation-ingress.js";
import { currentTurnAuthority, deliverUnder, finishRun, runOutcome } from "../../turn-authority.js";
import type { InstanceSlug } from "../../../instances/identifiers.js";
import { contactConversationId } from "../../outbound-conversation.js";
import { TtlCache } from "../../../utils/ttl-cache.js";
import { createLogger } from "../../../utils/create-logger.js";
import { errMsg } from "../../../utils/error.js";
import { logContactTag } from "../../../utils/redact-log-contacts.js";

const log = createLogger();

export interface SlackConfig {
  botToken: string;
  signingSecret: string;
}

const USER_CACHE_TTL_MS = 10 * 60 * 1000;

const REQUEST_TIMEOUT_MS = 10_000;

/** Makes one send, again only when Slack certainly did not take it. */
function withSendRetry<T>(send: () => Promise<T>): Promise<T> {
  return retryThrownRefusal(send, (err) =>
    err instanceof webApi.WebAPIRateLimitedError ? { retryAfterMs: err.retryAfter * 1000 } : undefined,
  );
}

/**
 * The conversation of a Slack message: a DM is keyed on its channel, a mention
 * on its channel and thread root.
 */
function slackConversationKey(instanceId: InstanceSlug, channel: string, threadTs?: string): string {
  return contactConversationId(instanceId, "slack", threadTs === undefined ? channel : `${channel}:${threadTs}`);
}

/** The conversation an event callback's message belongs to, from the payload alone. */
function eventConversationKey(instanceId: InstanceSlug, event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const e = event as { type?: unknown; channel?: unknown; channel_type?: unknown; ts?: unknown; thread_ts?: unknown };
  if (typeof e.channel !== "string") return undefined;
  if (e.type === "app_mention") {
    const root = typeof e.thread_ts === "string" ? e.thread_ts : e.ts;
    return typeof root === "string" ? slackConversationKey(instanceId, e.channel, root) : undefined;
  }
  if (e.type === "message" && e.channel_type === "im") return slackConversationKey(instanceId, e.channel);
  return undefined;
}

export class SlackAdapter implements ChannelAdapter {
  name = "slack" as const;
  private app: App | null = null;
  private botUserId: string | null = null;
  private mentionRegex: RegExp | null = null;
  private readonly userCache = new TtlCache<string, string>({ maxSize: 1000, ttlMs: USER_CACHE_TTL_MS });

  constructor(
    private readonly instanceId: InstanceSlug,
    private readonly cfg: SlackConfig,
  ) {}

  async initialize(onMessage: MessageHandler): Promise<void> {
    const { botToken } = this.cfg;

    // A failed start switches the channel off, so this read is repeated for up
    // to five minutes. It has a client of its own because the retries of the
    // SDK do not tell a post from a read.
    const auth = await new webApi.WebClient(botToken, {
      timeout: REQUEST_TIMEOUT_MS,
      retryConfig: webApi.retryPolicies.fiveRetriesInFiveMinutes,
    }).auth.test();
    if (!auth.user_id) {
      throw new Error("Slack auth.test did not return user_id — invalid bot token?");
    }
    this.botUserId = auth.user_id;
    this.mentionRegex = new RegExp(`<@${this.botUserId}>\\s*`, "g");

    this.app = new App({
      token: botToken,
      // Known already, so Bolt does not ask for them again.
      botId: auth.bot_id,
      botUserId: auth.user_id,
      // The SDK repeats a post whose answer was lost, and Slack may have taken
      // it: `withSendRetry` alone decides what is sent again.
      clientOptions: { timeout: REQUEST_TIMEOUT_MS, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true },
      // Nest owns the HTTP listener and forwards verified events to Bolt.
      receiver: { init: () => {}, start: async () => {}, stop: async () => {} },
    });

    // Direct messages to the bot (channel_type === "im"). We register on
    // .message() to also catch DMs that come without an explicit mention.
    this.app.message(async ({ message, say, client }) => {
      if (!this.isPlainTextMessage(message)) return;
      // Only DMs here — channel mentions are handled by app_mention below to
      // avoid double-firing.
      if ((message as { channel_type?: string }).channel_type !== "im") return;

      const userId = (message as { user?: string }).user;
      const text = (message as { text: string }).text;
      const ts = (message as { ts: string }).ts;
      const threadTs = (message as { thread_ts?: string }).thread_ts;
      const channel = (message as { channel: string }).channel;

      await conversationIngress().order.run(
        slackConversationKey(this.instanceId, channel),
        async () => (userId ? await this.resolveUserName(client, userId) : undefined),
        async (userName) => {
          const incoming: IncomingMessage = {
            channelType: "slack",
            channelId: channel,
            instanceId: this.instanceId,
            userName,
            text,
            // A DM is one ongoing 1:1 conversation, keyed on the channel alone (the default).
            metadata: { ts, threadTs },
          };
          await this.answer(onMessage, incoming, (chunk) => say({ text: chunk, thread_ts: threadTs }));
        },
      );
    });

    // Channel mentions: only respond when explicitly tagged. Bolt routes
    // app_mention events here, deduped from the generic message stream.
    //
    // Reply behavior: post at top level (no thread_ts on say), so the answer
    // appears in the main channel feed. Conversation segmentation still uses
    // the mention's thread root in conversationId below.
    this.app.event("app_mention", async ({ event, say, client }) => {
      if (event.bot_id) return;
      if (!event.text) return;

      const cleanText = this.stripMention(event.text).trim();
      if (!cleanText) return;

      const threadTs = event.thread_ts ?? event.ts;
      // One conversation per thread, so different mentions in the same
      // channel don't collapse into a single mixed history.
      const conversationId = slackConversationKey(this.instanceId, event.channel, threadTs);

      await conversationIngress().order.run(
        conversationId,
        async () => (event.user ? await this.resolveUserName(client, event.user) : undefined),
        async (userName) => {
          const incoming: IncomingMessage = {
            channelType: "slack",
            channelId: event.channel,
            conversationId,
            instanceId: this.instanceId,
            userName,
            text: cleanText,
            metadata: { ts: event.ts, threadTs },
          };
          await this.answer(onMessage, incoming, (chunk) => say({ text: chunk }));
        },
      );
    });

    log.info("slack", "bot started (webhook)");
  }

  verifyRequest(rawBody: Buffer, signature: string, timestamp: string): boolean {
    const seconds = Number(timestamp);
    if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
    if (!this.cfg.signingSecret) return false;
    // Slack signs the bytes it sent. Hashing a UTF-8 decoding of them instead
    // would map every invalid byte sequence to U+FFFD, so different bodies
    // would share one signature.
    const expected = Buffer.from(
      "v0=" + createHmac("sha256", this.cfg.signingSecret).update(`v0:${timestamp}:`).update(rawBody).digest("hex"),
    );
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /**
   * Take one event callback: the conversation ingress accepts it, then Bolt
   * reads it. A retried or replayed `event_id` is dropped: Slack retries an
   * event it thinks was not acknowledged, and each retry would otherwise run
   * the agent and post the reply again. Resolves once the event is accepted.
   */
  async handleInbound(body: Record<string, unknown>): Promise<void> {
    const app = this.app;
    if (!app) throw new Error("Slack app not initialized");
    const eventId = body.event_id;
    await conversationIngress().accept(
      {
        instanceSlug: this.instanceId,
        channelType: "slack",
        deliveryKey: typeof eventId === "string" ? `slack:${this.instanceId}:${eventId}` : undefined,
        conversationKey: eventConversationKey(this.instanceId, body.event),
        raw: body,
      },
      (raw) => app.processEvent({ body: raw, ack: async () => {} }),
    );
  }

  /** Run the turn for `incoming` and post its reply, chunk by chunk. */
  private async answer(
    onMessage: MessageHandler,
    incoming: IncomingMessage,
    post: (chunk: string) => Promise<unknown>,
  ): Promise<void> {
    const authority = currentTurnAuthority();
    let response: TurnResult;
    try {
      response = await onMessage(incoming);
    } catch (err) {
      await finishRun(authority, "failed");
      throw err;
    }
    if (response.text) {
      const chunks = this.formatForSlack(response.text);
      await deliverUnder(authority, async (attempt) => {
        for (const [index, chunk] of chunks.entries()) {
          await attempt({ index, text: chunk });
          await withSendRetry(() => post(chunk));
        }
      });
    }
    if (authority) await finishRun(authority, runOutcome(response));
  }

  async sendMessage(channelId: string, msg: OutgoingMessage): Promise<OutboundDelivery> {
    const client = this.app?.client;
    if (!client) throw new Error("Slack app not initialized");

    // If target is a user ID (U...), open a DM first
    let resolvedChannel = channelId;
    if (channelId.startsWith("U")) {
      const dm = await withSendRetry(() => client.conversations.open({ users: channelId }));
      if (dm.channel?.id) resolvedChannel = dm.channel.id;
    }

    for (const text of this.formatForSlack(msg.text)) {
      await withSendRetry(() => client.chat.postMessage({ channel: resolvedChannel, text }));
    }
    // A user id is answered on the DM it opened: the user's replies carry the DM's id.
    return { channelId: resolvedChannel };
  }

  async shutdown(): Promise<void> {
    this.userCache.destroy();
    if (this.app) {
      await this.app.stop();
    }
  }

  /**
   * Splits a response to Slack's per-message length limit and converts each
   * chunk to Slack mrkdwn. Shared by both inbound replies (`say`) and proactive
   * `sendMessage` so every outbound path renders formatting consistently.
   */
  private formatForSlack(text: string): string[] {
    return splitMessage(text, CHANNEL_MAX_LENGTH.slack).map(toSlackMrkdwn);
  }

  private isPlainTextMessage(message: unknown): message is { text: string; user?: string; channel: string; ts: string } {
    if (typeof message !== "object" || message === null) return false;
    const m = message as Record<string, unknown>;
    if (m.subtype !== undefined) return false;
    if (m.bot_id !== undefined) return false;
    if (typeof m.text !== "string" || !m.text) return false;
    return true;
  }

  private stripMention(text: string): string {
    if (!this.mentionRegex) return text;
    return text.replace(this.mentionRegex, "");
  }

  private async resolveUserName(client: App["client"], userId: string): Promise<string> {
    const cached = this.userCache.get(userId);
    if (cached !== undefined) return cached;

    try {
      const info = await client.users.info({ user: userId });
      const profile = info.user?.profile;
      const name =
        profile?.display_name ||
        profile?.real_name ||
        info.user?.real_name ||
        info.user?.name ||
        userId;
      this.userCache.set(userId, name);
      return name;
    } catch (err) {
      log.warn("slack", `users.info failed for ${logContactTag(userId)}: ${errMsg(err)}`);
      return userId;
    }
  }
}
