// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The inbound turn: its reply must survive an adapter restart (a channel save
 * shuts the adapter down while a turn is in flight), and a file download must
 * stay bounded in time and size.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asInstanceSlug } from "../../../instances/identifiers.js";
import type { IncomingMessage, OutgoingMessage } from "../../types.js";

const { handlers, sendMessage, getFile, transcribeInbound } = vi.hoisted(() => ({
  handlers: new Map<string, (ctx: unknown) => Promise<void>>(),
  sendMessage: vi.fn(),
  getFile: vi.fn(),
  transcribeInbound: vi.fn(),
}));
vi.mock("../../audio-transcription.js", () => ({ transcribeInbound }));
vi.mock("grammy", () => ({
  Bot: class {
    api = { sendMessage, getFile, setWebhook: vi.fn(async () => true) };
    init = vi.fn(async () => undefined);
    on = (filter: string, fn: (ctx: unknown) => Promise<void>) => void handlers.set(filter, fn);
  },
}));

import { FILE_DOWNLOAD_MAX_BYTES, TelegramAdapter, readBodyCapped } from "./index.js";

function textCtx(text: string) {
  return {
    from: { id: 7, first_name: "Ada" },
    chat: { id: 42, type: "private" },
    message: { message_id: 1, text },
    reply: vi.fn(),
  };
}

