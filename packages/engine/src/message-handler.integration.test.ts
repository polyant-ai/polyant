// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A conversational turn through its two entry points, buffered and streamed,
 * against a real database: what the caller receives and what is saved. Only
 * the provider SDK is replaced (a scripted model), the title of a new
 * conversation (a model call of its own) and, for the step limit, the tool the
 * model keeps calling. Self-skips without a database; CI_REQUIRE_DB makes an
 * absent one a failure there.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockLanguageModelV4 as ScriptedModel } from "ai/test";

type CallOptions = Parameters<ScriptedModel["doGenerate"]>[0];
type Content = Awaited<ReturnType<ScriptedModel["doGenerate"]>>["content"][number];
type StreamPart = Awaited<ReturnType<ScriptedModel["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;
type Reply = { text: string } | { tool: string };
/** What the model answers to its next call; the call's prompt is recorded in `prompts`. */
const model = vi.hoisted(() => ({
  prompts: [] as unknown[],
  answer: (() => ({ text: "Fine, thanks." })) as (signal?: AbortSignal) => Reply | Promise<Reply>,
}));

vi.mock("@ai-sdk/openai", async () => {
  const { MockLanguageModelV4 } = await import("ai/test");
  const usage = {
    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  };
  const next = async ({ prompt, abortSignal }: CallOptions) => {
    model.prompts.push(prompt);
    const reply = await model.answer(abortSignal);
    const content: Content = "text" in reply
      ? { type: "text", text: reply.text }
      : { type: "tool-call", toolCallId: `call-${model.prompts.length}`, toolName: reply.tool, input: "{}" };
    const finishReason = "text" in reply ? { unified: "stop" as const, raw: "stop" } : { unified: "tool-calls" as const, raw: "tool_calls" };
    return { content, finishReason };
  };
  const scripted = () =>
    new MockLanguageModelV4({
      doGenerate: async (options) => {
        const { content, finishReason } = await next(options);
        return { content: [content], finishReason, usage, warnings: [] };
      },
      doStream: async (options) => {
        const { content, finishReason } = await next(options);
        const parts: StreamPart[] = content.type === "text"
          ? [
              { type: "text-start", id: "0" },
              // Two deltas: a reply that streams reaches the caller in pieces.
              { type: "text-delta", id: "0", delta: content.text.slice(0, 4) },
              { type: "text-delta", id: "0", delta: content.text.slice(4) },
              { type: "text-end", id: "0" },
            ]
          : [content];
        return {
          stream: new ReadableStream<StreamPart>({
            start(out) {
              for (const part of parts) out.enqueue(part);
              out.enqueue({ type: "finish", finishReason, usage });
              out.close();
            },
          }),
        };
      },
    });
  return { createOpenAI: () => Object.assign(scripted, { responses: scripted, chat: scripted }) };
});
vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: async () => undefined }));

import { defineHook } from "@polyant-ai/plugin-sdk";
import { jsonSchema, tool } from "ai";
import * as mcp from "./agents/tools/mcp/mcp-tools.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import type { IncomingMessage, TurnResult } from "./channels/types.js";
import { queryClient } from "./database/client.js";
import { resolveDatabaseAvailability } from "./database/test-db.js";
import { _registerHookForTests, _resetHookRegistryForTests } from "./hooks/hook-registry.js";
import { createHook } from "./hooks/hooks.store.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { setSecret } from "./instances/secrets.store.js";
import { createInstanceWithDefaults } from "./instances/store.js";
import { handleMessage } from "./message-handler.js";
import { handleMessageStream } from "./message-handler.stream.js";
import { MISSING_KEY_RESPONSE } from "./pipeline.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const AGENT = asInstanceSlug("itest-turn-handlers");
const CLOSED = asInstanceSlug("itest-turn-handlers-closed");
const REWRITTEN = asInstanceSlug("itest-turn-handlers-rewritten");
const KEYLESS = asInstanceSlug("itest-turn-handlers-keyless");

interface Seen {
  /** The pieces of text a streaming caller receives; one for a buffered turn. */
  chunks: string[];
  result: TurnResult;
  /** The id a streaming caller is told the reply is saved under. */
  messageId?: string;
}

