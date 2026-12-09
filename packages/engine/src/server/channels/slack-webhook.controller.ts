// SPDX-License-Identifier: AGPL-3.0-or-later

import { Body, Controller, Headers, HttpCode, NotFoundException, Param, Post, Req, ServiceUnavailableException } from "@nestjs/common";
import type { RawBodyRequest } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request } from "express";
import { Public } from "../../auth/decorators/public.decorator.js";
import type { SlackAdapter } from "../../channels/adapters/slack/index.js";
import { channelWebhookTracker, requireLiveAdapter } from "./live-adapter.js";
import { createLogger } from "../../utils/create-logger.js";

const log = createLogger();

const UNAVAILABLE = "Slack webhook unavailable";

@Controller("webhooks/slack")
export class SlackWebhookController {
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000, getTracker: channelWebhookTracker("slack") } })
  @Post(":instanceSlug")
  @HttpCode(200)
  async receive(
    @Param("instanceSlug") instanceSlug: string,
    @Headers("x-slack-signature") signature: string | undefined,
    @Headers("x-slack-request-timestamp") timestamp: string | undefined,
    @Body() body: unknown,
    @Req() req: RawBodyRequest<Request>,
  ): Promise<{ challenge: string } | { status: string }> {
    const { adapter } = await requireLiveAdapter<SlackAdapter>(instanceSlug, "slack", { message: UNAVAILABLE });
    if (!signature || !timestamp || !req.rawBody || !adapter.verifyRequest(req.rawBody, signature, timestamp)) {
      throw new NotFoundException(UNAVAILABLE);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new NotFoundException(UNAVAILABLE);
    }
    const event = body as Record<string, unknown>;
    if (event.type === "url_verification" && typeof event.challenge === "string") {
      return { challenge: event.challenge };
    }
    if (event.type !== "event_callback") return { status: "ignored" };
    // Answered once the event is accepted, not when it has been answered: the
    // turn runs after the acknowledgement, as work shutdown waits for, because
    // Slack waits only 3 seconds. An event that could not be accepted answers
    // 503, so Slack delivers it again with the same `event_id`; a retry of an
    // event already accepted (one whose answer came too late) is dropped by its
    // `event_id`.
    try {
      await adapter.handleInbound(event);
    } catch (error) {
      log.error("slack", `event not accepted for ${instanceSlug}`, error);
      throw new ServiceUnavailableException("Slack event not accepted, try again");
    }
    return { status: "accepted" };
  }
}
