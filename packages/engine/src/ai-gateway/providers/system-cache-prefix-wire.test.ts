// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { jsonSchema, tool, type ModelMessage } from "ai";
import { AnthropicProvider } from "./anthropic.js";
import { BedrockProvider } from "./bedrock.js";
import { OpenAIProvider } from "./openai.js";
import { NebiusProvider } from "./nebius.js";
import type { ChatRequest } from "../types.js";

// The real provider SDKs serialize the request; only the network is stubbed and
// the assertions read the body that would have been sent. The property under
// test: the cache breakpoint on the agent's system prompt covers only text that
// is identical for every conversation of the agent. System text that belongs
// to one conversation (a hook's one-shot context, a persisted system row) must
// sit after that breakpoint, or every new conversation rewrites the whole
// tools + system prefix instead of reading it.

const AGENT_SYSTEM = "You are the assistant of a generic service.\n\n---\n\n## Rules\n\nAnswer briefly.";
const TOOLS = {
  lookup: tool({
    description: "Look up a record by reference.",
    inputSchema: jsonSchema({ type: "object", properties: { ref: { type: "string" } }, required: ["ref"], additionalProperties: false }),
  }),
};

let sentBodies: Record<string, unknown>[] = [];

function fakeResponseFor(url: string): unknown {
  if (url.includes("anthropic.com")) {
    return {
      id: "msg_1", type: "message", role: "assistant", model: "claude", content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  if (url.includes("bedrock")) {
    return {
      output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 },
    };
  }
  if (url.endsWith("/responses")) {
    return {
      id: "resp_1", object: "response", created_at: 0, status: "completed", model: "m",
      output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  }
  return {
    id: "c1", object: "chat.completion", created: 0, model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

beforeEach(() => {
  sentBodies = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sentBodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(fakeResponseFor(url)), { status: 200, headers: { "content-type": "application/json" } });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A first contact: the agent's system prompt, then one conversation's own system text, then the user's message. */
function firstContact(conversationSystemText: string[]): ModelMessage[] {
  return [
    ...conversationSystemText.map((content): ModelMessage => ({ role: "system", content })),
    { role: "user", content: "Hello" },
  ];
}

async function send(
  provider: typeof AnthropicProvider,
  modelId: string,
  apiKeys: ChatRequest["apiKeys"],
  messages: ModelMessage[],
): Promise<Record<string, unknown>> {
  const before = sentBodies.length;
  await provider.chat({ tier: "standard", system: AGENT_SYSTEM, messages, tools: TOOLS, maxSteps: 1, apiKeys }, modelId);
  expect(sentBodies.length).toBe(before + 1);
  return sentBodies[before];
}

/**
 * The request in the order the provider reads it for caching (tools, then
 * system, then messages), one entry per block, each flagged when a cache
 * breakpoint closes it. The marker itself is left out of the compared bytes.
 */
type Segment = { label: string; bytes: string; breakpoint: boolean };

function anthropicSegments(body: Record<string, unknown>): Segment[] {
  const out: Segment[] = [];
  const push = (label: string, block: Record<string, unknown>) => {
    const { cache_control, ...rest } = block;
    out.push({ label, bytes: JSON.stringify(rest), breakpoint: cache_control !== undefined });
  };
  for (const t of (body.tools ?? []) as Record<string, unknown>[]) push(`tool:${String(t.name)}`, t);
  ((body.system ?? []) as Record<string, unknown>[]).forEach((b, i) => push(`system[${i}]`, b));
  ((body.messages ?? []) as { role: string; content: Record<string, unknown>[] }[]).forEach((m, i) =>
    m.content.forEach((p, j) => push(`messages[${i}].${m.role}[${j}]`, p)),
  );
  return out;
}

function bedrockSegments(body: Record<string, unknown>): Segment[] {
  const out: Segment[] = [];
  const walk = (label: string, blocks: Record<string, unknown>[]) =>
    blocks.forEach((b, i) => {
      if (b.cachePoint) {
        if (out.length > 0) out[out.length - 1].breakpoint = true;
        return;
      }
      out.push({ label: `${label}[${i}]`, bytes: JSON.stringify(b), breakpoint: false });
    });
  const toolConfig = body.toolConfig as { tools?: Record<string, unknown>[] } | undefined;
  walk("tools", toolConfig?.tools ?? []);
  walk("system", (body.system ?? []) as Record<string, unknown>[]);
  ((body.messages ?? []) as { role: string; content: Record<string, unknown>[] }[]).forEach((m, i) =>
    walk(`messages[${i}].${m.role}`, m.content),
  );
  return out;
}

/** Where two requests first differ, and whether a cache breakpoint closed the prefix before that point. */
function firstDifference(a: Segment[], b: Segment[]): { label: string; cachedPrefixIntact: boolean } {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i].bytes !== b[i].bytes) {
      return { label: a[i].label, cachedPrefixIntact: a.slice(0, i).some((s) => s.breakpoint) };
    }
  }
  throw new Error("the two requests are identical");
}

const INJECTED_A = "[OPENING] Greet the caller as Ada.";
const INJECTED_B = "[OPENING] Greet the caller as Bruno.";

describe("conversation system text and the cached tools + system prefix", () => {
  it("Anthropic: two conversations with different injected text share the cached prefix", async () => {
    const keys = { anthropic: "test" };
    const a = anthropicSegments(await send(AnthropicProvider, "claude-sonnet-4-6", keys, firstContact([INJECTED_A])));
    const b = anthropicSegments(await send(AnthropicProvider, "claude-sonnet-4-6", keys, firstContact([INJECTED_B])));

    const diff = firstDifference(a, b);
    expect(diff.cachedPrefixIntact).toBe(true);
    // The marked block is exactly the agent's system prompt.
    const marked = a.filter((s) => s.label.startsWith("system") && s.breakpoint);
    expect(marked.map((s) => JSON.parse(s.bytes).text)).toEqual([AGENT_SYSTEM]);
    // The injected text still reaches the model, in a system block after it.
    expect(a.some((s) => s.label.startsWith("system") && JSON.parse(s.bytes).text === INJECTED_A)).toBe(true);
  });

  it("Bedrock: two conversations with different injected text share the cached prefix", async () => {
    const keys = { bedrock_api_key: "test", bedrock_region: "eu-west-1" };
    const model = "eu.anthropic.claude-sonnet-4-6";
    const a = bedrockSegments(await send(BedrockProvider, model, keys, firstContact([INJECTED_A])));
    const b = bedrockSegments(await send(BedrockProvider, model, keys, firstContact([INJECTED_B])));

    const diff = firstDifference(a, b);
    expect(diff.cachedPrefixIntact).toBe(true);
    const marked = a.filter((s) => s.label.startsWith("system") && s.breakpoint);
    expect(marked.map((s) => JSON.parse(s.bytes).text)).toEqual([AGENT_SYSTEM]);
    expect(a.some((s) => s.label.startsWith("system") && JSON.parse(s.bytes).text === INJECTED_A)).toBe(true);
  });

  it("Bedrock without cache support: one plain system text, unchanged", async () => {
    const keys = { bedrock_api_key: "test", bedrock_region: "eu-west-1" };
    const body = await send(BedrockProvider, "qwen.qwen3-32b-v1:0", keys, firstContact([INJECTED_A]));
    expect(body.system).toEqual([{ text: `${AGENT_SYSTEM}\n\n${INJECTED_A}` }]);
  });
});

describe("providers without cache markers receive the same system text as before", () => {
  const PERSISTED = "## Trigger context\n\nOrder 42 shipped.";
  const history: ModelMessage[] = [
    { role: "system", content: PERSISTED },
    { role: "user", content: "Where is my order?" },
    { role: "assistant", content: "On its way." },
    { role: "system", content: INJECTED_A },
    { role: "user", content: "Thanks" },
  ];
  const expected = `${AGENT_SYSTEM}\n\n${PERSISTED}\n\n${INJECTED_A}`;

  /** The text of every system/developer message in a chat-completions or responses body. */
  function systemTexts(body: Record<string, unknown>): unknown[] {
    const list = (body.messages ?? body.input ?? []) as { role: string; content: unknown }[];
    return list.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content);
  }

  it("OpenAI", async () => {
    const body = await send(OpenAIProvider, "gpt-4.1", { openai: "test" }, history);
    expect(systemTexts(body)).toEqual([expected]);
  });

  it("OpenAI-compatible", async () => {
    const body = await send(NebiusProvider, "Qwen/Qwen3-32B", { nebius: "test" }, history);
    expect(systemTexts(body)).toEqual([expected]);
  });
});

describe("cache breakpoints of a multi-step turn with conversation system text and the user turn cached", () => {
  // Anthropic and Bedrock refuse a request with more than four breakpoints. With
  // history and the user turn cached, a turn already sits at four from its
  // second step: the conversation's own system text must not add a fifth.
  const STEPS = 4;
  const turn: ModelMessage[] = [
    { role: "system", content: INJECTED_A },
    { role: "user", content: "Where is my order?" },
    { role: "assistant", content: "Which one?" },
    { role: "user", content: "Number 42" },
  ];
  const toolsThatAnswer = {
    lookup: tool({
      description: TOOLS.lookup.description,
      inputSchema: TOOLS.lookup.inputSchema,
      execute: async () => "shipped",
    }),
  };

  /** Each request asks for a tool until the last one, which answers. */
  function stubToolCalls(toolCallFor: (url: string, call: number) => unknown): void {
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      sentBodies.push(JSON.parse(String(init?.body)));
      const body = sentBodies.length < STEPS ? toolCallFor(url, sentBodies.length) : fakeResponseFor(url);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
  }

  async function runTurn(provider: typeof AnthropicProvider, modelId: string, apiKeys: ChatRequest["apiKeys"]) {
    await provider.chat(
      {
        tier: "standard",
        system: AGENT_SYSTEM,
        messages: turn,
        tools: toolsThatAnswer,
        maxSteps: STEPS,
        apiKeys,
        cacheConfig: { enabled: true, ttl: "5m", userTurn: true },
      },
      modelId,
    );
    expect(sentBodies).toHaveLength(STEPS);
  }

  it("Anthropic: never above four, and the conversation's text stays unmarked", async () => {
    stubToolCalls((_url, call) => ({
      id: `msg_${call}`, type: "message", role: "assistant", model: "claude",
      content: [{ type: "tool_use", id: `toolu_${call}`, name: "lookup", input: { ref: "42" } }],
      stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }));
    await runTurn(AnthropicProvider, "claude-sonnet-4-6", { anthropic: "test" });

    const counts = sentBodies.map((body) => anthropicSegments(body).filter((s) => s.breakpoint).length);
    expect(counts).toEqual([3, 4, 4, 4]);
    for (const body of sentBodies) {
      const own = anthropicSegments(body).find((s) => s.label.startsWith("system") && JSON.parse(s.bytes).text === INJECTED_A);
      expect(own?.breakpoint).toBe(false);
    }
  });

  it("Bedrock: never above four, and the conversation's text stays unmarked", async () => {
    stubToolCalls((_url, call) => ({
      output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: `t${call}`, name: "lookup", input: { ref: "42" } } }] } },
      stopReason: "tool_use", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, metrics: { latencyMs: 1 },
    }));
    await runTurn(BedrockProvider, "eu.anthropic.claude-sonnet-4-6", { bedrock_api_key: "test", bedrock_region: "eu-west-1" });

    const counts = sentBodies.map((body) => bedrockSegments(body).filter((s) => s.breakpoint).length);
    expect(counts).toEqual([3, 4, 4, 4]);
    for (const body of sentBodies) {
      const own = bedrockSegments(body).find((s) => s.label.startsWith("system") && JSON.parse(s.bytes).text === INJECTED_A);
      expect(own?.breakpoint).toBe(false);
    }
  });
});

