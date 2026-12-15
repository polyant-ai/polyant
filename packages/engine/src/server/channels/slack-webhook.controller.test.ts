// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { RawBodyRequest } from "@nestjs/common";
import type { Request } from "express";

const adapter = { verifyRequest: vi.fn(), handleInbound: vi.fn() };
vi.mock("../../channels/channel-manager.js", () => ({ channelManager: { getAdapter: () => adapter } }));
vi.mock("../../instances/channels.store.js", () => ({
  getChannelConfig: vi.fn().mockResolvedValue({ enabled: true }),
}));
vi.mock("../../instances/resolve-instance-id.js", () => ({
  resolveInstanceId: vi.fn().mockResolvedValue("instance-id"),
}));

const { SlackWebhookController } = await import("./slack-webhook.controller.js");
const { pendingBackgroundTurns, trackBackgroundTurn } = await import("../../channels/background-turns.js");

const challenge = { type: "url_verification", challenge: "challenge" };
const req = { rawBody: Buffer.from(JSON.stringify(challenge)) } as RawBodyRequest<Request>;
const callback = (eventId: string) => ({ type: "event_callback", event_id: eventId, event: { type: "app_mention" } });

describe("Slack webhook", () => {
  it("verifies the raw request before answering Slack's URL challenge", async () => {
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    adapter.handleInbound.mockReset().mockResolvedValue(undefined);

    await expect(new SlackWebhookController().receive("acme", "sig", "123", challenge, req)).resolves.toEqual({
      challenge: "challenge",
    });
    expect(adapter.verifyRequest).toHaveBeenCalledWith(req.rawBody, "sig", "123");
    expect(adapter.handleInbound).not.toHaveBeenCalled();
  });

  it("rejects a bad signature without taking the event", async () => {
    adapter.verifyRequest.mockReset().mockReturnValue(false);
    adapter.handleInbound.mockReset().mockResolvedValue(undefined);

    await expect(new SlackWebhookController().receive("acme", "bad", "123", callback("Ev1"), req)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(adapter.handleInbound).not.toHaveBeenCalled();
  });

  it("ignores a request that is not an event callback", async () => {
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    adapter.handleInbound.mockReset().mockResolvedValue(undefined);

    await expect(
      new SlackWebhookController().receive("acme", "sig", "123", { type: "app_rate_limited" }, req),
    ).resolves.toEqual({ status: "ignored" });
    expect(adapter.handleInbound).not.toHaveBeenCalled();
  });

  it("answers 200 once the event is accepted, without waiting for its turn", async () => {
    // `handleInbound` resolves when the event is accepted; the turn runs after
    // it. Slack resends an event it has not seen answered within 3 seconds, so
    // the answer must not wait for the turn.
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    adapter.handleInbound.mockReset().mockImplementation(async () => {
      trackBackgroundTurn(new Promise(() => {}));
    });

    await expect(new SlackWebhookController().receive("acme", "sig", "123", callback("Ev2"), req)).resolves.toEqual({
      status: "accepted",
    });
    expect(adapter.handleInbound).toHaveBeenCalledWith(callback("Ev2"));
  });

  it("does not answer before the event is accepted", async () => {
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    let accept!: () => void;
    adapter.handleInbound.mockReset().mockReturnValue(new Promise<void>((resolve) => (accept = resolve)));

    let answered = false;
    const answer = new SlackWebhookController()
      .receive("acme", "sig", "123", callback("Ev3"), req)
      .then(() => (answered = true));
    await vi.waitFor(() => expect(adapter.handleInbound).toHaveBeenCalled());
    await Promise.resolve();
    expect(answered).toBe(false);

    accept();
    await answer;
    expect(answered).toBe(true);
  });

  it("leaves the turn of an accepted event for shutdown to wait on", async () => {
    // Once answered 200, Slack never delivers the event again: the turn the
    // acceptance started is acknowledged work that shutdown waits for.
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    let finish!: () => void;
    adapter.handleInbound.mockReset().mockImplementation(async () => {
      trackBackgroundTurn(new Promise<void>((resolve) => (finish = resolve)));
    });
    const before = pendingBackgroundTurns();

    await new SlackWebhookController().receive("acme", "sig", "123", callback("Ev4"), req);
    expect(pendingBackgroundTurns()).toBe(before + 1);

    finish();
    await vi.waitFor(() => expect(pendingBackgroundTurns()).toBe(before));
  });

  it("answers 503 when the event cannot be accepted, so Slack delivers it again", async () => {
    adapter.verifyRequest.mockReset().mockReturnValue(true);
    adapter.handleInbound.mockReset().mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(new SlackWebhookController().receive("acme", "sig", "123", callback("Ev5"), req)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining("event not accepted for acme — boom"));
    error.mockRestore();
  });
});
