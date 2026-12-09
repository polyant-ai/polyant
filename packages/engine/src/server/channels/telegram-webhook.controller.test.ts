// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";

const handleInbound = vi.fn().mockResolvedValue(undefined);
vi.mock("../../channels/channel-manager.js", () => ({
  channelManager: {
    getAdapter: () => ({ webhookSecret: "per-channel-random-secret", handleInbound }),
  },
}));
vi.mock("../../instances/channels.store.js", () => ({
  getChannelConfig: vi.fn().mockResolvedValue({ enabled: true }),
}));
vi.mock("../../instances/resolve-instance-id.js", () => ({
  resolveInstanceId: vi.fn().mockResolvedValue("instance-id"),
}));

const { TelegramWebhookController } = await import("./telegram-webhook.controller.js");
const { pendingBackgroundTurns, trackBackgroundTurn } = await import("../../channels/background-turns.js");

describe("Telegram webhook", () => {
  it("rejects a wrong secret and forwards a valid update", async () => {
    const controller = new TelegramWebhookController();
    handleInbound.mockReset().mockResolvedValue(undefined);
    await expect(controller.receive("agent", "wrong", { update_id: 7 })).rejects.toBeInstanceOf(NotFoundException);
    expect(handleInbound).not.toHaveBeenCalled();

    const secret = "per-channel-random-secret";
    await expect(controller.receive("agent", secret, { update_id: 7 })).resolves.toEqual({ status: "accepted" });
    expect(handleInbound).toHaveBeenCalledWith({ update_id: 7 });
  });

  it("answers 200 once the update is accepted, without waiting for its turn", async () => {
    // `handleInbound` resolves when the update is accepted; the turn (download,
    // transcription, the agent) runs after it. Telegram resends an update its
    // webhook has not answered, so the answer must not wait for the turn.
    const controller = new TelegramWebhookController();
    handleInbound.mockReset().mockImplementation(async () => {
      trackBackgroundTurn(new Promise(() => {}));
    });
    const secret = "per-channel-random-secret";

    await expect(controller.receive("agent", secret, { update_id: 8 })).resolves.toEqual({ status: "accepted" });
    expect(handleInbound).toHaveBeenCalledWith({ update_id: 8 });
  });

  it("leaves the turn of an accepted update for shutdown to wait on", async () => {
    // Once answered 200, Telegram never delivers the update again: the turn the
    // acceptance started is acknowledged work that shutdown waits for.
    const controller = new TelegramWebhookController();
    let finish!: () => void;
    handleInbound.mockReset().mockImplementation(async () => {
      trackBackgroundTurn(new Promise<void>((resolve) => (finish = resolve)));
    });
    const secret = "per-channel-random-secret";
    const before = pendingBackgroundTurns();

    await controller.receive("agent", secret, { update_id: 10 });
    expect(pendingBackgroundTurns()).toBe(before + 1);

    finish();
    await vi.waitFor(() => expect(pendingBackgroundTurns()).toBe(before));
  });

  it("answers 503 when the update cannot be accepted, so Telegram delivers it again", async () => {
    const controller = new TelegramWebhookController();
    const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    handleInbound.mockReset().mockRejectedValue(new Error("boom"));
    const secret = "per-channel-random-secret";

    await expect(controller.receive("agent", secret, { update_id: 9 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("update not accepted for agent — boom"));
    error.mockRestore();
  });
});
