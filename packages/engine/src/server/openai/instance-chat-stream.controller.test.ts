// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NotFoundException } from "@nestjs/common";

/**
 * Unit tests for InstanceChatStreamController — the native typed-SSE endpoint
 * used by the admin playground (POST /api/instances/:slug/chat/stream).
 *
 * Covers:
 * - AI SDK v6 `fullStream` parts → typed SSE event mapping
 * - terminal `done` event
 * - per-instance API key auth delegation (401 propagation)
 */

const { mockValidateInstanceApiKey } = vi.hoisted(() => ({
  mockValidateInstanceApiKey: vi.fn(),
}));

vi.mock("./instance-api-key-auth.js", () => ({
  validateInstanceApiKey: mockValidateInstanceApiKey,
}));

vi.mock("./openai.service.js", () => ({
  OpenAIService: vi.fn(),
}));

import { InstanceChatStreamController } from "./instance-chat-stream.controller.js";

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

interface FakeRes {
  headers: Record<string, string>;
  writes: string[];
  ended: boolean;
  socketTimeout: number | null;
  writableFinished: boolean;
  on: ReturnType<typeof vi.fn>;
  setHeader(k: string, v: string): void;
  setTimeout(ms: number): void;
  write(chunk: string): boolean;
  end(): void;
}

function makeRes(): FakeRes {
  return {
    headers: {},
    writes: [],
    ended: false,
    socketTimeout: null,
    writableFinished: false,
    on: vi.fn(),
    setHeader(k, v) {
      this.headers[k] = v;
    },
    setTimeout(ms) {
      this.socketTimeout = ms;
    },
    write(chunk) {
      this.writes.push(chunk);
      return true;
    },
    end() {
      this.ended = true;
    },
  };
}

/** The handler the controller registered for the response's `close` event. */
function closeHandler(res: FakeRes): () => void {
  return res.on.mock.calls.find(([event]) => event === "close")?.[1] as () => void;
}

function makeReq(authHeader?: string) {
  return {
    headers: authHeader ? { authorization: authHeader } : {},
    on: vi.fn(),
  };
}

/** Parse the accumulated `event:`/`data:` SSE writes into structured events. */
function parseEvents(res: FakeRes): { event: string; data: unknown }[] {
  const joined = res.writes.join("");
  return joined
    .split("\n\n")
    .filter((b) => b.includes("data: "))
    .map((block) => {
      let event = "message";
      let dataLine = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7).trim();
        else if (line.startsWith("data: ")) dataLine += line.slice(6);
      }
      return { event, data: JSON.parse(dataLine) };
    });
}