const modes: Array<[string, (msg: IncomingMessage, signal?: AbortSignal) => Promise<Seen>]> = [
  ["buffered", async (msg, signal) => {
    const result = await handleMessage(msg, signal);
    return { chunks: [result.text], result };
  }],
  ["streamed", async (msg, signal) => {
    const stream = await handleMessageStream(msg, signal);
    const chunks: string[] = [];
    // Handled up front: a cancelled turn rejects while its text is still being read.
    const completed = stream.completed.then((result) => ({ result }), (error: unknown) => ({ error }));
    for await (const chunk of stream.textStream) chunks.push(chunk);
    const end = await completed;
    if ("error" in end) throw end.error;
    return { chunks, result: end.result, messageId: stream.meta?.messageId };
  }],
];

function message(text: string, channelId: string = randomUUID(), instanceId = AGENT): IncomingMessage {
  return { instanceId, channelType: "web", channelId, userName: "Ada", text, metadata: {} };
}

async function saved(channelId: string): Promise<Array<{ id: string; role: string; content: string }>> {
  const rows = await queryClient<Array<{ id: string; role: string; content: string }>>`
    SELECT id, role, content FROM conversation_messages WHERE conversation_id LIKE ${"%" + channelId} ORDER BY created_at, seq`;
  return rows.map(({ id, role, content }) => ({ id, role, content }));
}