describe("OpenAI cache breakpoints over a conversation", () => {
  const BREAKPOINT = { mode: "explicit" };
  const MARKED_MODEL = "gpt-6.1-terra";
  const keys = { openai: "test" };
  const lookup = tool({ description: TOOLS.lookup.description, inputSchema: TOOLS.lookup.inputSchema, execute: async () => "shipped" });

  type Item = Record<string, unknown> & { role?: string; content?: unknown };
  type Part = Record<string, unknown> & { text?: string };
  const inputOf = (body: Record<string, unknown>) => body.input as Item[];
  const partsOf = (item: Item): Part[] => (Array.isArray(item.content) ? item.content : []);

  /** The texts that close a cached prefix, in request order. */
  const markedTexts = (body: Record<string, unknown>) =>
    inputOf(body).flatMap(partsOf).filter((p) => p.prompt_cache_breakpoint).map((p) => {
      expect(p.prompt_cache_breakpoint).toEqual(BREAKPOINT);
      return p.text;
    });

  /** The request as it was before breakpoints: markers off, the system text in one plain message. */
  function withoutBreakpoints(body: Record<string, unknown>): Record<string, unknown> {
    const isSystem = (m: Item) => m.role === "developer" || m.role === "system";
    const system = inputOf(body).filter(isSystem).map((m) => (typeof m.content === "string" ? m.content : partsOf(m).map((p) => p.text).join("")));
    const rest = inputOf(body).filter((m) => !isSystem(m)).map((m) =>
      Array.isArray(m.content) ? { ...m, content: partsOf(m).map(({ prompt_cache_breakpoint: _marker, ...part }) => part) } : m,
    );
    return { ...body, input: [...(system.length > 0 ? [{ role: "developer", content: system.join("") }] : []), ...rest] };
  }

  const words = (n: number) => `Question ${n}`;
  const turnContext = (n: number) => ({ type: "text" as const, text: `<context>\nminute ${n}\n</context>` });
  /** Turn `n` as the pipeline sends it: earlier turns as plain text, the context block on this one only. */
  function turn(n: number, from = 1): ModelMessage[] {
    const history = Array.from({ length: n - from }, (_, i): ModelMessage[] => [
      { role: "user", content: words(from + i) },
      { role: "assistant", content: `Answer ${from + i}` },
    ]).flat();
    return [...history, { role: "user", content: [{ type: "text", text: words(n) }, turnContext(n)] }];
  }

  async function bodiesOf(request: Partial<ChatRequest>, modelId = MARKED_MODEL): Promise<Record<string, unknown>[]> {
    const before = sentBodies.length;
    await OpenAIProvider.chat({ tier: "standard", system: AGENT_SYSTEM, messages: turn(1), tools: { lookup }, maxSteps: 1, apiKeys: keys, ...request }, modelId);
    return sentBodies.slice(before);
  }

  /** The new request, the one a disabled cache sends, and the proof that they differ by the markers alone. */
  async function markedRequest(request: Partial<ChatRequest>): Promise<Record<string, unknown>> {
    const [body] = await bodiesOf(request);
    const [unmarked] = await bodiesOf({ ...request, cacheConfig: { enabled: false, ttl: "1h" } });
    expect(JSON.stringify(unmarked)).not.toContain("prompt_cache");
    expect(withoutBreakpoints(body)).toEqual(unmarked);
    return body;
  }

  it("closes the agent's system text and the user's words, turn after turn", async () => {
    // Longer than the four breakpoints a request may write.
    for (let n = 1; n <= 7; n++) {
      expect(markedTexts(await markedRequest({ messages: turn(n) }))).toEqual([AGENT_SYSTEM, words(n)]);
    }
  });

  it("the next turn repeats everything up to the marked words, and its message ends there", async () => {
    const [current] = await bodiesOf({ messages: turn(3) });
    const [next] = await bodiesOf({ messages: turn(4) });
    const at = inputOf(current).length - 1;
    expect(inputOf(withoutBreakpoints(next)).slice(0, at)).toEqual(inputOf(withoutBreakpoints(current)).slice(0, at));
    expect(inputOf(next)[at].content).toEqual([{ type: "input_text", text: words(3) }]);
  });

  it("keeps the conversation's own text after the agent's breakpoint", async () => {
    const own: ModelMessage = { role: "system", content: INJECTED_A };
    const body = await markedRequest({ messages: [own, ...turn(2)] });
    expect(markedTexts(body)).toEqual([AGENT_SYSTEM, words(2)]);
    expect(inputOf(body)[1]).toEqual({ role: "developer", content: `\n\n${INJECTED_A}` });
  });

  it("keeps the same two breakpoints on every step of a tool loop", async () => {
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      const call = sentBodies.length;
      const response = fakeResponseFor("/responses") as Record<string, unknown>;
      if (call < 6) response.output = [{ type: "function_call", id: `fc_${call}`, call_id: `call_${call}`, name: "lookup", arguments: '{"ref":"42"}', status: "completed" }];
      return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
    });
    const steps = await bodiesOf({ messages: turn(2), maxSteps: 6 });
    expect(steps).toHaveLength(6);
    for (const body of steps) expect(markedTexts(body)).toEqual([AGENT_SYSTEM, words(2)]);
  });

  it("follows a history that a summary shortened", async () => {
    expect(markedTexts(await markedRequest({ messages: turn(9, 7) }))).toEqual([AGENT_SYSTEM, words(9)]);
  });

  it("closes the words before an attachment, and nothing when the message opens with one", async () => {
    const image = { type: "image" as const, image: "iVBORw0KGgo=", mediaType: "image/png" };
    const withWords: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: words(1) }, image, turnContext(1)] }];
    expect(markedTexts(await markedRequest({ messages: withWords }))).toEqual([AGENT_SYSTEM, words(1)]);
    const alone: ModelMessage[] = [{ role: "user", content: [image, turnContext(1)] }];
    expect(markedTexts(await markedRequest({ messages: alone }))).toEqual([AGENT_SYSTEM]);
  });

  it("leaves a message without a context block to the automatic breakpoint", async () => {
    expect(markedTexts(await markedRequest({ messages: [{ role: "user", content: words(1) }] }))).toEqual([AGENT_SYSTEM]);
  });

  it("without a system text closes the user's words alone", async () => {
    expect(markedTexts(await markedRequest({ system: undefined }))).toEqual([words(1)]);
  });

  it("leaves the provider options of the request as they were", async () => {
    const providerOptions = { openai: { reasoningEffort: "none", strictJsonSchema: false, textVerbosity: "low" } };
    const body = await markedRequest({ providerOptions });
    expect(body).toMatchObject({ reasoning: { effort: "none" }, text: { verbosity: "low" }, store: false });
  });

  it.each(["gpt-5.4-mini", "gpt-4.1", "o3", "gpt-6.1-custom", "ft:gpt-6.1-terra:acme"])("%s gets no breakpoint", async (modelId) => {
    const messages: ModelMessage[] = [{ role: "system", content: INJECTED_A }, ...turn(2)];
    const [body] = await bodiesOf({ messages }, modelId);
    const [off] = await bodiesOf({ messages, cacheConfig: { enabled: false, ttl: "1h" } }, modelId);
    expect(body).toEqual(off);
    expect(JSON.stringify(body)).not.toContain("prompt_cache");
  });

  describe("messages no later request repeats", () => {
    const singleUse = { enabled: true, ttl: "1h" as const, singleUseMessages: true };

    /** The bodies of one call on either path, tool loop included. */
    async function sent(path: "chat" | "stream", request: Partial<ChatRequest>, provider = OpenAIProvider, modelId = MARKED_MODEL): Promise<Record<string, unknown>[]> {
      const before = sentBodies.length;
      const full: ChatRequest = { tier: "standard", system: AGENT_SYSTEM, messages: turn(2), apiKeys: keys, ...request };
      if (path === "chat") await provider.chat(full, modelId);
      else {
        // The stub answers with plain JSON, which is not a stream: only the request matters here.
        const stream = await provider.chatStream!(full, modelId);
        await stream.response.catch(() => undefined);
      }
      expect(sentBodies.length).toBeGreaterThan(before);
      return sentBodies.slice(before);
    }

    it.each(["chat", "stream"] as const)("%s: asks to cache the agent's system text and nothing after it", async (path) => {
      const own: ModelMessage = { role: "system", content: INJECTED_A };
      const providerOptions = { openai: { reasoningEffort: "none", textVerbosity: "low" } };
      const request = { messages: [own, ...turn(2)], maxSteps: 15, tools: {}, providerOptions };
      const [body] = await sent(path, { ...request, cacheConfig: singleUse });
      const [unmarked] = await sent(path, { ...request, cacheConfig: { enabled: false, ttl: "1h" } });

      expect(markedTexts(body)).toEqual([AGENT_SYSTEM]);
      expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
      // The markers and the mode are the whole difference: text and options are the request's.
      expect(withoutBreakpoints(body)).toEqual({ ...unmarked, prompt_cache_options: { mode: "explicit" } });
      expect(body).toMatchObject({ reasoning: { effort: "none" }, text: { verbosity: "low" }, store: false });
    });

    it("applies to a call that offers tools and stops at the first step", async () => {
      const [body] = await sent("chat", { tools: { lookup }, maxSteps: 1, cacheConfig: singleUse });
      expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
      expect(markedTexts(body)).toEqual([AGENT_SYSTEM]);
    });

    it("without a system text writes nothing", async () => {
      const [body] = await sent("chat", { system: undefined, cacheConfig: singleUse });
      expect(body.prompt_cache_options).toEqual({ mode: "explicit" });
      expect(markedTexts(body)).toEqual([]);
    });

    const bedrockKeys = { bedrock_api_key: "test", bedrock_region: "eu-west-1" };
    it.each([
      ["a call that can loop over tools", { tools: { lookup }, maxSteps: 2 }, OpenAIProvider, MARKED_MODEL],
      ["an earlier OpenAI model", {}, OpenAIProvider, "gpt-5.4-mini"],
      ["a disabled cache", { cacheConfig: { enabled: false, ttl: "1h" as const } }, OpenAIProvider, MARKED_MODEL],
      ["Anthropic", { apiKeys: { anthropic: "test" } }, AnthropicProvider, "claude-sonnet-4-6"],
      ["Bedrock", { apiKeys: bedrockKeys }, BedrockProvider, "eu.anthropic.claude-sonnet-4-6"],
    ])("changes nothing for %s", async (_name, request: Partial<ChatRequest>, provider, modelId) => {
      const cacheConfig = request.cacheConfig ?? { enabled: true, ttl: "1h" };
      for (const path of ["chat", "stream"] as const) {
        const without = await sent(path, { ...request, cacheConfig }, provider, modelId);
        const withSignal = await sent(path, { ...request, cacheConfig: { ...cacheConfig, singleUseMessages: true } }, provider, modelId);
        expect(JSON.stringify(withSignal)).toBe(JSON.stringify(without));
        expect(JSON.stringify(withSignal)).not.toContain("prompt_cache_options");
      }
    });
  });

  it("reads the cached and written tokens of the response", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      ...(fakeResponseFor("/responses") as object),
      usage: { input_tokens: 3000, input_tokens_details: { cached_tokens: 2400, cache_write_tokens: 500 }, output_tokens: 10 },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const { usage } = await OpenAIProvider.chat({ tier: "standard", system: AGENT_SYSTEM, messages: turn(1), apiKeys: keys }, MARKED_MODEL);
    expect(usage).toMatchObject({ promptTokens: 3000, cachedInputTokens: 2400, cacheCreationInputTokens: 500 });
  });
});
