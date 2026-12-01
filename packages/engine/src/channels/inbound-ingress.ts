// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InstanceSlug } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { firstDelivery } from "./inbound-dedupe.js";
import { trackBackgroundTurn } from "./background-turns.js";
import type { ConversationAuthority } from "./turn-authority.js";

const log = createLogger();

/** The channels whose inbound messages arrive in bursts and go through the message coordinator. */
export type IngressChannel = "whatsapp" | "telegram";

/**
 * One authenticated inbound message as its webhook received it, before any
 * preparation (media download, transcription): plain data, so it can be stored
 * and processed later or elsewhere.
 */
export interface InboundDelivery {
  /**
   * The ingress's own id for this delivery, when it keeps one (a durable inbox
   * row). It follows the message into the turn (`IncomingMessage.deliveryRef`),
   * so the ingress learns which deliveries a turn answered. Absent by default.
   */
  id?: string;
  instanceSlug: InstanceSlug;
  channelType: IngressChannel;
  /** Which conversation it belongs to, computed from the payload alone. */
  conversationKey: string;
  /** The provider's id for this delivery (a redelivery carries the same one), when it has one. */
  deliveryId?: string;
  /** What the channel's adapter processes (`processInbound`). */
  payload: unknown;
}

/** What the ingress hands along with a delivery to the process that processes it. */
export interface InboundProcessing {
  /** The authority over the delivery's conversation; absent: every effect is allowed (one process). */
  authority?: ConversationAuthority;
}

/** Processes a delivery on this process: its channel adapter prepares it and hands it to the pipeline. */
export type InboundProcessor = (delivery: InboundDelivery, processing?: InboundProcessing) => Promise<void>;

/**
 * Where a webhook hands an inbound message, before answering the provider.
 *
 * The default processes it in this process right away, as the engine always
 * did: a redelivery is dropped, the rest is prepared and answered in the
 * background. A deployment that runs several engine processes replaces it
 * (`setInboundIngress`) with one that keeps every message of a conversation on
 * one process.
 */
export interface InboundIngress {
  accept(delivery: InboundDelivery): Promise<void>;
}

let processor: InboundProcessor | null = null;

/** Wired once at boot by the channel manager. */
export function setInboundProcessor(next: InboundProcessor): void {
  processor = next;
}

/** Process a delivery on this process now. Ingress implementations call it. */
export function processInboundHere(delivery: InboundDelivery, processing?: InboundProcessing): Promise<void> {
  if (!processor) return Promise.reject(new Error("inbound processor not set"));
  return processor(delivery, processing);
}

export const localInboundIngress: InboundIngress = {
  async accept(delivery) {
    if (
      delivery.deliveryId &&
      !(await firstDelivery(`${delivery.channelType}:${delivery.instanceSlug}:${delivery.deliveryId}`))
    ) {
      return;
    }
    trackBackgroundTurn(
      processInboundHere(delivery).catch((err) =>
        log.error(delivery.channelType, `processing an inbound message failed for ${delivery.instanceSlug}`, err),
      ),
    );
  },
};

let ingress: InboundIngress = localInboundIngress;

export function setInboundIngress(next: InboundIngress): void {
  ingress = next;
}

export function inboundIngress(): InboundIngress {
  return ingress;
}
