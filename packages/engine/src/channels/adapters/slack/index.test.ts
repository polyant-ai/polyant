// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from "vitest";
import type { MessageHandler, OutgoingMessage } from "../../types.js";
import { asInstanceSlug } from "../../../instances/identifiers.js";

type CapturedHandlers = {
  message?: (args: { message: unknown; say: ReturnType<typeof vi.fn>; client: unknown }) => Promise<void>;
  appMention?: (args: { event: unknown; say: ReturnType<typeof vi.fn>; client: unknown }) => Promise<void>;
};

const captured: CapturedHandlers = {};

const usersInfoMock = vi.fn();
const authTestMock = vi.fn();
const conversationsOpenMock = vi.fn();
const chatPostMessageMock = vi.fn();
const startMock = vi.fn().mockResolvedValue(undefined);
const stopMock = vi.fn().mockResolvedValue(undefined);
const processEventMock = vi.fn().mockResolvedValue(undefined);

const fakeClient = {
  auth: { test: authTestMock },
  users: { info: usersInfoMock },
  conversations: { open: conversationsOpenMock },
  chat: { postMessage: chatPostMessageMock },
};

vi.mock("@slack/bolt", async (importOriginal) => {
  const { webApi } = await importOriginal<typeof import("@slack/bolt")>();
  return {
    webApi: {
      ...webApi,
      WebClient: class {
        auth = fakeClient.auth;
      },
    },
    App: class {
      client = fakeClient;
      message(handler: NonNullable<CapturedHandlers["message"]>) {
        captured.message = handler;
      }
      event(name: string, handler: NonNullable<CapturedHandlers["appMention"]>) {
        if (name === "app_mention") captured.appMention = handler;
      }
      start = startMock;
      stop = stopMock;
      processEvent = processEventMock;
    },
    isValidSlackRequest: vi.fn().mockReturnValue(true),
  };
});

const { SlackAdapter } = await import("./index.js");
const { resetInboundDedupe } = await import("../../inbound-dedupe.js");

const BOT_USER_ID = "UBOT123";

const makeAdapter = (onMessage: MessageHandler) => {
  const adapter = new SlackAdapter(asInstanceSlug("inst-test"), {
    botToken: "xoxb-test",
    signingSecret: "secret",
  });
  return { adapter, init: () => adapter.initialize(onMessage) };
};

const reply: OutgoingMessage = { text: "pong" };

beforeEach(() => {
  captured.message = undefined;
  captured.appMention = undefined;
  authTestMock.mockReset().mockResolvedValue({ ok: true, user_id: BOT_USER_ID, user: "agent-bot" });
  usersInfoMock.mockReset().mockResolvedValue({
    ok: true,
    user: { real_name: "Mario Rossi", profile: { display_name: "mario", real_name: "Mario Rossi" } },
  });
  conversationsOpenMock.mockReset();
  chatPostMessageMock.mockReset();
  startMock.mockClear();
  stopMock.mockClear();
  processEventMock.mockClear();
  resetInboundDedupe();
});

