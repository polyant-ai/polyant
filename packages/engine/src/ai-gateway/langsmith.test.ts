// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("langsmith", () => {
  const MockClient = vi.fn().mockImplementation(function (this: Record<string, unknown>, opts: { apiKey: string }) {
    this.apiKey = opts.apiKey;
  });
  return { Client: MockClient };
});

const wrapped = vi.hoisted(() => ({ generateText: vi.fn(), streamText: vi.fn() }));

vi.mock("langsmith/experimental/vercel", () => ({
  wrapAISDK: vi.fn().mockReturnValue(wrapped),
  createLangSmithProviderOptions: vi.fn().mockImplementation((config: Record<string, unknown>) => ({
    ...config,
    _wrapped: true,
  })),
  convertMessageToTracedFormat: vi.fn().mockImplementation((msg: unknown) => msg),
}));

vi.mock("ai", () => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  generateObject: vi.fn(),
  streamObject: vi.fn(),
  wrapLanguageModel: vi.fn(),
}));

import { buildLangSmithProviderOptions, getClient } from "./langsmith.js";
import { createLangSmithProviderOptions } from "langsmith/experimental/vercel";
import { Client } from "langsmith";

describe("langsmith", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("getClient", () => {
    it("creates a new Client for a given API key", () => {
      const client = getClient({ apiKey: "ls-key-1", region: "us", workspaceId: null });

      expect(Client).toHaveBeenCalledWith({ apiKey: "ls-key-1", apiUrl: "https://api.smith.langchain.com", workspaceId: "" });
      expect(client).toBeDefined();
    });

    it("returns the same cached Client for the same API key", () => {
      const client1 = getClient({ apiKey: "ls-key-cached", region: "us", workspaceId: null });
      const client2 = getClient({ apiKey: "ls-key-cached", region: "us", workspaceId: null });

      expect(client1).toBe(client2);
      expect(Client).toHaveBeenCalledTimes(1);
    });

    it("creates different Clients for different API keys", () => {
      const client1 = getClient({ apiKey: "ls-key-a", region: "us", workspaceId: null });
      const client2 = getClient({ apiKey: "ls-key-b", region: "us", workspaceId: null });

      expect(client1).not.toBe(client2);
    });

    it("sends the same API key to the region asked for, whatever the process environment says", () => {
      vi.stubEnv("LANGSMITH_ENDPOINT", "https://elsewhere.example");
      try {
        const us = getClient({ apiKey: "ls-key-region", region: "us", workspaceId: null });
        const eu = getClient({ apiKey: "ls-key-region", region: "eu", workspaceId: null });

        expect(eu).not.toBe(us);
        expect(Client).toHaveBeenLastCalledWith({ apiKey: "ls-key-region", apiUrl: "https://eu.api.smith.langchain.com", workspaceId: "" });
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("names the workspace, with a client of its own, when the agent has one", () => {
    const none = getClient({ apiKey: "ls-key-ws", region: "eu", workspaceId: null });
    const named = getClient({ apiKey: "ls-key-ws", region: "eu", workspaceId: "ws-1" });

    expect(named).not.toBe(none);
    expect(Client).toHaveBeenLastCalledWith({ apiKey: "ls-key-ws", apiUrl: "https://eu.api.smith.langchain.com", workspaceId: "ws-1" });
  });

  describe("buildLangSmithProviderOptions", () => {
    it("omits ls_provider and ls_model_name from metadata to prevent auto-pricing conflicts", () => {
      buildLangSmithProviderOptions(
        { apiKey: "ls-key", project: "my-project", region: "us", workspaceId: null },
        { conversationId: "conv-123", instanceId: "inst-456", providerName: "openai", modelId: "gpt-4o-mini" },
      );

      const call = (createLangSmithProviderOptions as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.metadata).toEqual({
        conversation_id: "conv-123",
        thread_id: "conv-123",
        instance_id: "inst-456",
      });
      // ls_provider and ls_model_name must NOT be present — our processOutputs
      // sends explicit costs; auto-pricing would conflict with our config.ts
      expect(call.metadata).not.toHaveProperty("ls_provider");
      expect(call.metadata).not.toHaveProperty("ls_model_name");
    });

    it("appends -service suffix to thread_id for service call type", () => {
      buildLangSmithProviderOptions(
        { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null },
        { conversationId: "conv-123", instanceId: "inst-456", callType: "service" },
      );

      const call = (createLangSmithProviderOptions as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.metadata).toEqual({
        conversation_id: "conv-123",
        thread_id: "conv-123-service",
        instance_id: "inst-456",
      });
    });

    it("uses conversationId as thread_id for conversation call type", () => {
      buildLangSmithProviderOptions(
        { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null },
        { conversationId: "conv-123", callType: "conversation" },
      );

      const call = (createLangSmithProviderOptions as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.metadata.thread_id).toBe("conv-123");
    });

    it("includes only conversation and instance metadata when provider context is partial", () => {
      buildLangSmithProviderOptions(
        { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null },
        { conversationId: "conv-1" },
      );

      expect(createLangSmithProviderOptions).toHaveBeenCalledWith({
        client: expect.anything(),
        project_name: "proj",
        tracingEnabled: true,
        metadata: {
          conversation_id: "conv-1",
          thread_id: "conv-1",
        },
        processOutputs: expect.any(Function),
      });
    });

    it("passes empty metadata when no context is provided", () => {
      buildLangSmithProviderOptions({ apiKey: "ls-key", project: "proj", region: "us", workspaceId: null });

      expect(createLangSmithProviderOptions).toHaveBeenCalledWith({
        client: expect.anything(),
        project_name: "proj",
        tracingEnabled: true,
        metadata: {},
        processOutputs: expect.any(Function),
      });
    });

    it("reuses cached client for same API key across calls", () => {
      buildLangSmithProviderOptions({ apiKey: "ls-same-key", project: "p1", region: "us", workspaceId: null });
      buildLangSmithProviderOptions({ apiKey: "ls-same-key", project: "p2", region: "us", workspaceId: null });

      const calls = (Client as unknown as ReturnType<typeof vi.fn>).mock.calls
        .filter((c: unknown[]) => (c[0] as { apiKey: string }).apiKey === "ls-same-key");
      expect(calls).toHaveLength(1);
    });
  });

  describe("processOutputs (display-only, no token/cost reporting)", () => {
    function getProcessOutputs(context?: Parameters<typeof buildLangSmithProviderOptions>[1]) {
      buildLangSmithProviderOptions(
        { apiKey: "ls-key", project: "proj", region: "us", workspaceId: null },
        context,
      );
      const call = (createLangSmithProviderOptions as ReturnType<typeof vi.fn>).mock.calls[0][0];
      return call.processOutputs as (outputs: unknown) => Promise<unknown>;
    }

    it("formats generateText output for LangSmith display", async () => {
      const processOutputs = getProcessOutputs();

      const result = await processOutputs({
        outputs: {
          text: "Hello world",
          steps: [{ content: "Hello world" }],
          usage: { promptTokens: 100, completionTokens: 50 },
        },
      }) as Record<string, unknown>;

      // Should format content but NOT include usage_metadata (child runs handle that)
      expect(result).toEqual({ content: "Hello world", role: "assistant" });
      expect(result).not.toHaveProperty("usage_metadata");
    });

    it("formats streaming output where content is a Promise", async () => {
      const processOutputs = getProcessOutputs();

      const result = await processOutputs({
        outputs: {
          content: Promise.resolve("Streamed response"),
          text: Promise.resolve("Streamed response"),
          usage: Promise.resolve({ promptTokens: 200, completionTokens: 100 }),
        },
      }) as Record<string, unknown>;

      expect(result).toEqual({ content: "Streamed response", role: "assistant" });
      expect(result).not.toHaveProperty("usage_metadata");
    });

    it("returns outputs unchanged when content is missing", async () => {
      const processOutputs = getProcessOutputs();

      const input = { outputs: { noContent: true } };
      const result = await processOutputs(input);
      expect(result).toEqual(input);
    });

    it("does not throw on malformed outputs", async () => {
      const processOutputs = getProcessOutputs();

      const result = await processOutputs(null);
      expect(result).toBeNull();
    });
  });
});

describe("tracedStreamText / tracedGenerateText", () => {
  it("call the SDK directly when the call carries no langsmith options", async () => {
    const ai = await import("ai");
    const { tracedStreamText, tracedGenerateText } = await import("./langsmith.js");
    vi.mocked(ai.streamText).mockClear();
    vi.mocked(ai.generateText).mockClear();
    wrapped.streamText.mockClear();
    wrapped.generateText.mockClear();

    tracedStreamText({ model: "m", prompt: "p", providerOptions: { openai: {} } } as never);
    tracedGenerateText({ model: "m", prompt: "p" } as never);

    expect(ai.streamText).toHaveBeenCalledTimes(1);
    expect(ai.generateText).toHaveBeenCalledTimes(1);
    expect(wrapped.streamText).not.toHaveBeenCalled();
    expect(wrapped.generateText).not.toHaveBeenCalled();
  });

  it("go through the tracing wrapper when the call asks for a trace", async () => {
    const ai = await import("ai");
    const { tracedStreamText } = await import("./langsmith.js");
    vi.mocked(ai.streamText).mockClear();
    wrapped.streamText.mockClear();

    tracedStreamText({ model: "m", prompt: "p", providerOptions: { langsmith: {} } } as never);

    expect(wrapped.streamText).toHaveBeenCalledTimes(1);
    expect(ai.streamText).not.toHaveBeenCalled();
  });
});
