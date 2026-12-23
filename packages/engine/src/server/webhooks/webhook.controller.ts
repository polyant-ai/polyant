// SPDX-License-Identifier: AGPL-3.0-or-later

import { Controller, Post, Param, Body, Headers, HttpCode, UnauthorizedException } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { timingSafeEqual } from "crypto";
import { findByWebhookToken, type EventSource } from "../../webhooks/webhook-sources.store.js";
import { agentConfigSource, servingConfigRef } from "../../instances/config-source/config-source.js";
import { matchEvent } from "../../webhooks/webhook-matcher.js";
import { insertEvent } from "../../webhooks/webhook-backlog.store.js";
import { claimWebhookDelivery, releaseWebhookDelivery } from "../../webhooks/webhook-deliveries.store.js";
import { triggerConversation } from "../../webhooks/webhook-engine.js";
import { resolveInstanceSlug } from "../../instances/resolve-instance-id.js";
import { resolveAgentActive } from "../../instances/instance-meta.js";
import { Public } from "../../auth/decorators/public.decorator.js";
import { emitWebhook } from "../../activity-stream/emitters/emit-webhook.js";
import { resolveInstanceMeta } from "../../activity-stream/emit-helpers.js";
import type { InstanceUuid } from "../../instances/identifiers.js";
import { trackBackgroundTurn } from "../../channels/background-turns.js";
import { createLogger } from "../../utils/create-logger.js";

const webhookLog = createLogger();

const MAX_PAYLOAD_BYTES = 65_536;

/**
 * Per-source webhook auth: the sender must present the source's `authKey`
 * (stored in the encrypted `config`) as `Authorization: Bearer <key>`.
 * Timing-safe to avoid leaking the secret through comparison timing.
 */
function bearerMatches(authHeader: string | undefined, expected: string): boolean {
  if (!authHeader) return false;
  // RFC 7235: the auth-scheme token is case-insensitive — accept "bearer" in
  // any case. Only the scheme is normalized; the key bytes are compared as-is.
  if (authHeader.slice(0, 7).toLowerCase() !== "bearer ") return false;
  const provided = Buffer.from(authHeader.slice(7), "utf-8");
  const exp = Buffer.from(expected, "utf-8");
  return provided.length === exp.length && timingSafeEqual(provided, exp);
}

@Controller("webhooks")
export class WebhookController {
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Public()
  @Post(":webhookToken")
  @HttpCode(200)
  async receiveEvent(
    @Param("webhookToken") webhookToken: string,
    @Body() payload: Record<string, unknown>,
    @Headers("authorization") authHeader?: string,
    @Headers("idempotency-key") idempotencyKey?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const safePayload = payload ?? {};
    if (JSON.stringify(safePayload).length > MAX_PAYLOAD_BYTES) {
      return { ok: false, error: "payload too large" };
    }

    const result = await findByWebhookToken(webhookToken);
    // Unknown token: stay silent and return 200 so a caller cannot probe which
    // tokens exist (tokens are 32-byte random — not enumerable regardless).
    if (!result) {
      webhookLog.warn("Webhook", `unknown token ${webhookToken.slice(0, 8)}...`);
      return { ok: true };
    }

    // Fail closed: if the config can't be decrypted we can't tell whether the
    // source requires auth, so drop rather than process a possibly-protected
    // source unauthenticated. Return 200 like the unknown-token case (no probe).
    if (result.configReadable === false) {
      webhookLog.warn("Webhook", `unreadable config for source "${result.source.name}", dropping`);
      return { ok: true };
    }

    // Per-source auth gate. A source with an `authKey` configured requires the
    // sender to present it; no key = open, backward-compatible. ponytail: 401 on
    // mismatch aids legit-sender setup — the 401-vs-200 signal is moot because a
    // caller reaching this branch already holds a valid (unguessable) token.
    const expectedKey = typeof result.source.config.authKey === "string" ? result.source.config.authKey : "";
    if (expectedKey && !bearerMatches(authHeader, expectedKey)) {
      webhookLog.warn("Webhook", `invalid credentials for source "${result.source.name}"`);
      throw new UnauthorizedException("Invalid webhook credentials");
    }

    // A sender that retries after a timeout sends the same Idempotency-Key: the
    // redelivery is acknowledged and not processed again, so the matcher does
    // not run twice and the contact gets one proactive message. A request
    // without the header is processed every time, as before.
    if (idempotencyKey && !(await claimWebhookDelivery(result.source.id, idempotencyKey))) {
      webhookLog.info("Webhook", `redelivered event for source "${result.source.name}", already processed`);
      return { ok: true };
    }

    // Answered before the event is processed; shutdown waits for it (see background-turns).
    // An event dropped without being processed gives its key back, so the sender's
    // resend after the cause is fixed (a definition, the source switch) is processed.
    const processing = this.processEvent(result, safePayload)
      .catch((err) => {
        webhookLog.error("Webhook", "processing error", err);
        return false;
      })
      .then((processed) => {
        if (!processed && idempotencyKey) return releaseWebhookDelivery(result.source.id, idempotencyKey);
      })
      .catch((err) => webhookLog.error("Webhook", "could not release the delivery key", err));
    trackBackgroundTurn(processing);

    return { ok: true };
  }