describe("SlackAdapter — initialization", () => {
  it("registers both message and app_mention handlers", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    expect(captured.message).toBeTypeOf("function");
    expect(captured.appMention).toBeTypeOf("function");
    expect(authTestMock).toHaveBeenCalledOnce();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("dispatches a verified webhook event through Bolt", async () => {
    const { adapter, init } = makeAdapter(vi.fn());
    await init();
    const body = { type: "event_callback", event: { type: "app_mention" } };
    await adapter.handleInbound(body);
    expect(processEventMock).toHaveBeenCalledWith({ body, ack: expect.any(Function) });
  });

  it("processes a retried or replayed event once", async () => {
    // Slack retries an event it thinks went unacknowledged (X-Slack-Retry-Num),
    // and a signed request can be replayed inside 300 s. Each copy used to run
    // the agent and post the reply again.
    const { adapter, init } = makeAdapter(vi.fn());
    await init();
    const body = { type: "event_callback", event_id: "Ev01", event: { type: "app_mention" } };

    await adapter.handleInbound(body);
    await adapter.handleInbound({ ...body });
    await adapter.handleInbound({ ...body, event_id: "Ev02" });

    expect(processEventMock).toHaveBeenCalledTimes(2);
  });

  it("throws if auth.test does not return user_id", async () => {
    authTestMock.mockResolvedValueOnce({ ok: false });
    const { init } = makeAdapter(vi.fn());
    await expect(init()).rejects.toThrow(/auth\.test/);
  });
});

describe("SlackAdapter — DM handling (.message)", () => {
  it("ignores messages with a subtype (e.g. channel_join)", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.message!({
      message: { subtype: "channel_join", text: "hello", user: "U1", channel: "C1", ts: "1.0" },
      say,
      client: fakeClient,
    });

    expect(onMessage).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
  });

  it("ignores channel messages without a mention (channel_type !== im)", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.message!({
      message: { channel_type: "channel", text: "ciao a tutti", user: "U1", channel: "C1", ts: "1.0" },
      say,
      client: fakeClient,
    });

    expect(onMessage).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
  });

  it("ignores echoes from other bots (bot_id present)", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.message!({
      message: { channel_type: "im", bot_id: "BX", text: "ping", user: "U1", channel: "D1", ts: "1.0" },
      say,
      client: fakeClient,
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  it("reports a refused DM as failed even if the warning was posted", async () => {
    const { runWithTurnAuthority } = await import("../../turn-authority.js");
    const { init } = makeAdapter(async () => ({ text: "warning", outcome: { kind: "refused", reason: "content_filter" } }));
    await init();
    const finish = vi.fn();
    const say = vi.fn();
    await runWithTurnAuthority({
      signal: new AbortController().signal, valid: () => true, admit: async () => true, fence: async () => true,
      deliver: (send) => send(async () => {}), finish,
    }, () => captured.message!({
      message: { channel_type: "im", text: "ciao", user: "U1", channel: "D1", ts: "1.5" }, say, client: fakeClient,
    }));
    expect(say).toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith("failed");
  });

  it("forwards DMs to the pipeline with userName, in the channel's own conversation", async () => {
    const onMessage = vi.fn().mockResolvedValue(reply);
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.message!({
      message: {
        channel_type: "im",
        text: "ciao",
        user: "U1",
        channel: "D1",
        ts: "1.5",
      },
      say,
      client: fakeClient,
    });

    expect(onMessage).toHaveBeenCalledOnce();
    const incoming = onMessage.mock.calls[0][0];
    expect(incoming).toMatchObject({
      channelType: "slack",
      channelId: "D1",
      instanceId: "inst-test",
      userName: "mario",
      text: "ciao",
    });
    expect(incoming.conversationId).toBeUndefined();
    expect(incoming.metadata.ts).toBe("1.5");
    expect(say).toHaveBeenCalledWith({ text: "pong", thread_ts: undefined });
  });

  it("caches users.info results across messages", async () => {
    const onMessage = vi.fn().mockResolvedValue(reply);
    const { init } = makeAdapter(onMessage);
    await init();

    const baseMsg = { channel_type: "im", text: "hi", user: "U1", channel: "D1" };
    await captured.message!({ message: { ...baseMsg, ts: "1.0" }, say: vi.fn(), client: fakeClient });
    await captured.message!({ message: { ...baseMsg, ts: "2.0" }, say: vi.fn(), client: fakeClient });

    expect(usersInfoMock).toHaveBeenCalledOnce();
  });

  it("falls back to user id if users.info fails", async () => {
    usersInfoMock.mockRejectedValueOnce(new Error("rate limited"));
    const onMessage = vi.fn().mockResolvedValue(reply);
    const { init } = makeAdapter(onMessage);
    await init();

    await captured.message!({
      message: { channel_type: "im", text: "ciao", user: "UFAIL", channel: "D1", ts: "1.0" },
      say: vi.fn(),
      client: fakeClient,
    });

    expect(onMessage.mock.calls[0][0].userName).toBe("UFAIL");
  });

  it("logs a failed users.info lookup without the Slack user id", async () => {
    usersInfoMock.mockRejectedValueOnce(new Error("rate limited"));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const { init } = makeAdapter(vi.fn().mockResolvedValue(reply));
      await init();
      await captured.message!({
        message: { channel_type: "im", text: "ciao", user: "U0ABCD123", channel: "D1", ts: "1.0" },
        say: vi.fn(),
        client: fakeClient,
      });
      const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(logged).toContain("users.info failed");
      expect(logged).not.toContain("U0ABCD123");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("SlackAdapter — channel mentions (app_mention)", () => {
  it("strips the bot mention from the text and posts the reply at top level", async () => {
    const onMessage = vi.fn().mockResolvedValue(reply);
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.appMention!({
      event: {
        type: "app_mention",
        text: `<@${BOT_USER_ID}> qual è lo stato?`,
        user: "U1",
        channel: "C42",
        ts: "100.0",
      },
      say,
      client: fakeClient,
    });

    expect(onMessage).toHaveBeenCalledOnce();
    const incoming = onMessage.mock.calls[0][0];
    expect(incoming.text).toBe("qual è lo stato?");
    expect(incoming.conversationId).toBe("inst-test:slack:C42:100.0");
    expect(incoming.metadata.threadTs).toBe("100.0");
    expect(say).toHaveBeenCalledWith({ text: "pong" });
  });

  it("uses thread_ts for conversationId when the mention is inside a thread", async () => {
    const onMessage = vi.fn().mockResolvedValue(reply);
    const { init } = makeAdapter(onMessage);
    await init();

    await captured.appMention!({
      event: {
        type: "app_mention",
        text: `<@${BOT_USER_ID}> ancora una domanda`,
        user: "U1",
        channel: "C42",
        ts: "200.5",
        thread_ts: "150.0",
      },
      say: vi.fn(),
      client: fakeClient,
    });

    const incoming = onMessage.mock.calls[0][0];
    expect(incoming.conversationId).toBe("inst-test:slack:C42:150.0");
    expect(incoming.metadata.threadTs).toBe("150.0");
  });

  it("ignores app_mention events from bots", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    await captured.appMention!({
      event: { type: "app_mention", text: `<@${BOT_USER_ID}> hi`, bot_id: "BOTHER", channel: "C1", ts: "1.0" },
      say: vi.fn(),
      client: fakeClient,
    });

    expect(onMessage).not.toHaveBeenCalled();
  });

  it("ignores mentions with no actual content after stripping the tag", async () => {
    const onMessage = vi.fn();
    const { init } = makeAdapter(onMessage);
    await init();

    await captured.appMention!({
      event: { type: "app_mention", text: `<@${BOT_USER_ID}>   `, user: "U1", channel: "C1", ts: "1.0" },
      say: vi.fn(),
      client: fakeClient,
    });

    expect(onMessage).not.toHaveBeenCalled();
  });
});

describe("SlackAdapter — outbound mrkdwn conversion on replies", () => {
  const richMarkdown = [
    "## Quarterly summary",
    "",
    "**Revenue**: USD 57,720",
    "- [Open the report](https://example.com/reports/q1)",
  ].join("\n");

  it("converts standard Markdown to Slack mrkdwn before replying to a DM", async () => {
    const onMessage = vi.fn().mockResolvedValue({ text: richMarkdown });
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.message!({
      message: { channel_type: "im", text: "report", user: "U1", channel: "D1", ts: "1.0" },
      say,
      client: fakeClient,
    });

    expect(say).toHaveBeenCalledOnce();
    const payload = say.mock.calls[0][0] as { text: string; thread_ts?: string };
    expect(payload.text).toContain("*Quarterly summary*");
    expect(payload.text).toContain("*Revenue*: USD 57,720");
    expect(payload.text).toContain("<https://example.com/reports/q1|Open the report>");
    // No leftover standard-markdown headings or link syntax
    expect(payload.text).not.toMatch(/^##\s/m);
    expect(payload.text).not.toContain("](");
  });

  it("converts standard Markdown to Slack mrkdwn before replying to a channel mention", async () => {
    const onMessage = vi.fn().mockResolvedValue({ text: richMarkdown });
    const { init } = makeAdapter(onMessage);
    await init();

    const say = vi.fn();
    await captured.appMention!({
      event: {
        type: "app_mention",
        text: `<@${BOT_USER_ID}> show me the report`,
        user: "U1",
        channel: "C42",
        ts: "100.0",
      },
      say,
      client: fakeClient,
    });

    expect(say).toHaveBeenCalledOnce();
    const payload = say.mock.calls[0][0] as { text: string };
    expect(payload.text).toContain("*Quarterly summary*");
    expect(payload.text).toContain("<https://example.com/reports/q1|Open the report>");
    expect(payload.text).not.toContain("**");
  });
});

describe("SlackAdapter — proactive delivery", () => {
  it("reports the DM channel a user id was answered on, where the user's replies arrive", async () => {
    const { adapter, init } = makeAdapter(vi.fn());
    await init();
    conversationsOpenMock.mockResolvedValue({ ok: true, channel: { id: "D0DM42" } });
    chatPostMessageMock.mockResolvedValue({ ok: true });

    const delivery = await adapter.sendMessage("U0USER1", { text: "reminder" });

    expect(delivery).toEqual({ channelId: "D0DM42" });
  });

  it("reports a channel target unchanged", async () => {
    const { adapter, init } = makeAdapter(vi.fn());
    await init();
    chatPostMessageMock.mockResolvedValue({ ok: true });

    expect(await adapter.sendMessage("C0CHAN", { text: "digest" })).toEqual({ channelId: "C0CHAN" });
  });
});
