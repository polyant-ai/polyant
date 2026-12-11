// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The plain-text fallback of a Telegram send. It runs only when Telegram
 * answered that it rejected the formatting, so the message was surely not
 * sent. After any other error the send may have gone through, and sending it
 * again would put the same text in the chat twice.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { asInstanceSlug } from "../../../instances/identifiers.js";

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));
vi.mock("grammy", () => ({
  Bot: class {
    api = {
      sendMessage,
      setWebhook: vi.fn(async () => true),
      deleteWebhook: vi.fn(async () => true),
      getWebhookInfo: vi.fn(async () => ({ url: "", allowed_updates: [] })),
    };
    init = vi.fn(async () => undefined);
    on = vi.fn();
    handleUpdate = vi.fn();
  },
}));

import { TelegramAdapter } from "./index.js";

async function startedAdapter(): Promise<TelegramAdapter> {
  const adapter = new TelegramAdapter(
    asInstanceSlug("shop"),
    { botToken: "fixture", webhookSecret: "channel-secret" },
    "https://engine.test/webhooks/telegram/shop",
  );
  await adapter.initialize(vi.fn());
  return adapter;
}

const apiError = (code: number): Error =>
  Object.assign(new Error(`Call to 'sendMessage' failed! (${code})`), { error_code: code });

describe("Telegram send fallback", () => {
  beforeEach(() => sendMessage.mockReset());

  it("sends plain text once when Telegram rejects the formatting", async () => {
    sendMessage.mockRejectedValueOnce(apiError(400)).mockResolvedValueOnce({});
    const adapter = await startedAdapter();

    await adapter.sendMessage("42", { text: "hello" });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]).toEqual(["42", "hello"]);
  });

  it.each([
    ["a network error with no answer", new Error("socket hang up")],
    ["a rate limit", apiError(429)],
    ["a server error", apiError(502)],
  ])("does not send the chunk again after %s", async (_label, err) => {
    sendMessage.mockRejectedValueOnce(err);
    const adapter = await startedAdapter();

    await expect(adapter.sendMessage("42", { text: "hello" })).rejects.toBe(err);

    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
