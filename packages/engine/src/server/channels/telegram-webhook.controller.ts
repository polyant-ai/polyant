// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, timingSafeEqual } from "node:crypto";
import { Body, Controller, Headers, HttpCode, NotFoundException, Param, Post } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { Public } from "../../auth/decorators/public.decorator.js";
import { telegramConversationKey, type TelegramAdapter } from "../../channels/adapters/telegram/index.js";
import { inboundIngress } from "../../channels/inbound-ingress.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { channelWebhookTracker, requireLiveAdapter } from "./live-adapter.js";

const UNAVAILABLE = "Telegram webhook unavailable";

@Controller("webhooks/telegram")
export class TelegramWebhookController {
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000, getTracker: channelWebhookTracker("telegram") } })
  @Post(":instanceSlug")
  @HttpCode(200)
  async receive(
    @Param("instanceSlug") instanceSlug: string,
    @Headers("x-telegram-bot-api-secret-token") secret: string | undefined,
    @Body() update: unknown,
  ): Promise<{ status: string }> {
    const { adapter } = await requireLiveAdapter<TelegramAdapter>(instanceSlug, "telegram", { message: UNAVAILABLE });
    const expected = createHash("sha256").update(adapter.webhookSecret).digest();
    const received = createHash("sha256").update(secret ?? "").digest();
    if (!secret || !timingSafeEqual(expected, received)) {
      throw new NotFoundException(UNAVAILABLE);
    }
    if (typeof update !== "object" || update === null || typeof (update as { update_id?: unknown }).update_id !== "number") {
      throw new NotFoundException(UNAVAILABLE);
    }
    // Handed to the ingress and acknowledged, as the Slack and Twilio webhooks do:
    // the turn can take longer than Telegram waits (a voice note is downloaded and
    // transcribed before the agent even starts), and an unanswered update is
    // delivered again. The ingress keeps the update before this answers.
    const conversationKey = telegramConversationKey(update);
    if (conversationKey === null) return { status: "accepted" };
    await inboundIngress().accept({
      instanceSlug: asInstanceSlug(instanceSlug),
      channelType: "telegram",
      conversationKey,
      deliveryId: adapter.deliveryIdOf(update as { update_id: number }),
      payload: update,
    });
    return { status: "accepted" };
  }
}
