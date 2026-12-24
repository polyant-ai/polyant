// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The conversation ingress takes every authenticated delivery of the messaging
 * channels as the provider sent it. The default accepts a delivery by claiming
 * its id, runs the channel's receiver at once as acknowledged work, and hands
 * a conversation's messages off in arrival order. Another ingress can take the
 * same deliveries: each adapter hands it the raw payload and the conversation
 * read from the payload alone, and reads the payload only when the ingress
 * runs its receiver.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { handleUpdate, processEvent } = vi.hoisted(() => ({ handleUpdate: vi.fn(), processEvent: vi.fn() }));
vi.mock("grammy", () => ({
  Bot: class {
    api = { setWebhook: vi.fn(async () => true) };
    init = vi.fn(async () => undefined);
    on = vi.fn();
    handleUpdate = handleUpdate;
  },
}));
vi.mock("@slack/bolt", () => ({
  webApi: {
    WebClient: class {
      auth = { test: vi.fn(async () => ({ user_id: "UBOT" })) };
    },
    retryPolicies: {},
  },
  App: class {
    message = vi.fn();
    event = vi.fn();
    processEvent = processEvent;
  },
}));

import { asInstanceSlug } from "../instances/identifiers.js";
import { drainBackgroundTurns, pendingBackgroundTurns } from "./background-turns.js";
import {
  conversationIngress,
  inProcessConversationIngress,
  setConversationIngress,
  type ConversationIngress,
  type DeliveryReceiver,
  type InboundDelivery,
} from "./conversation-ingress.js";
import { resetInboundDedupe } from "./inbound-dedupe.js";
import { TelegramAdapter } from "./adapters/telegram/index.js";
import { SlackAdapter } from "./adapters/slack/index.js";

const SHOP = asInstanceSlug("shop");

describe("the default conversation ingress", () => {
  beforeEach(() => resetInboundDedupe());

  it("runs the receiver of a first delivery once, and drops its redelivery", async () => {
    const ingress = inProcessConversationIngress();
    const receive = vi.fn(async () => undefined);
    const delivery: InboundDelivery<{ n: number }> = {
      instanceSlug: SHOP,
      channelType: "telegram",
      deliveryKey: "telegram:k:1",
      conversationKey: "shop:telegram:42",
      raw: { n: 1 },
    };

    await expect(ingress.accept(delivery, receive)).resolves.toBe(true);
    await expect(ingress.accept({ ...delivery }, receive)).resolves.toBe(false);

    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive).toHaveBeenCalledWith({ n: 1 });
  });

  it("never drops a delivery that carries no id", async () => {
    const ingress = inProcessConversationIngress();
    const receive = vi.fn(async () => undefined);
    const delivery: InboundDelivery = { instanceSlug: SHOP, channelType: "whatsapp", raw: {} };

    await ingress.accept(delivery, receive);
    await ingress.accept(delivery, receive);

    expect(receive).toHaveBeenCalledTimes(2);
  });

  it("answers once accepted, and shutdown waits for the receiver", async () => {
    const ingress = inProcessConversationIngress();
    let finish!: () => void;
    const receive: DeliveryReceiver<unknown> = () => new Promise<void>((resolve) => (finish = resolve));

    await ingress.accept({ instanceSlug: SHOP, channelType: "slack", raw: {} }, receive);

    expect(pendingBackgroundTurns()).toBeGreaterThan(0);
    finish();
    await expect(drainBackgroundTurns(1_000)).resolves.toEqual({ pending: 0 });
  });

  it("keeps a receiver's failure to itself", async () => {
    const ingress = inProcessConversationIngress();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(
      ingress.accept({ instanceSlug: SHOP, channelType: "slack", raw: {} }, async () => {
        throw new Error("boom");
      }),
    ).resolves.toBe(true);
    await drainBackgroundTurns(1_000);
  });

  it("hands one conversation's messages off in arrival order, whichever is ready first", async () => {
    const { order } = inProcessConversationIngress();
    const handedOff: string[] = [];
    let finishSlow!: () => void;
    const slow = order.run(
      "shop:telegram:42",
      () => new Promise<string>((resolve) => (finishSlow = () => resolve("voice"))),
      async (p) => void handedOff.push(p),
    );
    const fast = order.run("shop:telegram:42", async () => "text", async (p) => void handedOff.push(p));
    const other = order.run("shop:telegram:7", async () => "other", async (p) => void handedOff.push(p));
    await other;
    finishSlow();
    await Promise.all([slow, fast]);

    expect(handedOff).toEqual(["other", "voice", "text"]);
  });
});

describe("adapters hand raw deliveries to the ingress", () => {
  const accepted: Array<{ delivery: InboundDelivery; receive: DeliveryReceiver<unknown> }> = [];
  const recording: ConversationIngress = {
    order: inProcessConversationIngress().order,
    async accept(delivery, receive) {
      accepted.push({ delivery, receive: receive as DeliveryReceiver<unknown> });
      return true;
    },
  };
  const original = conversationIngress();

  beforeEach(() => {
    accepted.length = 0;
    handleUpdate.mockReset().mockResolvedValue(undefined);
    processEvent.mockReset().mockResolvedValue(undefined);
    setConversationIngress(recording);
  });
  afterEach(() => setConversationIngress(original));

  it("Telegram: the update as sent, keyed on its chat, read only when the ingress runs the receiver", async () => {
    const adapter = new TelegramAdapter(SHOP, { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(vi.fn());
    const update = { update_id: 9, message: { message_id: 1, chat: { id: 42, type: "private" }, text: "ciao" } };

    await adapter.handleInbound(update as never);

    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.delivery).toEqual({
      instanceSlug: SHOP,
      channelType: "telegram",
      deliveryKey: expect.stringMatching(/^telegram:.+:9$/),
      conversationKey: "shop:telegram:42",
      raw: update,
    });
    expect(handleUpdate).not.toHaveBeenCalled();

    await accepted[0]!.receive(JSON.parse(JSON.stringify(update)));
    expect(handleUpdate).toHaveBeenCalledWith(update);
  });

  it("Slack: the event callback as sent, keyed on the DM or on the mention's thread", async () => {
    const adapter = new SlackAdapter(SHOP, { botToken: "fixture", signingSecret: "s" });
    await adapter.initialize(vi.fn());
    const dm = { type: "event_callback", event_id: "Ev1", event: { type: "message", channel_type: "im", channel: "D1", ts: "1.0" } };
    const mention = { type: "event_callback", event_id: "Ev2", event: { type: "app_mention", channel: "C1", ts: "2.0", thread_ts: "1.5" } };

    await adapter.handleInbound(dm);
    await adapter.handleInbound(mention);

    expect(accepted.map((a) => a.delivery.conversationKey)).toEqual(["shop:slack:D1", "shop:slack:C1:1.5"]);
    expect(accepted.map((a) => a.delivery.deliveryKey)).toEqual(["slack:shop:Ev1", "slack:shop:Ev2"]);
    expect(processEvent).not.toHaveBeenCalled();

    await accepted[1]!.receive(mention);
    expect(processEvent).toHaveBeenCalledWith({ body: mention, ack: expect.any(Function) });
  });
});
