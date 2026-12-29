// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import type { Response } from "express";

vi.mock("./instance-api-key-auth.js", () => ({ validateInstanceApiKey: vi.fn() }));

import { InstanceChatStreamController } from "./instance-chat-stream.controller.js";
import { OpenAIService } from "./openai.service.js";

/** The channel id each route hands to the pipeline for the same `chat_id`. */
async function channelId(route: "stream" | "playground"): Promise<string> {
  const service = new OpenAIService();
  let seen = "";
  service.setStreamMessageHandler(async (message) => {
    seen = message.channelId;
    return { fullStream: (async function* () {})(), completed: Promise.resolve({ text: "" }) } as never;
  });
  const res = { setHeader: vi.fn(), setTimeout: vi.fn(), write: vi.fn(() => true), end: vi.fn(), on: vi.fn(), once: vi.fn() } as unknown as Response;
  const controller = new InstanceChatStreamController(service);
  const body = { messages: [{ role: "user", content: "hi" }], chat_id: "customer-42" };
  if (route === "stream") await controller.stream("demo", body, { headers: {} } as never, res);
  else await controller.playground("demo", body, res);
  return seen;
}

describe("playground conversations", () => {
  it("cannot be the Web channel's conversation of the same chat_id", async () => {
    expect(await channelId("stream")).toBe("api-customer-42");
    expect(await channelId("playground")).toBe("playground-customer-42");
  });
});
