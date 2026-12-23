// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import { providerConfigs } from "../model-catalog.js";
import { isThinkingCapable } from "../config.js";
import { OpenAIProvider } from "./openai.js";

type Body = { store?: boolean; include?: string[]; input: Array<Record<string, unknown>> };

const REASONING = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "sealed" };
const TOOL_CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}", status: "completed" };
const ANSWER = {
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "done", annotations: [] }],
};

/** Answers each request with the next output and returns the bodies sent. */
function fakeOpenAI(outputs: unknown[][]): Body[] {
  const bodies: Body[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return new Response(
      JSON.stringify({
        id: `resp_${bodies.length}`, object: "response", created_at: 0, status: "completed", model: "m",
        output: outputs[bodies.length - 1], usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  return bodies;
}

const request = { tier: "standard" as const, messages: [{ role: "user" as const, content: "hi" }], apiKeys: { openai: "test" } };
const models = Object.keys(providerConfigs.openai.models);

describe("OpenAI response storage on the wire", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(models)("%s is asked not to store, and a reasoning model to return its encrypted reasoning", async (modelId) => {
    const bodies = fakeOpenAI([[ANSWER]]);
    await OpenAIProvider.chat(request, modelId);
    expect(bodies[0].store).toBe(false);
    expect(bodies[0].include?.includes("reasoning.encrypted_content") ?? false).toBe(isThinkingCapable("openai", modelId));
  });

  it("replays reasoning and tool calls in full between steps, never by reference", async () => {
    const bodies = fakeOpenAI([[REASONING, TOOL_CALL], [ANSWER]]);
    const lookup = tool({ inputSchema: z.object({}), execute: async () => "found" });
    await OpenAIProvider.chat(
      { ...request, tools: { lookup }, maxSteps: 2, providerOptions: { openai: { reasoningEffort: "low", strictJsonSchema: false } } },
      "gpt-6-sol",
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1].store).toBe(false);
    expect(bodies[1].input.map((item) => item.type)).not.toContain("item_reference");
    expect(bodies[1].input).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "sealed" }));
    expect(bodies[1].input).toContainEqual(expect.objectContaining({ type: "function_call", call_id: "call_1" }));
  });
});
