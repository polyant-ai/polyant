// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../utils/create-logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/create-logger.js")>()),
  createLogger: () => mockLog,
}));

const { AnthropicProvider } = await import("./anthropic.js");
import { jsonSchema, tool } from "ai";
import type { ChatRequest } from "../types.js";

// The real Anthropic SDK runs the call; only the network is stubbed. What is
// under test is what the provider does when the network misbehaves: a stream
// that stops sending mid-response, a call that never answers, a request that
// fails once and is retried.

const MODEL = "claude-sonnet-4-6";
const encoder = new TextEncoder();

function sse(events: Record<string, unknown>[]): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** A stream that sends the start of an answer and then nothing more, without closing. */
function stalledStream(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse([
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
      ])));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function okMessage(): Response {
  return new Response(
    JSON.stringify({
      id: "m", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** A fetch that answers only when its caller gives up, as a hung connection does. */
function neverAnswers(_input: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
}

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return { tier: "standard", system: "S", messages: [{ role: "user", content: "hi" }], apiKeys: { anthropic: "test" }, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("bounds on a model call", () => {
  it("ends a streamed answer whose provider stops sending mid-response", async () => {
    vi.stubGlobal("fetch", async () => stalledStream());
    const stream = await AnthropicProvider.chatStream!(request({ timeout: { chunkMs: 200 }, maxRetries: 0 }), MODEL);

    await expect(stream.response).rejects.toMatchObject({ name: "TimeoutError" });
  });

  /** An answer that thinks for `beats` empty deltas, 80 ms apart, as Opus 5.6 and Sonnet 5.6 do; then the summary and the text, or silence. */
  function thinkingStream(beats: number, ending: "answers" | "stalls"): Response {
    const delta = (index: number, d: Record<string, unknown>) => ({ type: "content_block_delta", index, delta: d });
    const events = [
      { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      ...Array.from({ length: beats }, () => delta(0, { type: "thinking_delta", thinking: "" })),
      ...(ending === "stalls" ? [] : [
        delta(0, { type: "thinking_delta", thinking: "summary" }),
        delta(0, { type: "signature_delta", signature: "sig" }),
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        delta(1, { type: "text_delta", text: "done" }),
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ]),
    ];
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(sse([event])));
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        if (ending === "answers") controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  it("does not cut a model that thinks past the bounds while it sends empty deltas", async () => {
    vi.stubGlobal("fetch", async () => thinkingStream(12, "answers"));
    const stream = await AnthropicProvider.chatStream!(request({ timeout: { firstChunkMs: 500, chunkMs: 500 }, maxRetries: 0 }), MODEL);

    expect((await stream.response).text).toBe("done");
  });

  it("ends an answer whose empty deltas stop", async () => {
    vi.stubGlobal("fetch", async () => thinkingStream(3, "stalls"));
    const stream = await AnthropicProvider.chatStream!(request({ timeout: { firstChunkMs: 500, chunkMs: 500 }, maxRetries: 0 }), MODEL);

    await expect(stream.response).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("ends a call that never answers once its total time is up", async () => {
    vi.stubGlobal("fetch", neverAnswers);

    await expect(AnthropicProvider.chat(request({ timeout: { totalMs: 200 }, maxRetries: 0 }), MODEL))
      .rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("ends a streamed answer whose provider never starts answering", async () => {
    vi.stubGlobal("fetch", neverAnswers);
    const stream = await AnthropicProvider.chatStream!(request({ requestTimeoutMs: 200, maxRetries: 0 }), MODEL);

    await expect(stream.response).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("ends a streamed answer whose provider answers but never sends its first chunk", async () => {
    // Headers, then nothing; the body ends only when the request is aborted, as a real fetch's does.
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    // This provider waits for the first chunk before it hands the stream over,
    // so the bound on the request covers it; `firstChunkMs` covers
    // providers that hand it over at once.
    const stream = await AnthropicProvider.chatStream!(request({ requestTimeoutMs: 200, maxRetries: 0 }), MODEL);

    await expect(stream.response).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("does not cut a streamed answer that takes longer than the bound on starting to answer", async () => {
    vi.stubGlobal("fetch", async () => {
      const events = [
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "slow " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: "message_stop" },
      ];
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const event of events) {
            controller.enqueue(encoder.encode(sse([event])));
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const stream = await AnthropicProvider.chatStream!(request({ requestTimeoutMs: 200, maxRetries: 0 }), MODEL);

    expect((await stream.response).text).toBe("slow answer");
  });

  it("ends a model request of a multi-step call that never answers", async () => {
    vi.stubGlobal("fetch", neverAnswers);

    await expect(AnthropicProvider.chat(request({ requestTimeoutMs: 200, maxSteps: 5, maxRetries: 0 }), MODEL))
      .rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("does not count a tool's own run against the bound on each model request", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            id: "m1", type: "message", role: "assistant", model: MODEL,
            content: [{ type: "tool_use", id: "t1", name: "slow", input: {} }],
            stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return okMessage();
    });
    const tools = {
      slow: tool({
        inputSchema: jsonSchema({ type: "object", properties: {} }),
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 400));
          return { done: true };
        },
      }),
    };

    const response = await AnthropicProvider.chat(request({ requestTimeoutMs: 200, maxSteps: 5, maxRetries: 0, tools }), MODEL);

    expect(response.text).toBe("ok");
    expect(calls).toBe(2);
  });

  it("logs no error when its caller cancels the call, which is a routine path", async () => {
    vi.stubGlobal("fetch", neverAnswers);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    await expect(AnthropicProvider.chat(request({ abortSignal: controller.signal, maxRetries: 0 }), MODEL)).rejects.toThrow();
    const stream = await AnthropicProvider.chatStream!(request({ abortSignal: AbortSignal.abort(), maxRetries: 0 }), MODEL);
    await expect(stream.response).rejects.toThrow();

    expect(mockLog.error).not.toHaveBeenCalled();
  });

  it("still logs a call its own deadline ended as an error", async () => {
    vi.stubGlobal("fetch", neverAnswers);

    await expect(AnthropicProvider.chat(request({ abortSignal: AbortSignal.timeout(20), maxRetries: 0 }), MODEL)).rejects.toThrow();

    expect(mockLog.error).toHaveBeenCalled();
  });

  it("retries a request that failed with a retryable error, and logs the retry", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }), {
          status: 529,
          headers: { "content-type": "application/json", "retry-after-ms": "1" },
        });
      }
      return okMessage();
    });

    const response = await AnthropicProvider.chat(request({ maxRetries: 1 }), MODEL);

    expect(response.text).toBe("ok");
    expect(calls).toBe(2);
    const retryLines = mockLog.warn.mock.calls.filter(([, msg]) => String(msg).includes("retry"));
    expect(retryLines).toHaveLength(1);
    expect(String(retryLines[0][1])).toContain(`anthropic/${MODEL}`);
    expect(String(retryLines[0][1])).toContain("overloaded");
  });

  it("makes no retry when told none", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "busy" } }), {
        status: 529,
        headers: { "content-type": "application/json", "retry-after-ms": "1" },
      });
    });

    await expect(AnthropicProvider.chat(request({ maxRetries: 0 }), MODEL)).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
