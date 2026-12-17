// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { buildDebugView } from "./debug-view.js";

const SYSTEM = "You are a booking assistant.";
const TAIL = "Today is Monday.";
const STATE = '{"step":"confirm","slot":"10:00"}';
const LAST_USER = `Book me in.\n\n<context>\n<conversation_state>${STATE}</conversation_state>\n</context>`;
const SCHEMA = { type: "object", properties: { day: { type: "string" } } };

/** The same check the panel runs (web `extractTurnState`): the last user message's text holds the block. */
function stateOf(messages: unknown[]): unknown {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m.role !== "user") continue;
    const texts = typeof m.content === "string" ? [m.content] : Array.isArray(m.content) ? m.content.flatMap((p: { type?: string; text?: string }) => (p.type === "text" && p.text ? [p.text] : [])) : [];
    for (const t of texts) {
      const match = /<conversation_state>([\s\S]*?)<\/conversation_state>/.exec(t);
      if (match) return JSON.parse(match[1]!);
    }
  }
  return null;
}

const tool = { name: "check_slots", description: "List free slots", parameters: SCHEMA };

describe("buildDebugView", () => {
  it("reads an Anthropic request: marked system block plus tail, multi-step tool use", () => {
    const request = {
      model: "claude",
      max_tokens: 4096,
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }, { type: "text", text: TAIL }],
      tools: [{ name: "check_slots", description: "List free slots", input_schema: SCHEMA }],
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: [{ type: "thinking", thinking: "check", signature: "s" }, { type: "text", text: "One moment." }, { type: "tool_use", id: "tu1", name: "check_slots", input: { day: "mon" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "10:00" }, { type: "text", text: LAST_USER }] },
      ],
    };
    const view = buildDebugView(request, "anthropic")!;
    expect(view.system).toBe(`${SYSTEM}\n\n${TAIL}`);
    expect(view.tools).toEqual([tool]);
    expect(view.messages).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "reasoning", text: "check" }, { type: "text", text: "One moment." }, { type: "tool-call", toolCallId: "tu1", toolName: "check_slots", input: { day: "mon" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tu1", toolName: "check_slots", output: "10:00" }] },
      { role: "user", content: [{ type: "text", text: LAST_USER }] },
    ]);
    expect(stateOf(view.messages)).toEqual({ step: "confirm", slot: "10:00" });
  });

  it("reads an OpenAI Responses request", () => {
    const request = {
      model: "gpt",
      instructions: SYSTEM,
      tools: [{ type: "function", name: "check_slots", description: "List free slots", parameters: SCHEMA }],
      input: [
        { role: "user", content: [{ type: "input_text", text: "Hi" }] },
        { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "thinking" }] },
        { type: "function_call", call_id: "c1", name: "check_slots", arguments: '{"day":"mon"}' },
        { type: "function_call_output", call_id: "c1", output: "10:00" },
        { role: "assistant", content: [{ type: "output_text", text: "Free at 10." }] },
        { role: "user", content: [{ type: "input_text", text: LAST_USER }] },
      ],
    };
    const view = buildDebugView(request, "openai")!;
    expect(view.system).toBe(SYSTEM);
    expect(view.tools).toEqual([tool]);
    expect(view.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "tool-call", toolCallId: "c1", toolName: "check_slots", input: { day: "mon" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "check_slots", output: "10:00" }] },
      { role: "assistant", content: [{ type: "text", text: "Free at 10." }] },
      { role: "user", content: [{ type: "text", text: LAST_USER }] },
    ]);
    expect(stateOf(view.messages)).toEqual({ step: "confirm", slot: "10:00" });
  });

  it("reads a chat completions request", () => {
    const request = {
      model: "llama",
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: "Hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "check_slots", arguments: '{"day":"mon"}' } }] },
        { role: "tool", tool_call_id: "c1", content: "10:00" },
        { role: "user", content: LAST_USER },
      ],
      tools: [{ type: "function", function: { name: "check_slots", description: "List free slots", parameters: SCHEMA } }],
    };
    const view = buildDebugView(request, "nebius")!;
    expect(view.system).toBe(SYSTEM);
    expect(view.tools).toEqual([tool]);
    expect(view.messages).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "check_slots", input: { day: "mon" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "check_slots", output: "10:00" }] },
      { role: "user", content: LAST_USER },
    ]);
    expect(stateOf(view.messages)).toEqual({ step: "confirm", slot: "10:00" });
  });

  it("reads a Bedrock Converse request, skipping cache points", () => {
    const request = {
      modelId: "nova",
      system: [{ text: SYSTEM }, { cachePoint: { type: "default" } }, { text: TAIL }],
      toolConfig: { tools: [{ toolSpec: { name: "check_slots", description: "List free slots", inputSchema: { json: SCHEMA } } }, { cachePoint: { type: "default" } }] },
      messages: [
        { role: "user", content: [{ text: "Hi" }] },
        { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "check" } } }, { toolUse: { toolUseId: "t1", name: "check_slots", input: { day: "mon" } } }] },
        { role: "user", content: [{ toolResult: { toolUseId: "t1", content: [{ text: "10:00" }] } }] },
        { role: "user", content: [{ text: LAST_USER }, { cachePoint: { type: "default" } }] },
      ],
    };
    const view = buildDebugView(request, "bedrock")!;
    expect(view.system).toBe(`${SYSTEM}\n\n${TAIL}`);
    expect(view.tools).toEqual([tool]);
    expect(view.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "check" }, { type: "tool-call", toolCallId: "t1", toolName: "check_slots", input: { day: "mon" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "check_slots", output: [{ text: "10:00" }] }] },
      { role: "user", content: [{ type: "text", text: LAST_USER }] },
    ]);
    expect(stateOf(view.messages)).toEqual({ step: "confirm", slot: "10:00" });
  });

  it("reads the stand-in prompt used when the adapter reported no body", () => {
    const request = {
      prompt: [
        { role: "system", content: SYSTEM },
        { role: "user", content: [{ type: "text", text: LAST_USER }] },
      ],
      tools: [{ type: "function", name: "check_slots", description: "List free slots", inputSchema: SCHEMA }],
    };
    const view = buildDebugView(request, "openai")!;
    expect(view.system).toBe(SYSTEM);
    expect(view.tools).toEqual([tool]);
    expect(view.messages).toEqual([{ role: "user", content: [{ type: "text", text: LAST_USER }] }]);
    expect(stateOf(view.messages)).toEqual({ step: "confirm", slot: "10:00" });
  });

  it("keeps parts and items it does not recognise", () => {
    const image = { type: "image", source: { type: "base64", data: "x" } };
    const view = buildDebugView({ system: "s", messages: [{ role: "user", content: [image] }] }, "anthropic")!;
    expect(view.messages).toEqual([{ role: "user", content: [image] }]);
    const odd = { type: "web_search_call", id: "w1" };
    expect(buildDebugView({ instructions: "s", input: [odd] }, "openai")!.messages).toEqual([odd]);
  });

  it("returns null for a request that is not an object", () => {
    expect(buildDebugView(null)).toBeNull();
    expect(buildDebugView("text")).toBeNull();
  });
});
