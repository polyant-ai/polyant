// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The post-response abort gate against a real database.
 *
 * A turn that the message coordinator aborts (a newer fragment arrived) is
 * re-run from scratch, so it must leave nothing behind: no user or assistant
 * row in `conversation_messages`, and none of the state its hooks wrote. The
 * unit tests check that the store functions are not CALLED; this file checks
 * that the rows are not THERE, with the real state buffer, conversation store
 * and persistence. Only the hook bodies (they abort the run) and
 * the title generator (an LLM call) are replaced. A control turn without the
 * abort proves the same setup does write both. Self-skips without a database;
 * CI_REQUIRE_DB makes an absent one a failure there.
 */

import { jsonSchema, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { supervise, superviseStream } from "./agents/supervisor/index.js";
import * as mcp from "./agents/tools/mcp/mcp-tools.js";
import * as providers from "./ai-gateway/providers/registry.js";
import { createProvider } from "./ai-gateway/providers/base.js";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HookEvent, HookEventPayload, HookExecutionSummary, HookRunContext } from "./hooks/hook-types.js";

const hookBehaviour = vi.hoisted(() => ({
  responseGenerated: undefined as undefined | ((ctx: HookRunContext) => void),
  responseSent: undefined as undefined | ((payload: HookEventPayload, ctx: HookRunContext) => void | Promise<void>),
  conversationStart: undefined as undefined | ((ctx: HookRunContext) => HookExecutionSummary[]),
  messageReceived: undefined as undefined | ((payload: HookEventPayload) => void),
}));

vi.mock("./hooks/hook-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hooks/hook-runner.js")>();
  return {
    ...actual,
    runHooks: async (
      event: HookEvent,
      payload: HookEventPayload,
      ctx: HookRunContext,
    ): Promise<HookExecutionSummary[]> => {
      if (event === "conversation_start") return hookBehaviour.conversationStart?.(ctx) ?? [];
      if (event === "message_received") hookBehaviour.messageReceived?.(payload);
      if (event === "response_generated") hookBehaviour.responseGenerated?.(ctx);
      if (event === "response_sent") await hookBehaviour.responseSent?.(payload, ctx);
      return [];
    },
  };
});
vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: async () => undefined }));

