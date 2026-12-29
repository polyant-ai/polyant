// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";

// The tracing wrapper, minus the tracing: the real AI SDK underneath, so a
// refused call takes the shape the SDK really gives it.
vi.mock("../langsmith.js", async () => {
  const ai = await import("ai");
  return { tracedGenerateText: ai.generateText, tracedStreamText: ai.streamText };
});

import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { jsonSchema, tool } from "ai";
import { createProvider } from "./base.js";
import type { ChatRequest } from "../types.js";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 7, text: 7, reasoning: 0 },
};
const finishReason = { unified: "tool-calls" as const, raw: "tool_use" };

// One call that runs, one whose tool throws, one naming a tool that does not exist.
const calls = [
  { type: "tool-call" as const, toolCallId: "ok", toolName: "search", input: '{"q":"x"}' },
  { type: "tool-call" as const, toolCallId: "threw", toolName: "broken", input: "{}" },
  { type: "tool-call" as const, toolCallId: "refused", toolName: "missing", input: "{}" },
];

const schema = jsonSchema<object>({ type: "object", properties: {} });
const request: ChatRequest = {
  tier: "standard",
  messages: [{ role: "user", content: "hello" }],
  maxSteps: 1,
  cacheConfig: { enabled: false, ttl: "1h" },
  tools: {
    search: tool({ inputSchema: schema, execute: async () => ({ hits: 1 }) }),
    broken: tool({ inputSchema: schema, execute: async (): Promise<object> => { throw new Error("the service is down"); } }),
  },
};

const expected = {
  ok: { hits: 1 },
  threw: { error: "the service is down" },
  refused: { error: "Model tried to call unavailable tool 'missing'." },
};

describe("a tool call that failed", () => {
  it("is recorded with its error when the turn is not streamed", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({ content: calls, finishReason, usage, warnings: [] }),
    });

    const response = await createProvider("anthropic", () => model).chat(request, "claude-sonnet-4-6");

    const results = response.steps[0]!.toolResults!;
    expect(results).toHaveLength(3);
    expect(Object.fromEntries(results.map((r) => [r.toolCallId, r.result]))).toEqual(expected);
  });

  it("is streamed and recorded with its error when the turn is streamed", async () => {
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [{ type: "stream-start" as const, warnings: [] }, ...calls, { type: "finish" as const, finishReason, usage }],
        }),
      }),
    });

    const stream = await createProvider("anthropic", () => model).chatStream!(request, "claude-sonnet-4-6");
    const parts: { type: string; toolCallId?: string; output?: unknown }[] = [];
    for await (const part of stream.fullStream) parts.push(part as (typeof parts)[number]);

    const shown = parts.filter((p) => p.type === "tool-result");
    expect(shown).toHaveLength(3);
    expect(Object.fromEntries(shown.map((p) => [p.toolCallId, p.output]))).toEqual(expected);
    expect(parts.some((p) => p.type === "tool-error")).toBe(false);

    const { steps } = await stream.response;
    expect(Object.fromEntries(steps[0]!.toolResults!.map((r) => [r.toolCallId, r.result]))).toEqual(expected);
  });
});
