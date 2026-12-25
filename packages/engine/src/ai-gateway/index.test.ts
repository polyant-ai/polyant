// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockProviderChat = vi.fn();
const mockProviderChatStream = vi.fn();

// The transport is mocked; the reasoning builders stay REAL, so the tests below
// exercise the payload the gateway actually sends rather than a stub of it.
vi.mock("./providers/openai.js", async (importActual) => {
  const actual = await importActual<typeof import("./providers/openai.js")>();
  return {
    ...actual,
    OpenAIProvider: {
      name: "openai",
      chat: (...args: unknown[]) => mockProviderChat(...args),
      chatStream: (...args: unknown[]) => mockProviderChatStream(...args),
    },
  };
});

vi.mock("./providers/anthropic.js", async (importActual) => {
  const actual = await importActual<typeof import("./providers/anthropic.js")>();
  return {
    ...actual,
    AnthropicProvider: {
      name: "anthropic",
      chat: vi.fn(),
      chatStream: vi.fn(),
    },
  };
});

const mockNebiusChat = vi.fn();
vi.mock("./providers/nebius.js", () => ({
  NebiusProvider: {
    name: "nebius",
    chat: (...args: unknown[]) => mockNebiusChat(...args),
    chatStream: vi.fn(),
  },
}));

// Mock only the provider transport; keep the real buildBedrockReasoningOptions so
// the resolveCallConfig integration test exercises the actual budget/effort mapping.
const mockBedrockChat = vi.fn();
vi.mock("./providers/bedrock.js", async (importActual) => {
  const actual = await importActual<typeof import("./providers/bedrock.js")>();
  return {
    ...actual,
    BedrockProvider: {
      name: "bedrock",
      chat: (...args: unknown[]) => mockBedrockChat(...args),
      chatStream: vi.fn(),
    },
  };
});

// The usage a provider pins to a failed call's error. The real map lives in
// `providers/base.ts`, fed by the SDK's step callbacks; the gateway only reads it.
const pinnedUsage = vi.hoisted(() => new WeakMap<object, unknown>());
vi.mock("./providers/base.js", async (importActual) => ({
  ...(await importActual<typeof import("./providers/base.js")>()),
  usageCompletedBeforeFailure: (err: unknown) =>
    (err !== null && typeof err === "object" ? pinnedUsage.get(err) : null) ?? null,
}));

const mockRecordExchanges = vi.hoisted(() => vi.fn());
vi.mock("../request-path/exchange.store.js", () => ({ recordExchanges: mockRecordExchanges }));

vi.mock("./logger.js", async (importActual) => {
  // `classifyProviderError` stays REAL: the point of the failure tests below is
  // that the class written to ai_logs is derived from the actual error shape.
  // Stubbing it would assert only that the gateway passes something along.
  const actual = await importActual<typeof import("./logger.js")>();
  return {
    classifyProviderError: actual.classifyProviderError,
    aiLogger: {
      log: vi.fn(),
      createEntry: vi.fn().mockReturnValue({ provider: "openai", model: "gpt-6-sol" }),
      initialize: vi.fn(),
      shutdown: vi.fn(),
    },
  };
});

vi.mock("./langsmith.js", () => ({
  buildLangSmithProviderOptions: vi.fn().mockReturnValue({ traced: true }),
  tracedGenerateText: vi.fn(),
  tracedStreamText: vi.fn(),
}));

vi.mock("../utils/pipeline-logger.js", () => ({
  pipelineLog: {
    llmCall: vi.fn(),
    llmResponse: vi.fn(),
    toolCall: vi.fn(),
  },
}));

const mockEmitFromChatResponse = vi.fn();
const mockTapAndForwardFullStream = vi.fn(async function* (
  fullStream: AsyncIterable<unknown>,
  _ctx: unknown,
) {
  for await (const c of fullStream) yield c;
});
vi.mock("../activity-stream/bus-emitter.js", () => ({
  emitFromChatResponse: (...args: unknown[]) => mockEmitFromChatResponse(...args),
  tapAndForwardFullStream: (s: AsyncIterable<unknown>, ctx: unknown) =>
    mockTapAndForwardFullStream(s, ctx),
}));

vi.mock("../instances/store.js", () => ({
  findInstanceBySlug: vi.fn().mockResolvedValue(null),
}));

import { chat, chatStream, initAIGateway } from "./index.js";
import { aiLogger } from "./logger.js";
import { buildLangSmithProviderOptions } from "./langsmith.js";
import { findInstanceBySlug } from "../instances/store.js";
import type { ChatRequest, ServicePurpose } from "./types.js";
import { asInstanceSlug, asInstanceUuid } from "../instances/identifiers.js";
import { runAs, runInTurn } from "../request-path/turn-scope.js";

const mockFindInstanceBySlug = vi.mocked(findInstanceBySlug);

/** Flush the microtask queue so fire-and-forget bus emission settles. */
async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

function makeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    tier: "standard",
    messages: [{ role: "user", content: "Hello" }],
    ...overrides,
  };
}

function makeChatResponse(overrides = {}) {
  return {
    text: "Response text",
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedInputTokens: 0, cacheCreationInputTokens: 0 },
    durationMs: 500,
    model: "gpt-6-sol",
    provider: "openai",
    steps: [],
    toolCalls: [],
    ...overrides,
  };
}

