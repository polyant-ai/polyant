// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Slack and Telegram sends after a failure, against a local stand-in for both
 * APIs: the real SDKs build the requests and map the errors, only the host is
 * rewritten. The same cases for Twilio are in `twilio-client.retry.test.ts`.
 */

import { createServer, type IncomingMessage as HttpRequest, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { drainBackgroundTurns } from "../background-turns.js";
import { resetInboundDedupe } from "../inbound-dedupe.js";
import type { ChannelAdapter, MessageHandler } from "../types.js";

const fake = vi.hoisted(() => ({ base: "" }));

vi.mock("grammy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("grammy")>();
  class Bot extends actual.Bot {
    constructor(token: string) {
      super(token, { client: { apiRoot: fake.base } });
    }
  }
  return { ...actual, Bot };
});

import { SlackAdapter } from "./slack/index.js";
import { TelegramAdapter } from "./telegram/index.js";

type Reply = (req: HttpRequest, res: ServerResponse) => void;

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
/** The provider took the message, but the connection drops before its answer. */
const dropAfterReceiving: Reply = (req) => req.socket.destroy();

/** Answers of the calls that are not a send. */
const reads: Record<string, unknown> = {
  "auth.test": { ok: true, user_id: "UBOT", bot_id: "BBOT" },
  "users.info": { ok: true, user: { name: "mario" } },
  getMe: { ok: true, result: { id: 1, is_bot: true, first_name: "bot", username: "bot" } },
  setWebhook: { ok: true, result: true },
};

let server: Server;
let replies: Reply[];
let sends: string[];
let calls: string[];

beforeEach(async () => {
  // The same event id on every run: a reachable database would drop it as a redelivery for an hour.
  resetInboundDedupe();
  replies = [];
  sends = [];
  calls = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const method = req.url!.split("/").pop()!;
      calls.push(method);
      if (method in reads) return json(200, reads[method])(req, res);
      sends.push(body);
      (replies.shift() ?? json(200, { ok: true, result: {} }))(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  fake.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => realFetch(url.replace("https://slack.com", fake.base), init));
});

const adapters: ChannelAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.shutdown()));
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function started<T extends ChannelAdapter>(adapter: T, onMessage: MessageHandler = vi.fn()): Promise<T> {
  await adapter.initialize(onMessage as never);
  adapters.push(adapter);
  return adapter;
}
const slack = (onMessage?: MessageHandler) =>
  started(new SlackAdapter(asInstanceSlug("shop"), { botToken: "fixture", signingSecret: "s" }), onMessage);
const telegram = () =>
  started(new TelegramAdapter(asInstanceSlug("shop"), { botToken: "1:t", webhookSecret: "secret" }, "https://engine.test/hook"));

describe.each([
  {
    provider: "Slack",
    start: slack,
    rateLimited: (seconds: number) => json(429, { ok: false, error: "ratelimited" }, { "retry-after": String(seconds) }),
  },
  {
    provider: "Telegram",
    start: telegram,
    rateLimited: (seconds: number) =>
      json(429, { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: seconds } }),
  },
])("$provider delivery after a failure", ({ start, rateLimited }) => {
  it("posts once when the connection drops after the message was received", async () => {
    const adapter = await start();
    replies = [dropAfterReceiving];

    await expect(adapter.sendMessage("C1", { text: "hello" })).rejects.toThrow();

    expect(sends).toHaveLength(1);
  });

  it("posts once when the provider answers with a server error", async () => {
    const adapter = await start();
    replies = [json(502, { ok: false, error_code: 502, description: "Bad Gateway" })];

    await expect(adapter.sendMessage("C1", { text: "hello" })).rejects.toThrow();

    expect(sends).toHaveLength(1);
  });

  it("delivers the message after a rate limit, once the wait it names has passed", async () => {
    const adapter = await start();
    replies = [rateLimited(1)];
    const before = Date.now();

    await adapter.sendMessage("C1", { text: "hello" });

    expect(sends).toHaveLength(2);
    expect(sends[1]).toBe(sends[0]);
    expect(Date.now() - before).toBeGreaterThanOrEqual(990);
  });

  it("gives up at once when the rate limit asks for longer than the cap", async () => {
    const adapter = await start();
    replies = [rateLimited(120)];

    await expect(adapter.sendMessage("C1", { text: "hello" })).rejects.toThrow();

    expect(sends).toHaveLength(1);
  });

  it("delivers the message when the provider could not be reached at first", async () => {
    const adapter = await start();
    const { port } = server.address() as AddressInfo;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Nothing listens for the first attempt; the stand-in is back for the second.
    setTimeout(() => server.listen(port, "127.0.0.1"), 100);

    await adapter.sendMessage("C1", { text: "hello" });

    expect(sends).toHaveLength(1);
  });
});

describe("Slack replies and start", () => {
  it("posts a reply once when its answer is lost", async () => {
    const adapter = await slack(async () => ({ text: "pong", outcome: { kind: "answered" } }) as never);
    replies = [dropAfterReceiving];

    await adapter.handleInbound({
      type: "event_callback",
      event_id: "Ev-drop",
      team_id: "T1",
      event: { type: "message", channel_type: "im", channel: "D1", user: "U1", text: "ping", ts: "1.0" },
    });
    await drainBackgroundTurns(8_000);

    expect(sends).toHaveLength(1);
  });

  it("asks for the bot's identity once", async () => {
    await slack();
    expect(calls).toEqual(["auth.test"]);
  });
});