  /** Whether the event was taken up: routed to a conversation or queued for the Room. */
  private async processEvent(
    result: { source: EventSource; instanceId: InstanceUuid },
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const { source, instanceId } = result;
    // The token names the source and its agent from the table, with the auth key
    // checked above: credentials. What the source does is configuration, read
    // under the ref serving the agent's traffic; a source that configuration
    // lacks is dropped as a disabled one.
    const slug = await resolveInstanceSlug(instanceId);
    if (!slug) {
      webhookLog.warn("Webhook", `instance not found for ID ${instanceId}`);
      return false;
    }
    const configRef = await servingConfigRef(slug);
    const served = await agentConfigSource().eventSource(instanceId, source.id, configRef);
    if (!served?.enabled) {
      webhookLog.info("Webhook", `source "${source.name}" disabled, dropping`);
      return false;
    }

    const definitions = served.definitions;
    if (definitions.length === 0) {
      webhookLog.info("Webhook", `no definitions for source "${source.name}", dropping`);
      return false;
    }

    // Dropped like a disabled source: the sender is answered 200 and the key is
    // given back, so a resend after the agent is activated is processed.
    if (!(await resolveAgentActive(slug))) {
      webhookLog.info("Webhook", `agent of source "${source.name}" is not active, dropping`);
      return false;
    }

    const matched = await matchEvent(payload, definitions, slug, served.sourceType);
    if (!matched) {
      webhookLog.info("Webhook", `no match for source "${source.name}", dropping`);
      return false;
    }

    // Activity-stream emit: matched events only — probes and unknown payloads
    // stay silent (intentional, prevents the panel from filling with noise).
    // Fire-and-forget; payload digest is keys + size, never raw values.
    resolveInstanceMeta(slug)
      .then((instance) => {
        emitWebhook({
          sourceName: source.name,
          definitionName: matched.name,
          action: matched.action,
          payload,
          instance,
        });
      })
      .catch(() => {
        /* resolveInstanceMeta swallows internally; guard the chain */
      });

    // Route based on action type
    if (matched.action === "conversation") {
      // Trigger immediate conversation — no backlog, no Room required
      trackBackgroundTurn(
        triggerConversation(instanceId, slug, matched, payload, configRef).catch((err) =>
          webhookLog.error("Webhook", `conversation trigger failed for "${matched.name}"`, err),
        ),
      );
      webhookLog.info("Webhook", `matched "${matched.name}" → triggering conversation`);
      return true;
    }

    // Default: backlog action — requires Room to be enabled
    const room = await agentConfigSource().room(slug, configRef);
    if (!room?.enabled) {
      webhookLog.info("Webhook", `room disabled for instance, dropping backlog event`);
      return false;
    }

    const eventId = await insertEvent(instanceId, matched.id, payload);
    if (!eventId) {
      webhookLog.warn("Webhook", `backlog cap reached, dropping matched "${matched.name}"`);
      return false;
    }
    webhookLog.info("Webhook", `matched "${matched.name}", backlog ID: ${eventId}`);
    return true;
  }
}