describe("Telegram inbound turn", () => {
  beforeEach(() => {
    handlers.clear();
    sendMessage.mockReset().mockResolvedValue({});
    getFile.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("delivers the reply of a turn that was in flight when the adapter shut down", async () => {
    let finishTurn!: (reply: OutgoingMessage) => void;
    const onMessage = vi.fn(
      (_msg: IncomingMessage) => new Promise<OutgoingMessage>((resolve) => (finishTurn = resolve)),
    );
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(onMessage);

    const turn = handlers.get("message:text")!(textCtx("hello"));
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledOnce());
    await adapter.shutdown(); // a channel save restarts the adapter mid-turn
    finishTurn({ text: "hi there" });
    await turn;

    expect(sendMessage).toHaveBeenCalledWith("42", expect.stringContaining("hi there"), expect.anything());
  });

  it("drops a message without a sender when an allowlist is set, instead of throwing", async () => {
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = new TelegramAdapter(
      asInstanceSlug("shop"),
      { botToken: "fixture", allowedUserIds: "7", webhookSecret: "channel-secret" },
      "https://engine.test/x",
    );
    await adapter.initialize(onMessage);

    await expect(
      handlers.get("message:text")!({ ...textCtx("hello"), from: undefined }),
    ).resolves.toBeUndefined();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("does not download a file Telegram reports as over the cap", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    getFile.mockResolvedValue({ file_path: "docs/big.pdf", file_size: FILE_DOWNLOAD_MAX_BYTES + 1 });
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(onMessage);

    await handlers.get("message:document")!({
      ...textCtx(""),
      message: { message_id: 2, caption: "see attached", document: { file_id: "f1", mime_type: "application/pdf" } },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onMessage.mock.calls[0]![0]).toMatchObject({ text: "see attached", attachments: undefined });
  });

  it("downloads with a deadline", async () => {
    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchSpy);
    getFile.mockResolvedValue({ file_path: "docs/small.pdf", file_size: 3 });
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(onMessage);

    await handlers.get("message:document")!({
      ...textCtx(""),
      message: { message_id: 3, document: { file_id: "f2", mime_type: "application/pdf", file_name: "a.pdf" } },
    });

    expect((fetchSpy.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) });
    expect(onMessage.mock.calls[0]?.[0].attachments?.[0]?.data).toEqual(Buffer.from([1, 2, 3]));
  });
});

describe("Telegram inbound order", () => {
  beforeEach(() => {
    handlers.clear();
    sendMessage.mockReset().mockResolvedValue({});
    getFile.mockReset().mockResolvedValue({ file_path: "voice/1.oga", file_size: 3 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hands a voice note to the pipeline before a text the contact sent after it", async () => {
    let finishTranscript!: () => void;
    transcribeInbound.mockImplementation(
      () => new Promise((resolve) => (finishTranscript = () => resolve({ ok: true, text: "voice transcript" }))),
    );
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(onMessage);

    const voice = handlers.get("message:voice")!({
      ...textCtx(""),
      message: { message_id: 4, voice: { file_id: "v1", duration: 3 } },
    });
    await vi.waitFor(() => expect(transcribeInbound).toHaveBeenCalled());
    const text = handlers.get("message:text")!(textCtx("and also this"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    finishTranscript();
    await Promise.all([voice, text]);

    expect(onMessage.mock.calls.map(([msg]) => msg.text)).toEqual(["voice transcript", "and also this"]);
  });
});

describe("Telegram reply send", () => {
  const adapterWithBot = async () => {
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(vi.fn(async (): Promise<OutgoingMessage> => ({ text: "" })));
    return adapter;
  };

  beforeEach(() => {
    handlers.clear();
    sendMessage.mockReset().mockResolvedValue({});
  });

  it("records the attempt right before each chunk leaves", async () => {
    const events: string[] = [];
    sendMessage.mockImplementation(async () => void events.push("send"));
    const attempt = vi.fn(async (chunk: { index: number }) => void events.push(`attempt ${chunk.index}`));
    const adapter = await adapterWithBot();

    await adapter.sendMessage("42", { text: `${"a".repeat(3500)}\n\n${"b".repeat(3500)}` }, { attempt });

    expect(events).toEqual(["attempt 0", "send", "attempt 1", "send"]);
  });

  it("does not resend as plain text after a failure that may have delivered the chunk", async () => {
    sendMessage.mockRejectedValueOnce(new Error("Network request for 'sendMessage' failed: timeout"));
    const adapter = await adapterWithBot();

    await expect(adapter.sendMessage("42", { text: "hello" })).rejects.toThrow(/timeout/);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("resends the chunk as plain text when Telegram refuses its formatting", async () => {
    sendMessage.mockRejectedValueOnce(
      Object.assign(new Error("Bad Request"), { error_code: 400, description: "Bad Request: can't parse entities: x" }),
    );
    const adapter = await adapterWithBot();

    await adapter.sendMessage("42", { text: "hello" });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenLastCalledWith("42", "hello");
  });
});

describe("Telegram inbound under a turn authority", () => {
  beforeEach(() => {
    handlers.clear();
    sendMessage.mockReset().mockResolvedValue({});
  });

  it("carries the delivery and the authority from the ingress onto the message", async () => {
    const authority = {
      signal: new AbortController().signal,
      valid: () => true,
      admit: async () => true,
      fence: async () => true,
      deliver: vi.fn(),
    } as never;
    const onMessage = vi.fn(async (_msg: IncomingMessage): Promise<OutgoingMessage> => ({ text: "" }));
    const adapter = new TelegramAdapter(asInstanceSlug("shop"), { botToken: "fixture", webhookSecret: "channel-secret" }, "https://engine.test/x");
    await adapter.initialize(onMessage);
    const update = { update_id: 1, message: { message_id: 1, text: "hi", chat: { id: 42, type: "private" } } };
    // grammY's handleUpdate, reduced to what the adapter relies on: the context carries the update.
    (adapter as unknown as { bot: { handleUpdate: (u: unknown) => Promise<void> } }).bot.handleUpdate = (u) =>
      handlers.get("message:text")!({ ...textCtx("hi"), update: u });

    await adapter.processInbound(update as never, { deliveryRef: "inbox-7", authority });

    expect(onMessage.mock.calls[0]![0]).toMatchObject({ deliveryRef: "inbox-7", authority });
  });
});

describe("readBodyCapped", () => {
  it("refuses a body whose declared length is over the cap", async () => {
    const res = new Response("0123456789", { headers: { "content-length": "10" } });
    expect(await readBodyCapped(res, 5)).toBeUndefined();
  });

  it("stops reading a body without a declared length once it passes the cap", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(4)); // never ends on its own
      },
    });
    expect(await readBodyCapped(new Response(stream), 10)).toBeUndefined();
  });

  it("releases the reader lock whichever way it returns", async () => {
    const over = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
      }),
    );
    await readBodyCapped(over, 10);
    expect(over.body!.locked).toBe(false);

    const ok = new Response("abc");
    await readBodyCapped(ok, 5);
    expect(ok.body!.locked).toBe(false);
  });

  it("returns a body under the cap", async () => {
    expect(await readBodyCapped(new Response("abc"), 5)).toEqual(Buffer.from("abc"));
  });
});