function makeStream(events: Record<string, unknown>[]) {
  return {
    textStream: (async function* () {})(),
    fullStream: (async function* () {
      for (const e of events) yield e;
    })(),
    completed: Promise.resolve({ outcome: { kind: "answered" } as const, text: "ok" }),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const HELLO = [{ role: "user", content: "ciao" }];

describe("InstanceChatStreamController.stream", () => {
  let controller: InstanceChatStreamController;
  let chatCompletionStream: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateInstanceApiKey.mockResolvedValue(undefined);
    chatCompletionStream = vi.fn();
    controller = new InstanceChatStreamController({ chatCompletionStream } as never);
  });

  it("reports a terminal refusal instead of a successful playground reply", async () => {
    chatCompletionStream.mockResolvedValue({
      ...makeStream([]),
      completed: Promise.resolve({ text: "warning", outcome: { kind: "refused", reason: "content_filter" } }),
    });
    const res = makeRes();
    await controller.stream("acme", { messages: HELLO } as never, makeReq() as never, res as never);
    expect(parseEvents(res)).toMatchObject([
      { event: "error", data: { code: "content_filter" } },
      { event: "done", data: {} },
    ]);
  });

  it("ends a provider error with one error event and no saved reply", async () => {
    chatCompletionStream.mockResolvedValue({
      ...makeStream([{ type: "error", error: new Error("provider details") }]),
      completed: Promise.resolve({ text: "partial", outcome: { kind: "failed", reason: "provider_error" } }),
    });
    const res = makeRes();
    await controller.stream("acme", { messages: HELLO } as never, makeReq() as never, res as never);
    expect(parseEvents(res)).toEqual([
      { event: "error", data: { code: "provider_error", message: "The turn failed." } },
      { event: "done", data: {} },
    ]);
  });

  it("maps v6 fullStream parts to typed SSE events and emits done", async () => {
    chatCompletionStream.mockResolvedValue(
      makeStream([
        { type: "start-step" },
        { type: "reasoning-delta", text: "thinking" },
        { type: "tool-call", toolCallId: "tc1", toolName: "search", input: { q: "x" } },
        { type: "tool-result", toolCallId: "tc1", output: { hits: 2 } },
        { type: "text-delta", text: "Hello" },
        { type: "finish-step", finishReason: "stop" },
      ]),
    );

    const res = makeRes();
    await controller.stream("acme", { model: "ignored", messages: HELLO } as never, makeReq() as never, res as never);

    const events = parseEvents(res);
    const byEvent = (name: string) => events.filter((e) => e.event === name);

    expect(byEvent("step-start")[0].data).toEqual({ index: 0, stepType: "initial" });
    expect(byEvent("reasoning-delta")[0].data).toEqual({ text: "thinking" });
    expect(byEvent("tool-call")[0].data).toEqual({ id: "tc1", name: "search", args: { q: "x" } });
    expect(byEvent("tool-result")[0].data).toEqual({ id: "tc1", result: { hits: 2 } });
    expect(byEvent("text-delta")[0].data).toEqual({ text: "Hello" });
    expect(byEvent("step-finish")[0].data).toEqual({ index: 0, finishReason: "stop" });
    expect(events.at(-1)?.event).toBe("done");
    // The reply as stored, which may differ from the streamed text of every step.
    expect(events.at(-1)?.data).toEqual({ text: "ok" });
    expect(res.ended).toBe(true);
  });

  it("forces the model field to the URL slug", async () => {
    chatCompletionStream.mockResolvedValue(makeStream([]));
    const res = makeRes();
    await controller.stream("acme", { model: "evil-override", messages: HELLO, stream: false } as never, makeReq() as never, res as never);

    // A web turn runs on the configuration serving the agent's traffic.
    expect(chatCompletionStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: "acme", stream: true }),
      expect.any(AbortSignal),
      { kind: "live" },
    );
  });

  it("tells the key check whether the web turn carries call context", async () => {
    chatCompletionStream.mockResolvedValue(makeStream([]));
    await controller.stream("acme", { messages: HELLO } as never, makeReq() as never, makeRes() as never);
    await controller.stream("acme", { messages: HELLO, chat_id: "CA1", context: { phone: "+39000" } } as never,
      makeReq() as never, makeRes() as never);
    expect(mockValidateInstanceApiKey.mock.calls.map((call) => call[2])).toEqual([
      { carriesContext: false },
      { carriesContext: true },
    ]);
  });

  it("serves the panel playground without the Web channel or the agent key", async () => {
    chatCompletionStream.mockResolvedValue(makeStream([]));
    const res = makeRes();
    await controller.playground("acme", { model: "x", messages: HELLO, context: { a: 1 } } as never, res as never);

    expect(mockValidateInstanceApiKey).not.toHaveBeenCalled();
    expect(chatCompletionStream).toHaveBeenCalledWith(
      expect.objectContaining({ model: "acme", stream: true, context: undefined }),
      expect.any(AbortSignal),
    );
  });

  it("serves the panel playground of an inactive agent, whose chat/stream answers 404", async () => {
    // What the key check answers for an inactive agent (see openai.controller.test).
    mockValidateInstanceApiKey.mockRejectedValue(new NotFoundException("Unknown model"));
    chatCompletionStream.mockResolvedValue(makeStream([{ type: "text-delta", text: "ciao" }]));

    await expect(controller.stream("acme", { messages: HELLO } as never, makeReq() as never, makeRes() as never))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(chatCompletionStream).not.toHaveBeenCalled();

    const res = makeRes();
    await controller.playground("acme", { messages: HELLO } as never, res as never);
    expect(parseEvents(res)).toContainEqual({ event: "text-delta", data: { text: "ciao" } });
  });

  it("keeps chat/stream gated: a refused key never opens the turn", async () => {
    mockValidateInstanceApiKey.mockRejectedValue(new Error("Invalid API key"));
    await expect(controller.stream("acme", { messages: HELLO } as never, makeReq("Bearer bad") as never, makeRes() as never))
      .rejects.toThrow("Invalid API key");
    expect(chatCompletionStream).not.toHaveBeenCalled();
  });

  it("aborts the pipeline when the client disconnects before the turn produced anything", async () => {
    let signal: AbortSignal | undefined;
    chatCompletionStream.mockImplementation(async (_request: unknown, abort: AbortSignal) => {
      signal = abort;
      return makeStream([]);
    });
    const res = makeRes();
    await controller.stream("acme", { messages: HELLO } as never, makeReq() as never, res as never);
    expect(signal?.aborted).toBe(false);
    closeHandler(res)();
    expect(signal?.aborted).toBe(true);
  });

  it("lets the turn run to its end once it produced something, so a tool's write is never unrecorded", async () => {
    for (const first of [
      { type: "tool-input-start", toolCallId: "tc1", toolName: "book" },
      { type: "text-delta", text: "Un attimo" },
    ]) {
      let signal: AbortSignal | undefined;
      let release!: () => void;
      let relayed = false;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const req = makeReq();
      chatCompletionStream.mockImplementation(async (_request: unknown, abort: AbortSignal) => {
        signal = abort;
        return {
          textStream: (async function* () {})(),
          fullStream: (async function* () {
            yield first;
            relayed = true;
            await held;
            yield { type: "text-delta", text: "fatto" };
          })(),
          completed: Promise.resolve({ outcome: { kind: "answered" } as const, text: "fatto" }),
        };
      });
      const res = makeRes();
      const done = controller.stream("acme", { messages: HELLO } as never, req as never, res as never);
      // The generator resumes after `first` only once the relay has taken it.
      await vi.waitFor(() => expect(relayed).toBe(true));
      closeHandler(res)();
      release();
      await done;
      expect(signal?.aborted).toBe(false);
    }
  });

  it("propagates auth failure before opening the stream", async () => {
    const { UnauthorizedException } = await import("@nestjs/common");
    mockValidateInstanceApiKey.mockRejectedValue(new UnauthorizedException("Invalid API key"));
    const res = makeRes();

    await expect(
      controller.stream("acme", { model: "acme", messages: HELLO } as never, makeReq("Bearer bad") as never, res as never),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(chatCompletionStream).not.toHaveBeenCalled();
  });

  it("emits an error event then done when stream initialisation fails", async () => {
    chatCompletionStream.mockRejectedValue(new Error("boom"));
    const res = makeRes();

    await controller.stream("acme", { model: "acme", messages: HELLO } as never, makeReq() as never, res as never);

    const events = parseEvents(res);
    expect(events.find((e) => e.event === "error")?.data).toEqual({ message: "boom" });
    expect(events.at(-1)?.event).toBe("done");
    expect(res.ended).toBe(true);
  });

  describe("request body", () => {
    // The history a caller sends on these two routes reaches the model as-is
    // when no chat_id is given: a URL inside a file or image part would make the
    // engine download it. Text content is the only shape either client sends.
    const urlParts = [
      { type: "image", image: "https://example.com/pixel.png" },
      { type: "file", data: "https://example.com/page.txt", mediaType: "text/plain" },
    ];

    for (const part of urlParts) {
      it(`refuses a ${part.type} part with a URL in the history, before the turn starts`, async () => {
        const body = {
          messages: [
            { role: "user", content: [{ type: "text", text: "earlier" }, part] },
            { role: "assistant", content: "ok" },
            { role: "user", content: "what was in it?" },
          ],
        };
        const { BadRequestException } = await import("@nestjs/common");
        await expect(controller.stream("acme", body as never, makeReq() as never, makeRes() as never))
          .rejects.toBeInstanceOf(BadRequestException);
        await expect(controller.playground("acme", body as never, makeRes() as never))
          .rejects.toBeInstanceOf(BadRequestException);
        expect(chatCompletionStream).not.toHaveBeenCalled();
      });
    }

    it("refuses a history longer than the hundred messages the OpenAI route allows", async () => {
      const messages = Array.from({ length: 101 }, () => ({ role: "user", content: "hi" }));
      await expect(controller.playground("acme", { messages } as never, makeRes() as never)).rejects.toThrow(/messages/);
      expect(chatCompletionStream).not.toHaveBeenCalled();
    });

    it("accepts the body the panel playground sends", async () => {
      chatCompletionStream.mockResolvedValue(makeStream([]));
      const body = {
        model: "acme",
        messages: [
          { role: "system", content: "loaded from history" },
          { role: "user", content: "ciao" },
          { role: "assistant", content: "ciao!" },
          { role: "user", content: "come va?" },
        ],
        stream: true,
        chat_id: "3f1c0a52-8d2e-4a57-9a51-1f4c3b0d9e77",
      };
      await controller.playground("acme", body as never, makeRes() as never);
      expect(chatCompletionStream).toHaveBeenCalledWith(
        expect.objectContaining({ model: "acme", messages: body.messages, chat_id: body.chat_id }),
        expect.any(AbortSignal),
      );
    });

    it("accepts the body a web client sends with call context", async () => {
      chatCompletionStream.mockResolvedValue(makeStream([]));
      const body = {
        model: "acme",
        chat_id: "CA1",
        messages: [{ role: "user", content: "pronto" }],
        context: { phone: "+390000000" },
      };
      await controller.stream("acme", body as never, makeReq() as never, makeRes() as never);
      expect(chatCompletionStream).toHaveBeenCalledWith(
        expect.objectContaining({ context: body.context, chat_id: "CA1" }),
        expect.any(AbortSignal),
        { kind: "live" },
      );
    });
  });

  it("disables the socket idle-timeout and heartbeats during output-less stretches, then clears them", async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      chatCompletionStream.mockResolvedValue({
        textStream: (async function* () {})(),
        fullStream: (async function* () {
          await gate; // hold the stream open with no surfaced parts
          yield { type: "raw" }; // ignored by the controller's switch default
        })(),
        completed: Promise.resolve({ outcome: { kind: "answered" } as const, text: "ok" }),
      });

      const res = makeRes();
      const pings = () => res.writes.filter((w) => w === ": ping\n\n").length;
      const p = controller.stream("acme", { model: "acme", messages: HELLO } as never, makeReq() as never, res as never);

      // ~2 heartbeats fire while the stream is open with no token output
      // (HEARTBEAT_MS = 25s → pings at 25s and 50s).
      await vi.advanceTimersByTimeAsync(60_000);
      expect(res.socketTimeout).toBe(0);
      expect(pings()).toBeGreaterThanOrEqual(2);

      // Let the stream finish: the interval must be cleared (no further pings).
      release();
      await p;
      const afterDone = pings();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pings()).toBe(afterDone);
      expect(res.ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
