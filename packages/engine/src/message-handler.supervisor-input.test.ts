// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the two turn handlers hand to the supervisor. A field that reaches one
 * mode and not the other changes the model request of that mode only, so both
 * are pinned in full, `undefined` keys included.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { runPipelinePre, supervise, superviseStream } = vi.hoisted(() => ({
  runPipelinePre: vi.fn(),
  supervise: vi.fn(),
  superviseStream: vi.fn(),
}));

vi.mock("./agents/supervisor/index.js", () => ({ supervise, superviseStream }));
vi.mock("./pipeline.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pipeline.js")>()),
  runPipelinePre,
  runPipelinePost: async ({ resultText }: { resultText: string }) => ({ finalText: resultText, outcome: { kind: "answered" }, hookExecutions: [] }),
  runResponseGeneratedHooks: async () => ({ summaries: [] }),
  hasResponseMutatingHook: async () => false,
}));
vi.mock("./optout/index.js", () => ({ runOptoutGate: async () => ({ proceed: true }) }));
vi.mock("./webhooks/active-triggers.js", () => ({ getActiveTrigger: async () => null }));
vi.mock("./room/room.store.js", () => ({ getCachedRoomBySlug: async () => null }));

import type { IncomingMessage } from "./channels/types.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { handleMessage } from "./message-handler.js";
import { handleMessageStream } from "./message-handler.stream.js";

const reply = { text: "ok", outcome: { kind: "answered" }, steps: [], usage: { promptTokens: 1, completionTokens: 1 }, durationMs: 1, toolBuildingMs: 0 };
async function* noText() { yield* []; }

beforeEach(() => {
  vi.clearAllMocks();
  supervise.mockResolvedValue(reply);
  superviseStream.mockResolvedValue({ textStream: noText(), fullStream: noText(), completed: Promise.resolve(reply) });
});

/** Run the turn in both modes and return the arguments each supervisor entry point received. */
async function argumentsOf(msg: IncomingMessage, pre: unknown, signal?: AbortSignal) {
  runPipelinePre.mockResolvedValue(pre);
  await handleMessage(msg, signal);
  await (await handleMessageStream(msg, signal)).completed;
  expect(supervise).toHaveBeenCalledOnce();
  expect(superviseStream).toHaveBeenCalledOnce();
  return { buffered: supervise.mock.calls[0][0], streamed: superviseStream.mock.calls[0][0] };
}