import { traceStore } from "./analytics/trace.store.js";
import { db, queryClient } from "./database/client.js";
import { resolveDatabaseAvailability } from "./database/test-db.js";
import { conversationStore } from "./conversations/index.js";
import { ConversationStateBuffer } from "./conversations/state.buffer.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { runPipelinePost, runPipelinePre, type PipelineContext } from "./pipeline.js";
import { MessageCoordinator } from "./channels/message-coordinator.js";
import type { IncomingMessage, TurnResult } from "./channels/types.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-abort-gate";
const AGENT = asInstanceSlug(`${MARKER}-agent`);

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM pipeline_traces WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversation_state WHERE scope_key LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug = ${AGENT}`;
}

/** Run one post-response phase; `abortDuringHooks` aborts it from inside a hook. */
async function finishTurn(
  conversationId: string,
  abortDuringHooks: boolean,
  assistantMessageId?: string,
): Promise<void> {
  await conversationStore.ensureConversation(conversationId, AGENT, { channel: "web" });
  const stateBuffer = await ConversationStateBuffer.load(conversationId, AGENT);
  const controller = new AbortController();

  hookBehaviour.responseGenerated = (ctx) => {
    ctx.state?.set("ticket", "T-1");
    if (abortDuringHooks) controller.abort();
  };

  const ctx: PipelineContext = {
    pipelineStart: Date.now(),
    messageId: randomUUID(),
    instanceId: AGENT,
    conversationId,
    conversationSummary: undefined,
    contextPrompt: undefined,
    channelIdentity: { channel: "web", channelId: conversationId },
    stateBuffer,
    history: undefined,
    isFirstTurn: true,
    instanceConfig: { memoryEnabled: false, attachmentStorageEnabled: false, langsmith: { enabled: false } } as PipelineContext["instanceConfig"],
    langsmith: undefined,
    userAttachments: undefined,
    isAutoTaskTurn: false,
    inboundMetadata: undefined,
  };

  await runPipelinePost({
    ctx,
    contextPrepMs: 0,
    messageText: "open a ticket",
    channel: "web",
    resultText: "Ticket T-1 opened.",
    assistantMessageId,
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
    abortSignal: controller.signal,
  });
}

/**
 * A turn as the channel handler runs it, with a canned reply standing in for
 * the model: the real context preparation, then the real post phase.
 */
const seenHistories: Array<{ text: string; history: unknown[] }> = [];

async function cannedTurn(msg: IncomingMessage, signal: AbortSignal): Promise<TurnResult> {
  const pre = await runPipelinePre(msg, undefined, signal);
  seenHistories.push({ text: pre.messageText, history: pre.ctx.history ?? [] });
  const { finalText } = await runPipelinePost({
    ctx: pre.ctx,
    contextPrepMs: pre.contextPrepMs,
    messageText: pre.messageText,
    channel: msg.channelType,
    resultText: `R(${pre.messageText})`,
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
    abortSignal: signal,
  });
  return { text: finalText, outcome: { kind: "answered" } };
}

async function messages(conversationId: string): Promise<string[]> {
  const rows = await queryClient<{ role: string; content: string }[]>`
    SELECT role, content FROM conversation_messages WHERE conversation_id = ${conversationId} ORDER BY created_at, seq`;
  return rows.map((r) => `${r.role}:${r.content}`);
}

async function messageRoles(conversationId: string): Promise<string[]> {
  const rows = await queryClient<{ role: string }[]>`
    SELECT role FROM conversation_messages WHERE conversation_id = ${conversationId} ORDER BY created_at, seq`;
  return rows.map((r) => r.role);
}

async function storedState(conversationId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await queryClient<{ data: Record<string, unknown> }[]>`
    SELECT data FROM conversation_state WHERE scope_key = ${conversationId}`;
  return rows[0]?.data;
}

describe.skipIf(!DB_AVAILABLE)("post-response abort gate (integration)", () => {
  beforeAll(async () => {
    await teardown();
    traceStore.initialize(db);
    await queryClient`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${AGENT}, 'abort gate', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1))`;
  });

  afterAll(async () => {
    await traceStore.shutdown();
    await teardown();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    hookBehaviour.responseGenerated = undefined;
    hookBehaviour.responseSent = undefined;
    hookBehaviour.conversationStart = undefined;
    hookBehaviour.messageReceived = undefined;
    seenHistories.length = 0;
  });

  it("writes the turn's messages and the hook's state when nothing aborts it", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;

    await finishTurn(conversationId, false);

    expect(await messageRoles(conversationId)).toEqual(["user", "assistant"]);
    expect(await storedState(conversationId)).toMatchObject({ ticket: "T-1" });
  });

  it.each(["generate", "stream setup", "stream read"])(
    "saves one booking and no draft when the SDK continuation fails during %s",
    async (failure) => {
      const execute = vi.fn(async () => ({ id: 42 }));
      vi.spyOn(mcp, "buildMcpTools").mockResolvedValueOnce({
        tools: { book: tool({ inputSchema: jsonSchema({ type: "object", properties: {} }), execute }) },
        close: async () => {},
      });
      const call = { type: "tool-call", toolCallId: "t1", toolName: "book", input: "{}" } as const;
      const finish = {
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
      } as const;
      const error = new Error("continuation failed");
      const model = new MockLanguageModelV4({
        doGenerate: async () => {
          if (execute.mock.calls.length) throw error;
          return { content: [call], ...finish, warnings: [] };
        },
        doStream: async () => {
          if (execute.mock.calls.length && failure === "stream setup") throw error;
          return {
            stream: new ReadableStream({
              start(controller) {
                if (execute.mock.calls.length) return controller.error(error);
                controller.enqueue(call);
                controller.enqueue({ type: "finish", ...finish });
                controller.close();
              },
            }),
          };
        },
      });
      vi.spyOn(providers, "getProviderAdapter").mockReturnValueOnce(createProvider("openai", () => model));
      const { ctx, messageText, contextPrepMs } = await runPipelinePre({
        instanceId: AGENT, channelType: "web", channelId: randomUUID(), text: "book", metadata: {},
      });
      const input = { instanceId: AGENT, conversationId: ctx.conversationId, message: messageText, provider: "openai" };
      const isStreaming = failure !== "generate";
      const result = isStreaming ? await (await superviseStream(input)).completed : await supervise(input);
      expect(execute).toHaveBeenCalledOnce();
      expect(result.outcome).toEqual({ kind: "failed", reason: "provider_error" });
      await runPipelinePost({ ...result, ctx, contextPrepMs, messageText, channel: "web", resultText: result.text, isStreaming });
      expect(await conversationStore.getHistoryWindow(ctx.conversationId, { after: null, limit: 10, withSteps: true }))
        .toMatchObject([
          { role: "user", content: "book" },
          { role: "assistant", content: "[No answer (provider_error). Called book]", steps: [{
            text: "", toolCalls: [{ toolCallId: "t1", toolName: "book", args: {} }],
            toolResults: [{ toolCallId: "t1", result: { id: 42 } }],
          }] },
        ]);
    },
  );

  it.each([
    [{ kind: "refused", reason: "content_filter" }, "content-filter", false],
    [{ kind: "failed", reason: "provider_error" }, "error", true],
  ] as const)("keeps the tool and trace without committing a %s answer", async (outcome, finishReason, isStreaming) => {
    const commitGate = vi.fn(() => true);
    const { ctx, contextPrepMs, messageText } = await runPipelinePre({
      instanceId: AGENT, channelType: "web", channelId: randomUUID(), text: "book", metadata: {}, commitGate,
    });
    ctx.instanceConfig = { ...ctx.instanceConfig, toolResultsInHistoryEnabled: true, toolHistoryReplay: "exact" };
    ctx.stateBuffer!.api().set("draft", true);
    const postHook = vi.fn();
    hookBehaviour.responseGenerated = postHook;
    hookBehaviour.responseSent = postHook;
    const toolStep = {
      index: 0, stepType: "initial" as const, text: "", finishReason: "tool-calls", durationMs: 1,
      toolCalls: [{ toolCallId: "t1", toolName: "book", args: {} }],
      toolResults: [{ toolCallId: "t1", result: { id: 42 } }],
    };
    const toolCallTraces = [{ name: "book", success: true, duration_ms: 1 }];
    const result = await runPipelinePost({
      ctx, contextPrepMs, messageText, channel: "web", outcome, resultText: "partial", isStreaming,
      steps: [toolStep, { index: 1, stepType: "tool-result", text: "partial", toolCalls: [], finishReason, durationMs: 1 }],
      exactTurn: { user: { role: "user", content: "book" }, response: [{ role: "assistant", content: "partial" }], prefixKey: "key" },
      usage: { promptTokens: 10, completionTokens: 5 }, durationMs: 2, toolBuildingMs: 0, toolCallTraces,
    });

    expect(result.finalText).toBe("partial");
    expect(commitGate).toHaveBeenCalledOnce();
    expect(postHook).not.toHaveBeenCalled();
    const rows = await conversationStore.getHistoryWindow(ctx.conversationId, {
      after: null, limit: 10, withSteps: true, withExactReplay: true,
    });
    expect(rows).toMatchObject([
      { role: "user", content: "book" },
      { role: "assistant", content: `[No answer (${outcome.reason}). Called book]`, steps: [toolStep], exactReplay: null },
    ]);
    expect(await storedState(ctx.conversationId)).toBeUndefined();
    await traceStore.flush();
    expect(await queryClient`SELECT message_id, tool_calls, delivered_text FROM pipeline_traces WHERE conversation_id = ${ctx.conversationId}`)
      .toEqual([{ message_id: ctx.messageId, tool_calls: toolCallTraces, delivered_text: "partial" }]);
  });

  it("keeps what the conversation_start hooks wrote when the first turn is saved as a non-answer, and drops the tools' writes", async () => {
    hookBehaviour.conversationStart = (ctx) => {
      ctx.state?.set("contact", "C-42");
      return [];
    };
    const { ctx, contextPrepMs, messageText } = await runPipelinePre({
      instanceId: AGENT, channelType: "web", channelId: randomUUID(), text: "hello", metadata: {},
    });
    expect(ctx.isFirstTurn).toBe(true);
    ctx.stateBuffer!.api().set("draft", true);

    await runPipelinePost({
      ctx, contextPrepMs, messageText, channel: "web", outcome: { kind: "refused", reason: "content_filter" },
      resultText: "", isStreaming: false, usage: { promptTokens: 0, completionTokens: 0 }, durationMs: 0, toolBuildingMs: 0,
    });

    expect(await messageRoles(ctx.conversationId)).toEqual(["user", "assistant"]);
    const state = await storedState(ctx.conversationId);
    expect(state).toMatchObject({ contact: "C-42" });
    expect(state).not.toHaveProperty("draft");
  });

  it("has written the turn by the time the post phase returns, before the reply can be sent", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;

    await finishTurn(conversationId, false);

    expect(await messageRoles(conversationId)).toEqual(["user", "assistant"]);
  });

  it("fails the turn and leaves no user row without its reply when the reply cannot be written", async () => {
    // A reply id that already exists makes the assistant insert fail.
    const taken = `${MARKER}-${randomUUID()}`;
    await conversationStore.ensureConversation(taken, AGENT, { channel: "web" });
    const takenId = randomUUID();
    await conversationStore.appendMessages(taken, [{ id: takenId, role: "user", content: "x" }]);
    const conversationId = `${MARKER}-${randomUUID()}`;

    await expect(finishTurn(conversationId, false, takenId)).rejects.toThrow();

    expect(await messageRoles(conversationId)).toEqual([]);
  });

  it("leaves no message and no state behind when the run is aborted while its hooks run", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;

    await finishTurn(conversationId, true);

    expect(await messageRoles(conversationId)).toEqual([]);
    expect(await storedState(conversationId)).toBeUndefined();
  });

  it("delivers and keeps a saved reply when the next fragment arrives while the turn is being saved", async () => {
    const channelId = randomUUID();
    const conversationId = `${AGENT}:whatsapp:${channelId}`;
    const sent: string[] = [];
    const coordinator = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 30, typingDelayMs: 10_000, maxRestarts: 3 }),
      handler: cannedTurn,
      sendOutbound: async (_agent, _channel, _id, text) => {
        sent.push(text);
      },
    });
    const fragment = (text: string): IncomingMessage => ({
      channelType: "whatsapp",
      channelId,
      instanceId: AGENT,
      text,
      metadata: {},
    });
    // The contact's second fragment lands after the first turn was saved,
    // while its response_sent hooks run.
    let injected = false;
    hookBehaviour.responseSent = () => {
      if (injected) return;
      injected = true;
      void coordinator.onMessage(fragment("b"));
    };

    await coordinator.onMessage(fragment("a"));

    await vi.waitFor(async () => expect((await messages(conversationId)).length).toBeGreaterThanOrEqual(4), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
    // Each saved reply was the one delivered, and "a" was saved once.
    expect(await messages(conversationId)).toEqual(["user:a", "assistant:R(a)", "user:b", "assistant:R(b)"]);
    await vi.waitFor(() => expect(sent).toEqual(["R(a)", "R(b)"]));
    coordinator.shutdown();
  });

  it("returns before slow response_sent hooks finish, and the next turn still reads the state they wrote", async () => {
    const channelId = randomUUID();
    const msg = (text: string): IncomingMessage => ({ channelType: "web", channelId, instanceId: AGENT, text, metadata: {} });
    let finishHook!: () => void;
    const hookDone = new Promise<void>((resolve) => (finishHook = resolve));
    hookBehaviour.responseSent = async (_payload, ctx) => {
      await hookDone;
      ctx.state?.set("delivered", true);
    };

    const first = new AbortController();
    const turn = cannedTurn(msg("a"), first.signal);
    // The post phase does not wait for the delivery hooks: the reply can leave.
    await expect(Promise.race([turn.then(() => "returned"), new Promise((r) => setTimeout(() => r("waiting"), 1_000))]))
      .resolves.toBe("returned");

    hookBehaviour.responseSent = undefined;
    const next = runPipelinePre(msg("b"), undefined, new AbortController().signal);
    finishHook();
    const { ctx } = await next;
    expect(ctx.stateBuffer?.snapshot()).toMatchObject({ delivered: true });
  });

  it("runs conversation_start once per burst, and the restarted run keeps what it produced", async () => {
    const channelId = randomUUID();
    const conversationId = `${AGENT}:whatsapp:${channelId}`;
    const coordinator = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 30, typingDelayMs: 10_000, maxRestarts: 3 }),
      handler: cannedTurn,
      sendOutbound: async () => undefined,
    });
    const fragment = (text: string): IncomingMessage => ({ channelType: "whatsapp", channelId, instanceId: AGENT, text, metadata: {} });
    let lookups = 0;
    hookBehaviour.conversationStart = (ctx) => {
      lookups++;
      ctx.state?.set("contact", "C-42");
      return [
        { hookId: "h", event: "conversation_start", actionType: "function", toolName: "lookup", success: true, durationMs: 1, injectContext: "Known contact C-42" },
      ];
    };
    // The second fragment arrives while the first run is still before the model: it restarts the turn.
    let injected = false;
    hookBehaviour.messageReceived = () => {
      if (injected) return;
      injected = true;
      void coordinator.onMessage(fragment("b"));
    };

    await coordinator.onMessage(fragment("a"));
    await vi.waitFor(async () => expect(await messages(conversationId)).toEqual(["user:a\nb", "assistant:R(a\nb)"]), {
      timeout: 5_000,
    });

    expect(lookups).toBe(1);
    const restarted = seenHistories.find((h) => h.text === "a\nb");
    expect(restarted?.history).toContainEqual({ role: "system", content: "Known contact C-42" });
    expect(await storedState(conversationId)).toMatchObject({ contact: "C-42" });
    coordinator.shutdown();
  });
});
