// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A delivery whose send fails with a provider message naming the recipient:
 * the engine log at its normal level carries the error's kind, never the number.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendOutbound, deliveryThrew } = vi.hoisted(() => ({
  sendOutbound: vi.fn(),
  deliveryThrew: vi.fn(async () => "pending"),
}));

vi.mock("../channels/channel-manager.js", () => ({
  channelManager: { sendOutbound },
  OutboundSuppressedError: class OutboundSuppressedError extends Error {},
}));
vi.mock("./deliveries.store.js", () => ({
  admitDelivery: vi.fn(async () => "admitted"),
  deliveryThrew,
  DELIVERY_LEASE_MS: 60_000,
  markDeliverySent: vi.fn(async () => true),
  recordDelivery: vi.fn(async () => false),
  renewDeliveryLease: vi.fn(async () => true),
}));

import { processDelivery } from "./delivery.js";
import type { ScheduledDelivery } from "./schema.js";

const NUMBER = "+393331234567";

/** Twilio's error for an invalid recipient, as its SDK throws it. */
function twilioInvalidNumber(): Error {
  const err = new Error(`The 'To' number ${NUMBER} is not a valid phone number.`);
  err.name = "RestException";
  Object.assign(err, { code: 21211, status: 400 });
  return err;
}

const delivery = {
  id: "d1",
  taskId: "t1",
  runId: "r1",
  instanceId: "acme",
  channel: "whatsapp",
  target: NUMBER,
  text: "Reminder",
  state: "pending",
} as ScheduledDelivery;

describe("processDelivery logging", () => {
  /** The warn and error lines (stderr); a debug line goes to stdout. */
  let written: string;

  beforeEach(() => {
    written = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => ((written += String(chunk)), true));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });

  afterEach(() => vi.restoreAllMocks());

  it("logs a failed send by its kind and code, without the provider's message", async () => {
    sendOutbound.mockRejectedValueOnce(twilioInvalidNumber());

    await processDelivery(delivery, "token");

    expect(deliveryThrew).toHaveBeenCalled();
    expect(written).toContain("delivery d1 (whatsapp) threw");
    expect(written).toContain("RestException 21211 (HTTP 400)");
    expect(written).not.toContain(NUMBER);
  });
});