describe("the supervisor's arguments", () => {
  it("carry every field of a full turn, in both modes", async () => {
    const history = [{ role: "user", content: "earlier" }];
    const attachments = [{ type: "image", mimeType: "image/png", data: Buffer.from("x") }] as IncomingMessage["attachments"];
    const agentCall = { depth: 1, callerConversationId: "caller-conversation", callerInstanceSlug: "caller" };
    const toolGate = () => true;
    const turnAuthority = { admit: async () => true, fence: async () => true } as unknown as IncomingMessage["turnAuthority"];
    const toolObserver = { onToolCall: () => undefined, onToolResult: () => undefined };
    const stateBuffer = { snapshot: () => ({ ticket: "T-1" }) };
    const mcpServers = Promise.resolve([]);
    const { signal } = new AbortController();

    const { buffered, streamed } = await argumentsOf(
      {
        instanceId: asInstanceSlug("message-slug"), channelType: "web", channelId: "message-channel", text: "raw text",
        metadata: { agentCall }, attachments, toolGate, turnAuthority, toolObserver,
      },
      {
        messageText: "prepared text",
        contextPrepMs: 3,
        hookExecutions: [],
        mcpServers,
        ctx: {
          pipelineStart: 0,
          messageId: "message-id",
          instanceId: "agent-slug",
          conversationId: "conversation-id",
          conversationSummary: "summary",
          contextPrompt: "context prompt",
          channelIdentity: { channel: "whatsapp", channelId: "contact", userName: "Ada" },
          stateBuffer,
          history,
          langsmith: { enabled: true, project: "traces" },
          instanceConfig: {
            agentId: "agent-uuid",
            provider: "anthropic",
            model: "model-id",
            apiKeys: { anthropic: "key" },
            secrets: { crm_token: "secret" },
            memoryEnabled: true,
            knowledgeEnabled: false,
            thinkingEnabled: true,
            thinkingLevel: "high",
            temperature: 0,
            fastMode: true,
            stateInPromptEnabled: true,
            datetimeInjectionEnabled: false,
            datetime: { timezone: "Europe/Rome", locale: "it-IT" },
            cacheConfig: { enabled: true, ttl: "1h", userTurn: true },
            intermediateText: "discard",
            debugEnabled: true,
            optout: { enabled: true, injectPromptHint: true, stopKeywords: ["STOP"], resumeKeywords: ["START"], confirmation: "bye" },
          },
        },
      },
      signal,
    );

    const expected = {
      message: "prepared text",
      conversationHistory: history,
      instanceId: "agent-slug",
      conversationId: "conversation-id",
      conversationSummary: "summary",
      contextPrompt: "context prompt",
      channelIdentity: { channel: "whatsapp", channelId: "contact", userName: "Ada" },
      agentId: "agent-uuid",
      provider: "anthropic",
      model: "model-id",
      apiKeys: { anthropic: "key" },
      secrets: { crm_token: "secret" },
      langsmith: { enabled: true, project: "traces" },
      memoryEnabled: true,
      knowledgeEnabled: false,
      thinkingEnabled: true,
      thinkingLevel: "high",
      temperature: 0,
      fastMode: true,
      attachments,
      abortSignal: signal,
      toolGate,
      turnAuthority,
      agentCallDepth: 1,
      agentCallMetadata: agentCall,
      stateBuffer,
      stateInPromptEnabled: true,
      datetimeInjectionEnabled: false,
      datetime: { timezone: "Europe/Rome", locale: "it-IT" },
      cacheConfig: { enabled: true, ttl: "1h", userTurn: true },
      intermediateText: "discard",
      debugEnabled: true,
      messageId: "message-id",
      allowOAuth: true,
      mcpServers,
      optoutHint: { stopKeywords: ["STOP"], resumeKeywords: ["START"] },
    };
    // The observer serves a buffered turn shown on a streaming route; a turn
    // that streams reports its tools in its own stream.
    expect(buffered).toStrictEqual({ ...expected, toolObserver, turnJournal: expect.anything() });
    expect(streamed).toStrictEqual(expected);
    for (const args of [buffered, streamed]) {
      expect(args.stateBuffer).toBe(stateBuffer);
      expect(args.abortSignal).toBe(signal);
      expect(args.mcpServers).toBe(mcpServers);
    }
  });

  it("leave out what a minimal turn does not set, in both modes", async () => {
    const mcpServers = Promise.resolve([]);
    const { buffered, streamed } = await argumentsOf(
      { instanceId: asInstanceSlug("agent-slug"), channelType: "web", channelId: "c", text: "hello", metadata: {} },
      {
        messageText: "hello",
        contextPrepMs: 0,
        hookExecutions: [],
        mcpServers,
        ctx: {
          pipelineStart: 0,
          messageId: "message-id",
          instanceId: "agent-slug",
          conversationId: "conversation-id",
          // `temperature: null` is an agent that keeps the provider's default.
          instanceConfig: { temperature: null, optout: { enabled: true, injectPromptHint: false, stopKeywords: ["STOP"], resumeKeywords: [] } },
        },
      },
    );

    const expected = {
      message: "hello",
      conversationHistory: undefined,
      instanceId: "agent-slug",
      conversationId: "conversation-id",
      conversationSummary: undefined,
      contextPrompt: undefined,
      channelIdentity: undefined,
      agentId: undefined,
      provider: undefined,
      model: undefined,
      apiKeys: undefined,
      secrets: undefined,
      langsmith: undefined,
      memoryEnabled: undefined,
      knowledgeEnabled: undefined,
      thinkingEnabled: undefined,
      thinkingLevel: undefined,
      temperature: undefined,
      fastMode: undefined,
      attachments: undefined,
      abortSignal: undefined,
      toolGate: undefined,
      turnAuthority: undefined,
      agentCallDepth: undefined,
      agentCallMetadata: undefined,
      stateBuffer: undefined,
      stateInPromptEnabled: undefined,
      datetimeInjectionEnabled: undefined,
      datetime: undefined,
      cacheConfig: undefined,
      intermediateText: undefined,
      debugEnabled: undefined,
      messageId: "message-id",
      allowOAuth: true,
      mcpServers,
      optoutHint: undefined,
    };
    expect(buffered).toStrictEqual({ ...expected, toolObserver: undefined, turnJournal: expect.anything() });
    expect(streamed).toStrictEqual(expected);
  });
});
