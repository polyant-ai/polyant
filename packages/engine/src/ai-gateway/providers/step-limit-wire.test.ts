// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { jsonSchema, tool } from "ai";
import { AnthropicProvider } from "./anthropic.js";
import { BedrockProvider, toolContentAsText } from "./bedrock.js";
import { OpenAIProvider } from "./openai.js";
import { NebiusProvider } from "./nebius.js";
import type { ChatRequest } from "../types.js";

// The real provider SDKs serialize the request; only the network is stubbed.
// The property under test: a model that would call tools for ever is asked for
// an answer on the last step it is allowed, and still reads what its tools found.

const STEPS = 3;
const tools = {
  lookup: tool({
    description: "Look up a record by reference.",
    inputSchema: jsonSchema({ type: "object", properties: { ref: { type: "string" } }, required: ["ref"], additionalProperties: false }),
    execute: async () => "shipped yesterday",
  }),
};

type Body = Record<string, unknown>;
let sent: Body[] = [];

function toolCallFor(url: string, call: number): unknown {
  if (url.includes("anthropic.com")) {
    return {
      id: `msg_${call}`, type: "message", role: "assistant", model: "claude",
      content: [{ type: "tool_use", id: `t${call}`, name: "lookup", input: { ref: "42" } }],
      stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  if (url.includes("bedrock")) {
    return {
      output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: `t${call}`, name: "lookup", input: { ref: "42" } } }] } },
      stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 },
    };
  }
  if (url.endsWith("/responses")) {
    return {
      id: `resp_${call}`, object: "response", created_at: 0, status: "completed", model: "m",
      output: [{ type: "function_call", id: `f${call}`, call_id: `t${call}`, name: "lookup", arguments: '{"ref":"42"}', status: "completed" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  return {
    id: `c${call}`, object: "chat.completion", created: 0, model: "m",
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: { role: "assistant", content: null, tool_calls: [{ id: `t${call}`, type: "function", function: { name: "lookup", arguments: '{"ref":"42"}' } }] },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(toolCallFor(url, sent.length)), { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function runToTheLimit(provider: typeof AnthropicProvider, modelId: string, apiKeys: ChatRequest["apiKeys"], extra: Partial<ChatRequest> = {}) {
  const response = await provider.chat(
    { tier: "standard", system: "Answer briefly.", messages: [{ role: "user", content: "Where is order 42?" }], tools, maxSteps: STEPS, apiKeys, ...extra },
    modelId,
  );
  return { response, last: sent[sent.length - 1], earlier: sent.slice(0, -1) };
}

describe("the last step of a tool loop", () => {
  it.each([
    ["Anthropic", AnthropicProvider, "claude-sonnet-4-6", { anthropic: "test" }, { type: "none" }],
    ["OpenAI", OpenAIProvider, "gpt-5.4", { openai: "test" }, "none"],
    ["OpenAI-compatible", NebiusProvider, "Qwen/Qwen3-32B", { nebius: "test" }, "none"],
  ] as const)("%s: forbids tool calls and keeps the definitions and results", async (_name, provider, modelId, apiKeys, none) => {
    const { response, last, earlier } = await runToTheLimit(provider, modelId, apiKeys);

    expect(sent).toHaveLength(STEPS);
    expect(last.tool_choice).toEqual(none);
    for (const body of earlier) expect(body.tool_choice).not.toEqual(none);
    expect(last.tools).toEqual(earlier[0].tools);
    expect(JSON.stringify(last)).toContain("shipped yesterday");
    expect(response.stepLimitReached).toBe(true);
  });

  it.each([true, false])("Bedrock: sends no tools and the results as text (cache enabled: %s)", async (enabled) => {
    const { last, earlier } = await runToTheLimit(
      BedrockProvider, "eu.anthropic.claude-sonnet-4-6", { bedrock_api_key: "test", bedrock_region: "eu-west-1" },
      { cacheConfig: { enabled, ttl: "5m" } },
    );

    for (const body of earlier) expect(body.toolConfig).toBeDefined();
    expect(last.toolConfig).toBeUndefined();
    const blocks = (last.messages as { role: string; content: Body[] }[]).flatMap((m) => m.content.map((block) => ({ role: m.role, ...block })));
    expect(blocks.filter((block) => "text" in block)).toEqual([
      { role: "user", text: "Where is order 42?" },
      { role: "user", text: 'Result of lookup({"ref":"42"}):\nshipped yesterday' },
      { role: "user", text: 'Result of lookup({"ref":"42"}):\nshipped yesterday' },
    ]);
    expect(blocks.some((block) => "toolUse" in block || "toolResult" in block)).toBe(false);
  });

  it("leaves a single-step call free to call its tool", async () => {
    const { response, last } = await runToTheLimit(AnthropicProvider, "claude-sonnet-4-6", { anthropic: "test" }, { maxSteps: 1 });
    expect(last.tool_choice).toEqual({ type: "auto" });
    expect(response.stepLimitReached).toBeUndefined();
  });
});

describe("toolContentAsText", () => {
  it("keeps the text around a call, drops its reasoning, and never inlines an attachment", () => {
    expect(toolContentAsText([
      { role: "user", content: "Show me" },
      { role: "assistant", content: [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "Let me look." },
        { type: "tool-call", toolCallId: "a", toolName: "photo", input: { id: 7 } },
      ] },
      { role: "tool", content: [{
        type: "tool-result", toolCallId: "a", toolName: "photo",
        output: { type: "content", value: [{ type: "text", text: "Found one" }, { type: "file-data", data: "QUJD", mediaType: "image/png" }] },
      }] },
      { role: "assistant", content: "Here it is." },
    ])).toEqual([
      { role: "user", content: "Show me" },
      { role: "assistant", content: [{ type: "text", text: "Let me look." }] },
      { role: "user", content: [{ type: "text", text: 'Result of photo({"id":7}):\nFound one\n[file-data]' }] },
      { role: "assistant", content: "Here it is." },
    ]);
  });
});
