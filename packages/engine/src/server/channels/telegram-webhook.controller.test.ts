// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { NotFoundException } from "@nestjs/common";

const handleInbound = vi.fn().mockResolvedValue(undefined);
const adapter = {
  webhookSecret: "per-channel-random-secret",
  processInbound: handleInbound,
  deliveryIdOf: (u: { update_id: number }) => String(u.update_id),
};
vi.mock("../../channels/channel-manager.js", () => ({
  channelManager: { getAdapter: () => adapter },
}));
vi.mock("../../instances/channels.store.js", () => ({
  getChannelConfig: vi.fn().mockResolvedValue({ enabled: true }),
}));
vi.mock("../../instances/resolve-instance-id.js", () => ({
  resolveInstanceId: vi.fn().mockResolvedValue("instance-id"),
}));

const { TelegramWebhookController } = await import("./telegram-webhook.controller.js");
const { pendingBackgroundTurns } = await import("../../channels/background-turns.js");
const { setInboundProcessor } = await import("../../channels/inbound-ingress.js");
const { resetInboundDedupe } = await import("../../channels/inbound-dedupe.js");
resetInboundDedupe();
// The channel manager is stubbed: the ingress hands deliveries to the adapter directly.
setInboundProcessor((delivery) => adapter.processInbound(delivery.payload));

/**
 * A message update in chat 42. The ids start at a random point: the ingress
 * deduplicates them in the database, which outlives one run of this file.
 */
const firstUpdateId = Math.floor(Math.random() * 1e12);
const update = (n: number) => ({ update_id: firstUpdateId + n, message: { chat: { id: 42 } } });

describe("Telegram webhook", () => {
  it("rejects a wrong secret and forwards a valid update", async () => {
    const controller = new TelegramWebhookController();
    handleInbound.mockClear();
    await expect(controller.receive("agent", "wrong", update(7))).rejects.toBeInstanceOf(NotFoundException);
    expect(handleInbound).not.toHaveBeenCalled();

    const secret = "per-channel-random-secret";
    await expect(controller.receive("agent", secret, update(7))).resolves.toEqual({ status: "accepted" });
    expect(handleInbound).toHaveBeenCalledWith(update(7));
  });

  it("acknowledges before the turn finishes, so Telegram does not deliver the update again", async () => {
    // Telegram resends an update its webhook has not answered; the handler used
    // to await the whole turn (download, transcription, the agent) first.
    const controller = new TelegramWebhookController();
    handleInbound.mockReset().mockReturnValue(new Promise(() => {}));
    const secret = "per-channel-random-secret";

    await expect(controller.receive("agent", secret, update(8))).resolves.toEqual({ status: "accepted" });
    expect(handleInbound).toHaveBeenCalledWith(update(8));
  });

  it("leaves the acknowledged turn for shutdown to wait on", async () => {
    // Once answered 200, Telegram never delivers the update again: a turn the
    // shutdown sequence cut off after the HTTP server closed was lost.
    const controller = new TelegramWebhookController();
    let finish!: () => void;
    handleInbound.mockReset().mockReturnValue(new Promise<void>((r) => (finish = r)));
    const secret = "per-channel-random-secret";
    const before = pendingBackgroundTurns();

    await controller.receive("agent", secret, update(10));
    expect(pendingBackgroundTurns()).toBe(before + 1);

    finish();
    await vi.waitFor(() => expect(pendingBackgroundTurns()).toBe(before));
  });

  it("acknowledges and drops an update it does not handle", async () => {
    const controller = new TelegramWebhookController();
    handleInbound.mockClear();

    await expect(
      controller.receive("agent", "per-channel-random-secret", { update_id: 11, callback_query: {} }),
    ).resolves.toEqual({ status: "accepted" });
    expect(handleInbound).not.toHaveBeenCalled();
  });

  it("answers 200 even when processing the update fails", async () => {
    const controller = new TelegramWebhookController();
    const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    handleInbound.mockReset().mockRejectedValue(new Error("boom"));
    const secret = "per-channel-random-secret";

    await expect(controller.receive("agent", secret, update(9))).resolves.toEqual({ status: "accepted" });
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(expect.stringContaining("processing an inbound message failed for agent — boom")),
    );
    error.mockRestore();
  });
});