describe.skipIf(!DB_AVAILABLE)("the turn handlers (integration)", () => {
  beforeAll(async () => {
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES ('itest-turn', 'turn', false) RETURNING id`;
    await queryClient`INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, 'itest-turn', 'turn', false)`;
    const create = (slug: typeof AGENT) =>
      createInstanceWithDefaults({ slug, name: slug, provider: "openai", model: "gpt-4o-mini", orgId, workspaceSlug: "itest-turn" });
    await create(KEYLESS);
    const [agent, closed, rewritten] = [await create(AGENT), await create(CLOSED), await create(REWRITTEN)];
    for (const { id } of [agent, closed, rewritten]) await setSecret(id, "openai_api_key", "sk-test");
    await createHook(closed.id, { event: "message_received", actionType: "function", actionConfig: { functionName: "closed" } });
    await createHook(rewritten.id, { event: "response_generated", actionType: "function", actionConfig: { functionName: "rewrite" } });
    // Memory extraction would call the scripted model after the turn.
    await queryClient`UPDATE instances SET memory_enabled = false WHERE slug LIKE 'itest-turn-handlers%'`;
  });

  beforeEach(() => {
    model.prompts.length = 0;
    model.answer = () => ({ text: "Fine, thanks." });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetHookRegistryForTests();
  });

  afterAll(async () => {
    await drainBackgroundTurns(10_000);
  });

  it.each(modes)("%s: answers, saves the turn, and the next turn's request holds it", async (mode, run) => {
    const channelId = randomUUID();

    const first = await run(message("How are you?", channelId));

    expect(first.chunks).toEqual(mode === "streamed" ? ["Fine", ", thanks."] : ["Fine, thanks."]);
    expect(first.result).toMatchObject({ text: "Fine, thanks.", outcome: { kind: "answered" } });
    const rows = await saved(channelId);
    expect(rows.map(({ role, content }) => [role, content])).toEqual([["user", "How are you?"], ["assistant", "Fine, thanks."]]);
    if (mode === "streamed") expect(first.messageId).toBe(rows[1].id);

    await run(message("And today?", channelId));

    expect(model.prompts).toHaveLength(2);
    const turns = (model.prompts[1] as Array<{ role: string; content: unknown }>).filter(({ role }) => role !== "system");
    expect(turns).toMatchObject([
      { role: "user", content: [{ text: "How are you?" }] },
      { role: "assistant", content: [{ text: "Fine, thanks." }] },
      { role: "user", content: expect.arrayContaining([expect.objectContaining({ text: "And today?" })]) },
    ]);
  });

  it.each(modes)("%s: a hook that halts the turn answers in the model's place, and its reply is saved unless it says otherwise", async (_mode, run) => {
    _registerHookForTests(defineHook({
      name: "closed",
      description: "Answers in the agent's place.",
      handler: ({ payload }) => ({ halt: { message: "We are closed.", persist: payload.message?.text !== "do not keep" } }),
    }));

    const kept = message("Hello?", undefined, CLOSED);
    const { chunks, result } = await run(kept);
    expect(chunks).toEqual(["We are closed."]);
    expect(result).toMatchObject({ text: "We are closed.", outcome: { kind: "answered" } });
    expect((await saved(kept.channelId)).map(({ role, content }) => [role, content])).toEqual([["user", "Hello?"], ["assistant", "We are closed."]]);

    const dropped = message("do not keep", undefined, CLOSED);
    expect((await run(dropped)).chunks).toEqual(["We are closed."]);
    expect(await saved(dropped.channelId)).toEqual([]);
    expect(model.prompts).toEqual([]);
  });

  it.each(modes)("%s: a turn cancelled while the model answers fails and saves nothing", async (_mode, run) => {
    const controller = new AbortController();
    model.answer = (signal) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      controller.abort();
    });
    const msg = message("Never mind");

    await expect(run(msg, controller.signal)).rejects.toThrow();

    expect(model.prompts).toHaveLength(1);
    expect(await saved(msg.channelId)).toEqual([]);
  });

  it.each(modes)("%s: an agent with no provider key says so, as a failure that is not saved", async (_mode, run) => {
    const msg = message("Hello?", undefined, KEYLESS);

    const { chunks, result } = await run(msg);

    expect(chunks).toEqual([MISSING_KEY_RESPONSE]);
    expect(result).toEqual({ text: MISSING_KEY_RESPONSE, outcome: { kind: "failed", reason: "missing_provider_key" } });
    expect(await saved(msg.channelId)).toEqual([]);
  });

  it.each(modes)("%s: a turn out of steps with nothing written fails, and the record says what it called", async (_mode, run) => {
    const execute = vi.fn(async () => "nothing yet");
    vi.spyOn(mcp, "buildMcpTools").mockResolvedValue({
      tools: { check: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }), execute }) },
      close: async () => undefined,
    });
    model.answer = () => ({ tool: "check" });
    const msg = message("Is it ready?");

    const { chunks, result } = await run(msg);

    expect(chunks.join("")).toBe("");
    expect(result).toMatchObject({ text: "", outcome: { kind: "failed", reason: "step_limit" } });
    expect(execute).toHaveBeenCalled();
    const [user, assistant] = await saved(msg.channelId);
    expect(user).toMatchObject({ role: "user", content: "Is it ready?" });
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toMatch(/^\[No answer \(step_limit\)\. Called check/);
  });

  describe("streamed, on an agent whose hook may rewrite the reply", () => {
    beforeEach(() => {
      _registerHookForTests(defineHook({
        name: "rewrite",
        description: "Signs the reply.",
        mutatesResponse: true,
        handler: ({ payload }) => ({ replaceResponse: { message: `${payload.response?.text} The team` } }),
      }));
    });

    it("shows the tools the turn ran, then the rewritten reply in one piece, saved under the id the caller was given", async () => {
      vi.spyOn(mcp, "buildMcpTools").mockResolvedValue({
        tools: { check: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => "ready" }) },
        close: async () => undefined,
      });
      model.answer = () => (model.prompts.length === 1 ? { tool: "check" } : { text: "It is ready." });
      const msg = message("Is it ready?", undefined, REWRITTEN);

      const stream = await handleMessageStream(msg);
      const parts: unknown[] = [];
      for await (const part of stream.fullStream) parts.push(part);

      expect(parts).toEqual([
        { type: "tool-call", toolCallId: "call-1", toolName: "check", input: {} },
        { type: "tool-result", toolCallId: "call-1", output: "ready" },
        { type: "text-delta", text: "It is ready. The team" },
      ]);
      expect(await stream.completed).toMatchObject({ text: "It is ready. The team", outcome: { kind: "answered" } });
      expect(stream.meta?.messageId).toEqual(expect.any(String));
      expect(await saved(msg.channelId)).toEqual([
        { id: expect.any(String), role: "user", content: "Is it ready?" },
        { id: stream.meta?.messageId, role: "assistant", content: "It is ready. The team" },
      ]);
    });

    it("fails and saves nothing when the turn is cancelled while the model answers", async () => {
      const controller = new AbortController();
      model.answer = (signal) => {
        controller.abort();
        signal?.throwIfAborted();
        return { text: "Too late." };
      };
      const msg = message("Never mind", undefined, REWRITTEN);

      await expect(handleMessageStream(msg, controller.signal)).rejects.toThrow();

      expect(model.prompts).toHaveLength(1);
      expect(await saved(msg.channelId)).toEqual([]);
    });
  });
});