describe("AI Gateway", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("chat", () => {
    it("resolves model from tier and delegates to provider", async () => {
      const mockResponse = makeChatResponse();
      mockProviderChat.mockResolvedValue(mockResponse);

      const result = await chat(makeRequest({ tier: "standard" }));

      expect(mockProviderChat).toHaveBeenCalledWith(
        expect.objectContaining({ tier: "standard" }),
        "gpt-6.1-terra",
      );
      expect(result.text).toBe("Response text");
    });

    it("resolves fast tier to gpt-6-luna", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse({ model: "gpt-6-luna" }));

      await chat(makeRequest({ tier: "fast" }));

      expect(mockProviderChat).toHaveBeenCalledWith(
        expect.anything(),
        "gpt-6-luna",
      );
    });

    it("logs cost via aiLogger", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest());

      expect(aiLogger.createEntry).toHaveBeenCalled();
      expect(aiLogger.log).toHaveBeenCalled();
    });

    it("prices a model billed by prompt length step by step, not on the turn's sum", async () => {
      const step = { index: 0, stepType: "initial", text: "", toolCalls: [], finishReason: "tool-calls", durationMs: 1, promptTokens: 40_000, completionTokens: 500 };
      const anthropicChat = vi.fn().mockResolvedValue(
        makeChatResponse({
          model: "claude-haiku-5-5",
          provider: "anthropic",
          usage: { promptTokens: 120_000, completionTokens: 1_500, totalTokens: 121_500, cachedInputTokens: 0, cacheCreationInputTokens: 0 },
          steps: [step, { ...step, index: 1 }, { ...step, index: 2 }],
        }),
      );
      const { AnthropicProvider } = await import("./providers/anthropic.js");
      (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

      const result = await chat(makeRequest({ provider: "anthropic", model: "claude-haiku-5-5" }));

      // Three 40K calls under the 100K threshold, not one 120K prompt over it.
      expect(result.cost?.total).toBeCloseTo((3 * (40_000 * 0.1 + 500 * 0.5)) / 1_000_000, 12);
    });

    it("passes conversationId, agentId, and callType to logger", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest(), { conversationId: "conv-1", instanceId: asInstanceSlug("user-1"), agentId: asInstanceUuid("uuid-1") });

      expect(aiLogger.createEntry).toHaveBeenCalledWith(
        "openai", "gpt-6.1-terra", "standard", false,
        100, 50, 150,
        expect.any(Number),
        500,
        expect.any(Number),
        expect.any(Number),
        "conv-1", "uuid-1",
        undefined, // callType defaults to undefined when not specified
        0, 0, // cachedInputTokens, cacheCreationInputTokens
        "ok", undefined,
      );
    });

    it("passes callType 'service' to logger when specified", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest(), { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1"), agentId: asInstanceUuid("uuid-1"), callType: "service", purpose: "title" });

      expect(aiLogger.createEntry).toHaveBeenCalledWith(
        "openai", "gpt-6.1-terra", "standard", false,
        100, 50, 150,
        expect.any(Number),
        500,
        expect.any(Number),
        expect.any(Number),
        "conv-1", "uuid-1",
        "service",
        0, 0, // cachedInputTokens, cacheCreationInputTokens
        "ok", undefined,
      );
    });

    it("files the call under its turn's message, with its start, its row id up front, and the run that made it", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await runAs(
        { kind: "tool", name: "lookupOrder", toolCallId: "tc-1" },
        () => chat(makeRequest(), { conversationId: "conv-1", callType: "service", purpose: "tool" }),
        { messageId: "msg-1", debug: false },
      );

      const row = vi.mocked(aiLogger.log).mock.calls.at(-1)?.[0];
      expect(row).toMatchObject({ messageId: "msg-1", originName: "lookupOrder", parentRef: "tc-1", purpose: "tool" });
      expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row?.startedAt).toBeInstanceOf(Date);
    });

    it("asks the provider for the raw exchanges only while the turn debugs, and keeps them under the call's row", async () => {
      const exchanges = [{ stepIndex: 0, attempt: 1, status: 200, request: { a: 1 }, response: { b: 2 } }];
      mockProviderChat.mockResolvedValue(makeChatResponse({ exchanges }));

      await chat(makeRequest(), { conversationId: "conv-1" });
      expect(mockProviderChat.mock.calls.at(-1)?.[0]).toMatchObject({ captureExchanges: false });

      await runInTurn({ messageId: "msg-2", debug: true }, () => chat(makeRequest(), { conversationId: "conv-1", agentId: asInstanceUuid("uuid-1") }));
      expect(mockProviderChat.mock.calls.at(-1)?.[0]).toMatchObject({ captureExchanges: true });
      const rowId = vi.mocked(aiLogger.log).mock.calls.at(-1)?.[0].id;
      expect(mockRecordExchanges).toHaveBeenLastCalledWith(rowId, expect.objectContaining({ messageId: "msg-2", conversationId: "conv-1", agentId: "uuid-1" }), exchanges);
    });

    it("lets only the agent's own loop share its system prompt and tools across exchanges", async () => {
      const exchanges = [{ stepIndex: 0, attempt: 1, status: 200, request: {}, response: {} }];
      mockProviderChat.mockResolvedValue(makeChatResponse({ exchanges }));
      const agentId = asInstanceUuid("uuid-1");

      await runInTurn({ messageId: "msg-3", debug: true }, () =>
        chat(makeRequest({ system: "agent prompt" }), { conversationId: "conv-1", agentId }),
      );
      expect(mockRecordExchanges.mock.calls.at(-1)?.[1]).toMatchObject({ dedupe: true, system: "agent prompt" });

      // A service call's prompt may hold conversation data: it stays in the row.
      await runInTurn({ messageId: "msg-3", debug: true }, () =>
        chat(makeRequest({ system: "summarize: user said …" }), { conversationId: "conv-1", agentId, callType: "service", purpose: "title" }),
      );
      expect(mockRecordExchanges.mock.calls.at(-1)?.[1]).toMatchObject({ dedupe: false });
      expect(mockRecordExchanges.mock.calls.at(-1)?.[1].system).toBeUndefined();
    });

    it("keeps debug exchanges under the call ID even without an agent", async () => {
      const exchanges = [{ stepIndex: 0, attempt: 1, status: 200, request: {}, response: {} }];
      mockProviderChat.mockResolvedValue(makeChatResponse({ exchanges }));

      await chat(makeRequest({ captureDebug: true }));
      const rowId = vi.mocked(aiLogger.log).mock.calls.at(-1)?.[0].id;
      expect(mockRecordExchanges).toHaveBeenLastCalledWith(rowId, expect.objectContaining({ agentId: undefined }), exchanges);
    });

    it("returns full response from provider", async () => {
      const response = makeChatResponse({
        steps: [
          {
            index: 0,
            stepType: "initial",
            text: "",
            toolCalls: [{ toolCallId: "tc-1", toolName: "search", args: {} }],
            finishReason: "tool-calls",
            durationMs: 100,
          },
        ],
      });
      mockProviderChat.mockResolvedValue(response);

      const result = await chat(makeRequest());
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].toolCalls[0].toolName).toBe("search");
      expect(result.usage.totalTokens).toBe(150);
    });

    it("emits the instance icon to the activity bus as a URL, never the raw base64 data URI", async () => {
      // Regression: buildBusContext used to pass `instance.icon` (a
      // `data:image/...;base64,...` URI) straight through, so the activity
      // feed rendered the base64 string as text. It MUST be a /api URL — the
      // same conversion the per-category emitters and the REST DTO apply.
      mockFindInstanceBySlug.mockResolvedValueOnce({
        id: "uuid-1",
        slug: "acme",
        name: "Acme",
        hasIcon: true,
        updatedAt: new Date(1700000000000),
      } as unknown as Awaited<ReturnType<typeof findInstanceBySlug>>);
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest(), { conversationId: "conv-1", instanceId: asInstanceSlug("acme") });
      await flushMicrotasks();

      expect(mockEmitFromChatResponse).toHaveBeenCalled();
      const ctx = mockEmitFromChatResponse.mock.calls[0][1] as { instance?: { icon?: string | null } };
      expect(ctx.instance?.icon).toBe("/api/instances/acme/icon?v=1700000000000");
      expect(ctx.instance?.icon).not.toContain("base64");
    });

    it("passes langsmith providerOptions to provider when langsmith config is present", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ langsmith: { apiKey: "ls-key", project: "test-project", region: "us", workspaceId: null } }),
        { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1") },
      );

      expect(buildLangSmithProviderOptions).toHaveBeenCalledWith(
        { apiKey: "ls-key", project: "test-project", region: "us", workspaceId: null },
        { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1"), providerName: "openai", modelId: "gpt-6.1-terra" },
      );
      expect(mockProviderChat).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: expect.objectContaining({
            langsmith: expect.any(Object),
          }),
        }),
        expect.any(String),
      );
    });

    it("does not build langsmith providerOptions when langsmith config is absent (still sets openai strictJsonSchema)", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest());

      expect(buildLangSmithProviderOptions).not.toHaveBeenCalled();
      // v6: openai always gets strictJsonSchema:false (replaces the removed
      // factory option structuredOutputs:false). No langsmith key is added.
      expect(mockProviderChat).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: { openai: { reasoningEffort: "none", strictJsonSchema: false } },
        }),
        expect.any(String),
      );
    });

    describe("fast mode", () => {
      it("asks OpenAI for the fast service tier on a model priced in it", async () => {
        mockProviderChat.mockResolvedValue(makeChatResponse());

        await chat(makeRequest({ provider: "openai", model: "gpt-6.1-terra", fast: true }));

        expect(mockProviderChat.mock.calls[0][0].providerOptions.openai).toMatchObject({ serviceTier: "fast" });
      });

      it("asks Anthropic for speed fast on Claude Opus 5.5", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model: "claude-opus-5-5", fast: true }));

        expect(anthropicChat.mock.calls[0][0].providerOptions.anthropic).toMatchObject({ speed: "fast" });
      });

      it.each(["claude-sonnet-5-5", "claude-sonnet-5-6", "claude-opus-5-6"])("sends nothing to %s, which has no fast mode and would reject it", async (model) => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model, fast: true }));

        expect(anthropicChat.mock.calls[0][0].providerOptions?.anthropic ?? {}).not.toHaveProperty("speed");
      });
    });

    describe("switching thinking OFF on a model that reasons by default", () => {
      // Sending nothing is "off" only for a model whose default is off. That was
      // every 1P model until gpt-6 (default effort `medium`) and Claude Opus 5 /
      // Sonnet 5 / Sonnet 5.5 (adaptive when the parameter is omitted): on those, an omitted payload
      // leaves the model reasoning through a turn the operator switched thinking
      // off for, and the bill and the latency both show it.
      it("sends reasoning_effort none to an OpenAI model whose default effort is medium", async () => {
        mockProviderChat.mockResolvedValue(makeChatResponse());

        await chat(makeRequest({ provider: "openai", model: "gpt-6-sol", thinking: false }));

        expect(mockProviderChat.mock.calls[0][0].providerOptions.openai).toMatchObject({
          reasoningEffort: "none",
        });
      });

      it("sends thinking disabled to Claude Opus 5, which runs adaptive when the parameter is omitted", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model: "claude-opus-5", thinking: false }));

        expect(anthropicChat.mock.calls[0][0].providerOptions.anthropic).toMatchObject({
          thinking: { type: "disabled" },
        });
      });

      it("sends thinking disabled to Claude Sonnet 5, which also runs adaptive by default", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model: "claude-sonnet-5", thinking: false }));

        expect(anthropicChat.mock.calls[0][0].providerOptions.anthropic).toMatchObject({
          thinking: { type: "disabled" },
        });
      });

      it("sends between_tools to Claude Sonnet 5.5, which answers disabled with a 400", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model: "claude-sonnet-5-5", thinking: false }));

        const sent = anthropicChat.mock.calls[0][0].providerOptions.anthropic;
        expect(sent.thinking).toEqual({ type: "between_tools" });
        // between_tools is refused at xhigh/max, so an off turn must carry no effort.
        expect(sent).not.toHaveProperty("effort");
      });

      it("switches thinking off on the anthropic fast tier, so service jobs do not reason on Haiku 5.5", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", tier: "fast" }));

        expect(anthropicChat.mock.calls[0][1]).toBe("claude-haiku-5-5");
        const sent = anthropicChat.mock.calls[0][0].providerOptions.anthropic;
        expect(sent.thinking).toEqual({ type: "disabled" });
        // `disabled` is refused above effort high, so an off turn must carry no effort.
        expect(sent).not.toHaveProperty("effort");
      });

      // A model with no off-switch reasons on every call. Sending nothing left
      // it at its own default effort, so "off" ran at medium on every service
      // call; off now means the lowest effort the model accepts.
      it("runs an OpenAI model with no off-switch at its lowest effort", async () => {
        mockProviderChat.mockResolvedValue(makeChatResponse());

        await chat(makeRequest({ provider: "openai", model: "gpt-6-astra", thinking: false }));

        expect(mockProviderChat.mock.calls[0][0].providerOptions.openai).toMatchObject({ reasoningEffort: "low" });
      });

      it("runs an always-reasoning Claude at its lowest adaptive effort", async () => {
        const anthropicChat = vi.fn().mockResolvedValue(makeChatResponse());
        const { AnthropicProvider } = await import("./providers/anthropic.js");
        (AnthropicProvider as unknown as { chat: unknown }).chat = anthropicChat;

        await chat(makeRequest({ provider: "anthropic", model: "claude-opus-5-5", thinking: false }));

        expect(anthropicChat.mock.calls[0][0].providerOptions.anthropic).toMatchObject({
          thinking: { type: "adaptive" },
          effort: "low",
        });
      });


      it("leaves a model whose default is already off alone", async () => {
        // gpt-5.4 goes to zero reasoning tokens with thinking off (live-verified),
        // so it declares no off-switch and must keep receiving nothing.
        mockProviderChat.mockResolvedValue(makeChatResponse());

        await chat(makeRequest({ provider: "openai", model: "gpt-5.4", thinking: false }));

        expect(mockProviderChat.mock.calls[0][0].providerOptions.openai).not.toHaveProperty(
          "reasoningEffort",
        );
      });
    });

    it("disables Nebius thinking via chat_template_kwargs when thinking is off", async () => {
      mockNebiusChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "nebius", model: "Qwen/Qwen3.5-397B-A17B", thinking: false }),
      );

      expect(mockNebiusChat).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: expect.objectContaining({
            nebius: { chat_template_kwargs: { enable_thinking: false } },
          }),
        }),
        "Qwen/Qwen3.5-397B-A17B",
      );
    });

    it("sends reasoningEffort (not the disable kwarg) for Nebius when thinking is on", async () => {
      mockNebiusChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "nebius", model: "Qwen/Qwen3.5-397B-A17B", thinking: true, thinkingLevel: "high" }),
      );

      const opts = mockNebiusChat.mock.calls[0][0].providerOptions.nebius;
      expect(opts).toEqual({ reasoningEffort: "high" });
      expect(opts).not.toHaveProperty("chat_template_kwargs");
    });

    it("runs gpt-oss at its lowest effort when thinking is off (it has no true off)", async () => {
      mockNebiusChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "nebius", model: "openai/gpt-oss-120b", thinking: false }),
      );

      // gpt-oss ignores enable_thinking (a Qwen-only chat-template kwarg), so
      // that kwarg is never sent; the effort is what it honours.
      expect(mockNebiusChat.mock.calls[0][0].providerOptions?.nebius).toEqual({ reasoningEffort: "low" });
    });

    it("sends Bedrock effort-based reasoningConfig for gpt-oss when thinking is on", async () => {
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "bedrock", model: "openai.gpt-oss-120b-1:0", thinking: true, thinkingLevel: "high" }),
      );

      expect(mockBedrockChat.mock.calls[0][0].providerOptions.bedrock).toEqual({
        reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
      });
    });

    it("sends Bedrock budget-based reasoningConfig for Claude when thinking is on", async () => {
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "bedrock", model: "eu.anthropic.claude-sonnet-4-6", thinking: true }),
      );

      const cfg = mockBedrockChat.mock.calls[0][0].providerOptions.bedrock.reasoningConfig;
      expect(cfg.type).toBe("enabled");
      expect(cfg.budgetTokens).toBeGreaterThan(0);
    });

    it("sends Bedrock adaptive reasoningConfig for the Claude-5 generation (rejects budget_tokens)", async () => {
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "bedrock", model: "us.anthropic.claude-sonnet-5", thinking: true, thinkingLevel: "high" }),
      );

      const cfg = mockBedrockChat.mock.calls[0][0].providerOptions.bedrock.reasoningConfig;
      expect(cfg).toEqual({ type: "adaptive", maxReasoningEffort: "high", display: "summarized" });
      expect(cfg).not.toHaveProperty("budgetTokens");
    });

    it("runs gpt-oss on Bedrock, which cannot stop reasoning, at its lowest effort when thinking is off", async () => {
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "bedrock", model: "openai.gpt-oss-120b-1:0", thinking: false }),
      );

      expect(mockBedrockChat.mock.calls[0][0].providerOptions.bedrock).toEqual({
        reasoningConfig: { type: "enabled", maxReasoningEffort: "low" },
      });
    });

    it.each([
      ["eu.anthropic.claude-sonnet-5", "disabled"],
      ["eu.anthropic.claude-opus-5", "disabled"],
      ["global.anthropic.claude-sonnet-5-5", "between_tools"],
    ])("switches %s off through additionalModelRequestFields (%s)", async (model, type) => {
      // These run adaptive when `thinking` is omitted, and the SDK drops
      // `reasoningConfig: {type:"disabled"}` for Claude without writing anything,
      // so the off-switch has to travel as the raw Anthropic field.
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest({ provider: "bedrock", model, thinking: false }));

      const bedrockOpts = mockBedrockChat.mock.calls[0][0].providerOptions.bedrock;
      expect(bedrockOpts).toEqual({ additionalModelRequestFields: { thinking: { type } } });
    });

    it("sends no off-switch to Opus 5.5 on Bedrock, which refuses one, and runs it at its lowest effort", async () => {
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(makeRequest({ provider: "bedrock", model: "eu.anthropic.claude-opus-5-5", thinking: false }));

      const sent = mockBedrockChat.mock.calls[0][0].providerOptions.bedrock;
      expect(sent).not.toHaveProperty("additionalModelRequestFields");
      expect(sent.reasoningConfig).toMatchObject({ type: "adaptive", maxReasoningEffort: "low" });
    });

    it("omits Bedrock reasoningConfig for a non-reasoning model even if thinking is on", async () => {
      // Guard: sending reasoningConfig to e.g. nova-lite v1 is a hard Bedrock
      // ValidationException, so the isThinkingCapable gate must suppress it.
      mockBedrockChat.mockResolvedValue(makeChatResponse());

      await chat(
        makeRequest({ provider: "bedrock", model: "eu.amazon.nova-lite-v1:0", thinking: true }),
      );

      const opts = mockBedrockChat.mock.calls[0][0].providerOptions;
      expect(opts?.bedrock).toBeUndefined();
    });
  });

  describe("chatStream", () => {
    it("returns textStream and response promise", async () => {
      const mockTextStream = (async function* () { yield "chunk"; })();
      const mockResponse = Promise.resolve(makeChatResponse());
      mockProviderChatStream.mockReturnValue({
        textStream: mockTextStream,
        response: mockResponse,
      });

      const stream = await chatStream(makeRequest());
      expect(stream.textStream).toBeDefined();
      expect(stream.response).toBeDefined();
    });

    it("logs cost when response promise resolves", async () => {
      const mockTextStream = (async function* () { yield "chunk"; })();
      mockProviderChatStream.mockReturnValue({
        textStream: mockTextStream,
        response: Promise.resolve(makeChatResponse()),
      });

      const stream = await chatStream(makeRequest());
      await stream.response;

      expect(aiLogger.log).toHaveBeenCalled();
    });

    it.each([
      ["ok", undefined],
      ["error", "overloaded"],
    ])("logs the call type and %s outcome even when stream.response resolves", async (outcome, streamErrorKind) => {
      const mockTextStream = (async function* () { yield "chunk"; })();
      mockProviderChatStream.mockReturnValue({
        textStream: mockTextStream,
        response: Promise.resolve({ ...makeChatResponse(), streamErrorKind }),
      });

      const stream = await chatStream(makeRequest(), { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1"), agentId: asInstanceUuid("uuid-1"), callType: "service", purpose: "title" });
      await stream.response;

      expect(aiLogger.createEntry).toHaveBeenCalledWith(
        "openai", "gpt-6.1-terra", "standard", false,
        100, 50, 150,
        expect.any(Number),
        500,
        expect.any(Number),
        expect.any(Number),
        "conv-1", "uuid-1",
        "service",
        0, 0, // cachedInputTokens, cacheCreationInputTokens
        outcome, streamErrorKind,
      );
    });

    it("passes langsmith providerOptions in streaming mode", async () => {
      const mockTextStream = (async function* () { yield "chunk"; })();
      mockProviderChatStream.mockReturnValue({
        textStream: mockTextStream,
        response: Promise.resolve(makeChatResponse()),
      });

      await chatStream(
        makeRequest({ langsmith: { apiKey: "ls-key", project: "test-project", region: "us", workspaceId: null } }),
        { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1") },
      );

      expect(buildLangSmithProviderOptions).toHaveBeenCalledWith(
        { apiKey: "ls-key", project: "test-project", region: "us", workspaceId: null },
        { conversationId: "conv-1", instanceId: asInstanceSlug("inst-1"), providerName: "openai", modelId: "gpt-6.1-terra" },
      );
      expect(mockProviderChatStream).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: expect.objectContaining({
            langsmith: expect.any(Object),
          }),
        }),
        expect.any(String),
      );
    });
  });

  describe("what a service call is for", () => {
    it("records the purpose of a service call on its row, so service spend can be grouped by it", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest(), { conversationId: "conv-1", callType: "service", purpose: "title" });

      expect(vi.mocked(aiLogger.log).mock.calls.at(-1)![0]).toMatchObject({ purpose: "title" });
    });

    it("records it on a failed service call's row too", async () => {
      mockProviderChat.mockRejectedValue(Object.assign(new Error("no"), { statusCode: 500 }));
      await expect(chat(makeRequest(), { callType: "service", purpose: "memory" })).rejects.toThrow();

      expect(vi.mocked(aiLogger.log).mock.calls.at(-1)![0]).toMatchObject({ purpose: "memory" });
    });

    it("passes it to the trace metadata", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest({ langsmith: { apiKey: "k", project: "p", region: "us", workspaceId: null } }), { callType: "service", purpose: "summary" });

      expect(buildLangSmithProviderOptions).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ callType: "service", purpose: "summary" }),
      );
    });

    it("leaves a conversation turn's row without a purpose", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest());

      expect(vi.mocked(aiLogger.log).mock.calls.at(-1)![0]).not.toHaveProperty("purpose");
    });
  });

  describe("prompt cache lifetime of a service call", () => {
    // A service call's prefix is rarely read again an hour later: writing it
    // at the one-hour lifetime costs 2× input against 1.25× at five minutes.
    it("asks for the five-minute cache on a service call that names no cache setting", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest(), { callType: "service", purpose: "sub_task" });

      expect((mockProviderChat.mock.calls[0][0] as ChatRequest).cacheConfig).toMatchObject({ enabled: true, ttl: "5m" });
    });

    it("says the messages are single-use for the engine's own calls, not for what a hook or a tool sends", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      const singleUse = async (purpose: ServicePurpose) => {
        mockProviderChat.mockClear();
        await chat(makeRequest(), { callType: "service", purpose });
        return (mockProviderChat.mock.calls[0][0] as ChatRequest).cacheConfig?.singleUseMessages;
      };
      for (const purpose of ["title", "summary", "memory", "webhook_match", "prompt_rewrite", "room_compaction", "sub_task"] as const) {
        expect(await singleUse(purpose), purpose).toBe(true);
      }
      expect(await singleUse("hook")).toBeUndefined();
      expect(await singleUse("tool")).toBeUndefined();
    });

    it("keeps a service call's own cache setting, and leaves a conversation turn's alone", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest({ cacheConfig: { enabled: false, ttl: "1h" } }), { callType: "service", purpose: "title" });
      await chat(makeRequest());

      expect((mockProviderChat.mock.calls[0][0] as ChatRequest).cacheConfig).toEqual({ enabled: false, ttl: "1h" });
      expect((mockProviderChat.mock.calls[1][0] as ChatRequest).cacheConfig).toBeUndefined();
    });
  });

  describe("bounds on every model call", () => {
    // Defaults from the process configuration (none of these variables is set in tests).
    const SERVICE_TOTAL_MS = 300_000;
    const STREAM_CHUNK_MS = 120_000;
    const STREAM_FIRST_CHUNK_MS = 300_000;
    const MODEL_REQUEST_MS = 300_000;
    const MAX_RETRIES = 2;

    it("bounds a service call's total time and states its retries", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest(), { callType: "service", purpose: "title" });

      const sent = mockProviderChat.mock.calls[0][0] as ChatRequest;
      expect(sent.timeout).toEqual({ totalMs: SERVICE_TOTAL_MS });
      expect(sent.requestTimeoutMs).toBeUndefined();
      expect(sent.maxRetries).toBe(MAX_RETRIES);
    });

    it("sets no total time on a service call that runs tools over several steps", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest({ maxSteps: 10 }), { callType: "service", purpose: "sub_task" });

      expect((mockProviderChat.mock.calls[0][0] as ChatRequest).timeout).toBeUndefined();
    });

    it("sets no total time on a conversation turn, whose tools may run long, and bounds each of its model requests", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest({ maxSteps: 10 }), { callType: "conversation" });

      const sent = mockProviderChat.mock.calls[0][0] as ChatRequest;
      expect(sent.timeout).toBeUndefined();
      expect(sent.requestTimeoutMs).toBe(MODEL_REQUEST_MS);
      expect(sent.maxRetries).toBe(MAX_RETRIES);
    });

    it("bounds the wait for a streamed answer's first chunk and the silence between two chunks", async () => {
      mockProviderChatStream.mockReturnValue({ textStream: (async function* () {})(), response: Promise.resolve(makeChatResponse()) });
      const stream = await chatStream(makeRequest());
      await stream.response;

      const sent = mockProviderChatStream.mock.calls[0][0] as ChatRequest;
      expect(sent.timeout).toEqual({ firstChunkMs: STREAM_FIRST_CHUNK_MS, chunkMs: STREAM_CHUNK_MS });
      expect(sent.requestTimeoutMs).toBe(MODEL_REQUEST_MS);
      expect(sent.maxRetries).toBe(MAX_RETRIES);
    });

    it("keeps the bounds a caller sets itself", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest({ timeout: { totalMs: 15_000 }, maxRetries: 0 }), { callType: "service", purpose: "title" });

      const sent = mockProviderChat.mock.calls[0][0] as ChatRequest;
      expect(sent.timeout).toEqual({ totalMs: 15_000 });
      expect(sent.maxRetries).toBe(0);
    });
  });

  describe("initAIGateway", () => {
    it("initializes logger", () => {
      // Reset the module-level `initialized` flag by re-importing
      // For this test we just verify the function is callable without error
      // (it's idempotent — may already be initialized from prior tests)
      expect(() => initAIGateway()).not.toThrow();
    });
  });

  describe("a provider call that never returns", () => {
    /** The shape @ai-sdk/provider actually throws: statusCode flat on the error. */
    function apiError(statusCode: number): Error & { statusCode: number } {
      return Object.assign(new Error("provider said no"), { statusCode });
    }
    /** The entry the gateway handed the logger, by argument position. */
    function loggedEntry() {
      const call = vi.mocked(aiLogger.createEntry).mock.calls.at(-1)!;
      return { outcome: call[16], errorKind: call[17], promptTokens: call[4], costUsd: call[7] };
    }

    it("writes a row for a failed chat() and re-throws the original error", async () => {
      const err = apiError(401);
      mockProviderChat.mockRejectedValue(err);

      await expect(chat(makeRequest())).rejects.toBe(err);

      expect(aiLogger.log).toHaveBeenCalledTimes(1);
      expect(loggedEntry().outcome).toBe("error");
    });

    it("records the CLASS of the failure, never the provider's message", async () => {
      // The message can quote the request, and the request is the prompt.
      mockProviderChat.mockRejectedValue(apiError(429));
      await expect(chat(makeRequest())).rejects.toThrow();

      const entry = loggedEntry();
      expect(entry.errorKind).toBe("rate_limit");
      expect(JSON.stringify(vi.mocked(aiLogger.createEntry).mock.calls.at(-1)))
        .not.toContain("provider said no");
    });

    it.each([
      [401, "auth"],
      [403, "auth"],
      [429, "rate_limit"],
      [400, "bad_request"],
      [503, "overloaded"],
      [529, "overloaded"],
      [418, "unknown"],
    ])("classifies HTTP %i as %s", async (status, kind) => {
      mockProviderChat.mockRejectedValue(apiError(status));
      await expect(chat(makeRequest())).rejects.toThrow();
      expect(loggedEntry().errorKind).toBe(kind);
    });

    it("classifies an AbortSignal.timeout() rejection as a timeout", async () => {
      const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
      mockProviderChat.mockRejectedValue(timeout);
      await expect(chat(makeRequest())).rejects.toThrow();
      expect(loggedEntry().errorKind).toBe("timeout");
    });

    it("logs zero tokens and zero cost — the call never returned any", async () => {
      mockProviderChat.mockRejectedValue(apiError(500));
      await expect(chat(makeRequest())).rejects.toThrow();

      const entry = loggedEntry();
      expect(entry.promptTokens).toBe(0);
      expect(entry.costUsd).toBe(0);
    });

    it("logs the tokens and cost of the steps the call completed before it failed", async () => {
      // A multi-step call that dies at step N was billed for steps 1..N-1; the
      // provider pins that usage to the error it throws.
      const err = apiError(400);
      pinnedUsage.set(err, { promptTokens: 1_000_000, completionTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
      mockProviderChat.mockRejectedValue(err);

      await expect(chat(makeRequest())).rejects.toBe(err);

      const entry = loggedEntry();
      expect(entry.outcome).toBe("error");
      expect(entry.promptTokens).toBe(1_000_000);
      expect(entry.costUsd).toBeGreaterThan(0);
    });

    // An abort with a model call in flight: the provider had the prompt and
    // billed it, but no usage came back. The row carries the provider's
    // estimate of that prompt, marked as such.
    it("logs a call preempted in flight as `aborted` / `in_flight`, with its estimated prompt", async () => {
      const controller = new AbortController();
      controller.abort();
      const err = new Error("aborted");
      pinnedUsage.set(err, { promptTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, calls: [], inFlight: { promptTokens: 30_000 } });
      mockProviderChat.mockRejectedValue(err);

      await expect(chat(makeRequest({ abortSignal: controller.signal }), { conversationId: "conv-in-flight-cold" })).rejects.toBe(err);

      const entry = loggedEntry();
      expect(entry.outcome).toBe("aborted");
      expect(entry.errorKind).toBe("in_flight");
      expect(entry.promptTokens).toBe(30_000);
      expect(entry.costUsd).toBeGreaterThan(0);
      // Nothing earlier in this conversation says what the cache held.
      expect(vi.mocked(aiLogger.createEntry).mock.calls.at(-1)![14]).toBe(0);
    });

    it("counts as read from cache what the conversation's previous call left there", async () => {
      // The previous call read 20,000 cached tokens and wrote 5,000 more: the
      // next call of the conversation starts with that 25,000-token prefix.
      mockProviderChat.mockResolvedValueOnce(makeChatResponse({
        usage: { promptTokens: 26_000, completionTokens: 50, totalTokens: 26_050, cachedInputTokens: 20_000, cacheCreationInputTokens: 5_000 },
      }));
      await chat(makeRequest(), { conversationId: "conv-in-flight-warm" });
      const cold = new Error("aborted cold");
      const warm = new Error("aborted warm");
      for (const err of [cold, warm]) {
        pinnedUsage.set(err, { promptTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, calls: [], inFlight: { promptTokens: 30_000 } });
      }
      const controller = new AbortController();
      controller.abort();

      mockProviderChat.mockRejectedValueOnce(cold);
      await expect(chat(makeRequest({ abortSignal: controller.signal }), { conversationId: "conv-in-flight-other" })).rejects.toBe(cold);
      const coldCost = loggedEntry().costUsd as number;
      mockProviderChat.mockRejectedValueOnce(warm);
      await expect(chat(makeRequest({ abortSignal: controller.signal }), { conversationId: "conv-in-flight-warm" })).rejects.toBe(warm);

      expect(vi.mocked(aiLogger.createEntry).mock.calls.at(-1)![14]).toBe(25_000);
      expect(loggedEntry().costUsd as number).toBeLessThan(coldCost);
    });

    it("keeps the turn's cached prefix when a service call of the same conversation runs after it", async () => {
      // The turn leaves 25,000 tokens in the cache.
      mockProviderChat.mockResolvedValueOnce(makeChatResponse({
        usage: { promptTokens: 26_000, completionTokens: 50, totalTokens: 26_050, cachedInputTokens: 20_000, cacheCreationInputTokens: 5_000 },
      }));
      await chat(makeRequest(), { conversationId: "conv-in-flight-service" });
      // The memory extraction after the turn: a small prompt, nothing cached.
      mockProviderChat.mockResolvedValueOnce(makeChatResponse({
        usage: { promptTokens: 600, completionTokens: 40, totalTokens: 640, cachedInputTokens: 0, cacheCreationInputTokens: 0 },
      }));
      await chat(makeRequest({ tier: "fast" }), { conversationId: "conv-in-flight-service", callType: "service", purpose: "memory" });
      // The next turn is preempted in flight.
      const err = new Error("aborted");
      pinnedUsage.set(err, { promptTokens: 0, completionTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, calls: [], inFlight: { promptTokens: 30_000 } });
      const controller = new AbortController();
      controller.abort();
      mockProviderChat.mockRejectedValueOnce(err);

      await expect(chat(makeRequest({ abortSignal: controller.signal }), { conversationId: "conv-in-flight-service" })).rejects.toBe(err);

      expect(vi.mocked(aiLogger.createEntry).mock.calls.at(-1)![14]).toBe(25_000);
    });

    it("writes NOTHING when the turn was preempted before any model call started", async () => {
      // cancel-and-restart is the routine path — it fires whenever a user sends a
      // second message before the first reply lands. A turn it stopped before
      // anything was billed has no cost to record and is no failure.
      const controller = new AbortController();
      controller.abort();
      mockProviderChat.mockRejectedValue(new Error("aborted"));

      await expect(chat(makeRequest({ abortSignal: controller.signal }))).rejects.toThrow();

      expect(aiLogger.log).not.toHaveBeenCalled();
    });

    it("logs a preempted turn's billed model calls as `aborted`, never as an error", async () => {
      // The coordinator aborted after the provider had answered: that answer
      // was billed. Sums of cost count the row; error rates, which read
      // `outcome = 'error'`, do not.
      const controller = new AbortController();
      controller.abort();
      const err = new Error("aborted");
      pinnedUsage.set(err, { promptTokens: 88, completionTokens: 17, cachedInputTokens: 0, cacheCreationInputTokens: 0 });
      mockProviderChat.mockRejectedValue(err);

      await expect(chat(makeRequest({ abortSignal: controller.signal }))).rejects.toBe(err);

      const entry = loggedEntry();
      expect(entry.outcome).toBe("aborted");
      expect(entry.errorKind).toBeNull();
      expect(entry.promptTokens).toBe(88);
      expect(entry.costUsd).toBeGreaterThan(0);
    });

    // A caller's own deadline (`AbortSignal.timeout`) aborts the signal too,
    // but nobody preempted the call: the provider was too slow. Read as a
    // preemption it wrote no row at all, and `timeout` could never be recorded.
    it("logs a call its deadline aborted as a timeout error", async () => {
      const controller = new AbortController();
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
      mockProviderChat.mockRejectedValue(controller.signal.reason);

      await expect(chat(makeRequest({ abortSignal: controller.signal }))).rejects.toThrow();

      const entry = loggedEntry();
      expect(entry.outcome).toBe("error");
      expect(entry.errorKind).toBe("timeout");
    });

    // A call the provider was still answering when its timeout closed it was
    // billed like a preempted one: the row carries the estimate of its prompt.
    it("adds the estimate of the call in flight to a timeout row", async () => {
      const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
      pinnedUsage.set(timeout, { promptTokens: 1_000, completionTokens: 20, cachedInputTokens: 0, cacheCreationInputTokens: 0, calls: [], inFlight: { promptTokens: 30_000 } });
      mockProviderChat.mockRejectedValue(timeout);

      await expect(chat(makeRequest())).rejects.toBe(timeout);

      const entry = loggedEntry();
      expect(entry.outcome).toBe("error");
      expect(entry.errorKind).toBe("timeout");
      expect(entry.promptTokens).toBe(31_000);
    });

    it("writes exactly one row when a stream fails after being established", async () => {
      const err = apiError(529);
      mockProviderChatStream.mockResolvedValue({
        textStream: (async function* () { /* no chunks */ })(),
        fullStream: (async function* () { /* no chunks */ })(),
        response: Promise.reject(err),
      });

      const stream = await chatStream(makeRequest());
      await expect(stream.response).rejects.toBe(err);

      expect(aiLogger.log).toHaveBeenCalledTimes(1);
      expect(loggedEntry().outcome).toBe("error");
    });

    it("writes a row when the stream cannot be established at all", async () => {
      mockProviderChatStream.mockRejectedValue(apiError(401));
      await expect(chatStream(makeRequest())).rejects.toThrow();

      expect(aiLogger.log).toHaveBeenCalledTimes(1);
      expect(loggedEntry().errorKind).toBe("auth");
    });

    it("does not mark a SUCCESSFUL call as failed, so the assertions above are not vacuous", async () => {
      mockProviderChat.mockResolvedValue(makeChatResponse());
      await chat(makeRequest());
      await flushMicrotasks();

      const entry = loggedEntry();
      expect(entry.outcome).toBe("ok");
      expect(entry.errorKind).toBeFalsy();
      expect(entry.promptTokens).toBe(100);
    });
  });

});
