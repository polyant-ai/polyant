// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ChannelType } from "../instances/channels.store.js";
import type { InstanceSlug } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { trackBackgroundTurn } from "./background-turns.js";
import { firstDelivery } from "./inbound-dedupe.js";
import { InboundOrder } from "./inbound-order.js";

const log = createLogger();

/**
 * One authenticated delivery from a messaging provider, taken as the provider
 * sent it. Preparing it (downloading media, transcribing a voice note, mapping
 * fields) is the receiver's job, later, so taking it costs nothing slow.
 */
export interface InboundDelivery<R = unknown> {
  instanceSlug: InstanceSlug;
  channelType: ChannelType;
  /**
   * The provider's id for this delivery, prefixed with the channel: a
   * redelivery carries the same one and is dropped. Absent: never dropped.
   */
  deliveryKey?: string;
  /**
   * The conversation the delivery belongs to, read from the payload alone
   * (`contactConversationId`). Absent when the delivery carries no message.
   */
  conversationKey?: string;
  /** The payload as received; plain JSON, so it can be kept and read again. */
  raw: R;
}

/**
 * The channel adapter's entry for a delivery: prepares what `raw` carries and
 * hands it to the conversation's turn through `ConversationIngress.order`.
 */
export type DeliveryReceiver<R> = (raw: R) => Promise<void>;

/** Hands a conversation's messages to its turn in the order they were accepted. */
export interface DeliveryOrder {
  /**
   * Prepare a message, then hand it off after the conversation's previous one.
   * Preparation runs concurrently; only the hand-off waits.
   */
  run<P, T>(conversationKey: string, prepare: () => Promise<P>, handOff: (prepared: P) => Promise<T>): Promise<T>;
}

/** Where the authenticated deliveries of the messaging channels go. */
export interface ConversationIngress {
  /**
   * Take one delivery. Resolves true once it is accepted, false when it is a
   * redelivery of one already accepted. The receiver then runs on its own, as
   * acknowledged work that shutdown waits for; its failure is logged, never
   * thrown to the caller.
   */
  accept<R>(delivery: InboundDelivery<R>, receive: DeliveryReceiver<R>): Promise<boolean>;
  /** The order receivers hand messages off in. */
  readonly order: DeliveryOrder;
}

/**
 * The default ingress: a delivery is accepted once its id is claimed
 * (`firstDelivery`), and its receiver runs at once in this process, handing
 * messages off in arrival order (`InboundOrder`) to the message coordinator.
 */
export function inProcessConversationIngress(): ConversationIngress {
  const order = new InboundOrder();
  return {
    order,
    async accept(delivery, receive) {
      if (delivery.deliveryKey && !(await firstDelivery(delivery.deliveryKey))) return false;
      trackBackgroundTurn(
        receive(delivery.raw).catch((err) =>
          log.error(delivery.channelType, `delivery processing failed for ${delivery.instanceSlug}`, err),
        ),
      );
      return true;
    },
  };
}

let ingress: ConversationIngress = inProcessConversationIngress();

/** The ingress every messaging channel hands its deliveries to. */
export function conversationIngress(): ConversationIngress {
  return ingress;
}

/** Send every later delivery to `next`. */
export function setConversationIngress(next: ConversationIngress): void {
  ingress = next;
}
