// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { blobHash, extractBlobs, missingBlobText, rehydrateRequest, type ExchangeBlobRef } from "./exchange-blobs.js";

const SYSTEM = `You are the assistant of a dental clinic. ${"Follow the clinic rules carefully. ".repeat(60)}`;
const TAIL = "Conversation context: the patient is Maria, appointment on Monday.";
const TOOLS = Array.from({ length: 8 }, (_, i) => ({
  name: `tool_${i}`,
  description: `Does thing number ${i}. ${"It takes a few arguments and returns a record. ".repeat(6)}`,
  input_schema: { type: "object", properties: { id: { type: "string" }, note: { type: "string" } }, required: ["id"] },
}));

/** Rows come back from jsonb: same value, own copies. */
const stored = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function roundTrip(request: unknown, system: string | undefined) {
  const original = stored(request);
  const out = extractBlobs(request, system);
  const contents = new Map(out.blobs.map((b) => [b.hash, stored(b.content)]));
  const back = rehydrateRequest(stored(out.request), stored(out.refs) as ExchangeBlobRef[], contents);
  return { out, back, original };
}

describe("extractBlobs and rehydrateRequest", () => {
  it("round-trips an Anthropic body with system blocks, cache_control and an unmarked tail", () => {
    const request = {
      model: "claude-x",
      max_tokens: 1024,
      system: [
        { type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } },
        { type: "text", text: TAIL },
      ],
      tools: TOOLS,
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(back).toEqual(original);
    expect(JSON.stringify(out.request)).not.toContain("clinic rules");
    expect(JSON.stringify(out.request)).toContain(TAIL);
    expect(out.refs.map((r) => r.path)).toEqual(expect.arrayContaining([["tools"], ["system", 0, "text"]]));
  });

  it("keeps the tail of an OpenAI Responses instructions string inline", () => {
    const request = { model: "gpt", instructions: `${SYSTEM}\n\n${TAIL}`, tools: TOOLS, input: [{ role: "user", content: "Hi" }] };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(back).toEqual(original);
    expect(out.refs.find((r) => r.path[0] === "instructions")?.rest).toBe(`\n\n${TAIL}`);
    expect((out.request as { instructions: unknown }).instructions).toBeNull();
  });

  it("round-trips an OpenAI-compatible chat body whose first message is the system prompt", () => {
    const request = {
      model: "nebius-x",
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: "Hi" },
      ],
      tools: TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
    };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(back).toEqual(original);
    expect(out.refs.find((r) => r.path.join(".") === "messages.0.content")?.rest).toBeUndefined();
  });

  it("round-trips a Bedrock Converse body with a cachePoint and toolConfig", () => {
    const request = {
      modelId: "amazon.nova",
      system: [{ text: SYSTEM }, { cachePoint: { type: "default" } }, { text: TAIL }],
      toolConfig: { tools: TOOLS.map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.input_schema } } })) },
      messages: [{ role: "user", content: [{ text: "Hi" }] }],
    };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(back).toEqual(original);
    expect(out.refs.map((r) => r.path)).toEqual(expect.arrayContaining([["toolConfig"], ["system", 0, "text"]]));
  });

  it("round-trips the provider-level {prompt, tools} stand-in", () => {
    const request = {
      prompt: [
        { role: "system", content: `${SYSTEM}\n\n${TAIL}` },
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ],
      tools: TOOLS.map((t) => ({ type: "function", name: t.name, description: t.description, inputSchema: t.input_schema })),
    };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(back).toEqual(original);
    expect(out.refs).toHaveLength(2);
  });

  it("leaves a short system prompt and absent or small tools inline", () => {
    const short = "Be brief.";
    const request = { system: short, messages: [{ role: "user", content: "x".repeat(2000) }], tools: [{ name: "a" }] };
    const out = extractBlobs(request, short);
    expect(out.refs).toEqual([]);
    expect(out.request).toBe(request);
    expect(extractBlobs({ messages: [{ role: "user", content: "x".repeat(3000) }] }, SYSTEM).refs).toEqual([]);
  });

  it("stores the same prompt once when it appears in several places", () => {
    const request = { a: SYSTEM, b: { c: [SYSTEM] }, tools: TOOLS };
    const { out, back, original } = roundTrip(request, SYSTEM);
    expect(out.blobs).toHaveLength(2);
    expect(back).toEqual(original);
  });

  it("hashes the same content to the same value whatever the key order", () => {
    expect(blobHash({ a: 1, b: [{ c: 2, d: 3 }] })).toBe(blobHash({ b: [{ d: 3, c: 2 }], a: 1 }));
    expect(blobHash({ a: 1 })).not.toBe(blobHash({ a: 2 }));
  });

  it("leaves a placeholder where a blob is missing and keeps the rest of the request", () => {
    const out = extractBlobs({ instructions: `${SYSTEM}\n\n${TAIL}`, tools: TOOLS, input: "Hi" }, SYSTEM);
    const back = rehydrateRequest(stored(out.request), stored(out.refs) as ExchangeBlobRef[], new Map()) as Record<string, unknown>;
    const hash = out.refs.find((r) => r.path[0] === "instructions")!.hash;
    expect(back.instructions).toBe(missingBlobText(hash) + `\n\n${TAIL}`);
    expect(back.tools).toBe(missingBlobText(out.refs.find((r) => r.path[0] === "tools")!.hash));
    expect(back.input).toBe("Hi");
  });

  it("shrinks a 39 KB request by at least 80 percent", () => {
    const system = "S".repeat(22 * 1024);
    const tools = Array.from({ length: 16 }, (_, i) => ({ name: `t${i}`, description: "d".repeat(1000) }));
    const request = { model: "m", system: [{ type: "text", text: system }], tools, messages: [{ role: "user", content: "m".repeat(3 * 1024) }] };
    const before = JSON.stringify(request).length;
    const after = JSON.stringify(extractBlobs(request, system).request).length;
    console.info(`stored request size: ${before} -> ${after} bytes (${Math.round((1 - after / before) * 100)}% smaller)`);
    expect(after).toBeLessThanOrEqual(before * 0.2);
  });
});
