// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Supervisor <-> MCP wiring — merge into ctx.tools + per-turn teardown
// ---------------------------------------------------------------------------

import type { ModelMessage } from "ai";
import { buildExactHistory } from "../../conversations/tool-history.js";
import type { MessageRow } from "../../conversations/store.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { asInstanceSlug } from "../../instances/identifiers.js";

const {
  mockChat,
  mockChatStream,
  mockGetEnabledToolNames,
  mockFindInstanceBySlug,
  mockGetToolRegistry,
  mockBuildTool,
  mockCreateTaskTool,
  mockBuildPrompt,
  mockPipelineLog,
  mockBuildMcpTools,
} = vi.hoisted(() => ({
  mockChat: vi.fn(),
  mockChatStream: vi.fn(),
  mockGetEnabledToolNames: vi.fn(),
  mockFindInstanceBySlug: vi.fn(),
  mockGetToolRegistry: vi.fn(),
  mockBuildTool: vi.fn(),
  mockCreateTaskTool: vi.fn(),
  mockBuildPrompt: vi.fn(),
  mockPipelineLog: {
    systemPrompt: vi.fn(),
    supervisorStart: vi.fn(),
    supervisorDone: vi.fn(),
  },
  mockBuildMcpTools: vi.fn(),
}));

vi.mock("../../ai-gateway/index.js", () => ({
  chat: mockChat,
  chatStream: mockChatStream,
}));

vi.mock("../tools/registry.js", async (importOriginal) => ({
  getToolRegistry: mockGetToolRegistry,
  buildTool: mockBuildTool,
  normalizeRequiredSecrets: (input: ReadonlyArray<string | { key: string }> | undefined) =>
    (input ?? []).map((e) => (typeof e === "string" ? { key: e, type: "text" as const } : e)),
  // The real rule, for the same reason as in index.test.ts.
  missingRequiredSecrets: (await importOriginal<typeof import("../tools/registry.js")>())
    .missingRequiredSecrets,
  scopeSecrets: (secrets: unknown) => secrets,
  toModelToolName: (name: string) => name.replace(/:/g, "__"),
}));

vi.mock("../tools/task.tool.js", () => ({
  createTaskTool: mockCreateTaskTool,
}));

vi.mock("./prompt.js", () => ({
  buildSupervisorSystemPrompt: mockBuildPrompt,
}));

vi.mock("../../utils/pipeline-logger.js", () => ({
  pipelineLog: mockPipelineLog,
}));

vi.mock("../../config.js", () => ({
  DEFAULT_INSTANCE_ID: "default",
  config: { agent: { callTimeoutMs: 60000 }, plugins: {} },
}));

vi.mock("../../database/client.js", () => ({ db: {}, queryClient: {} }));

vi.mock("../../instances/instance-tools.store.js", () => ({
  getEnabledToolNames: mockGetEnabledToolNames,
}));

vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: mockFindInstanceBySlug,
}));

vi.mock("../../channels/channel-manager.js", () => ({
  channelManager: {
    getAdapter: vi.fn().mockReturnValue(undefined),
  },
}));

vi.mock("../tools/agent-invoke.helpers.js", () => ({
  buildAgentInvokeTool: vi.fn(),
}));

vi.mock("../../channels/adapters/agent.adapter.js", () => ({}));

vi.mock("../tools/mcp/mcp-tools.js", () => ({
  buildMcpTools: mockBuildMcpTools,
}));

import { supervise, superviseStream } from "./index.js";

const TEST_INSTANCE = asInstanceSlug("default");

const defaultChatResponse = {
  text: "Hello from supervisor",
  steps: [],
  usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
  durationMs: 1234,
  model: "gpt-4o",
  provider: "openai",
};

const mcpTool = { _type: "mock-mcp-tool" };

beforeEach(() => {
  vi.clearAllMocks();

  mockFindInstanceBySlug.mockResolvedValue({ id: "uuid-123", slug: "my-instance" });
  // Non-empty set with no matching registry entries: keeps buildTools() output
  // empty (no spawnTask, no core tools) so assertions focus on the MCP merge.
  mockGetEnabledToolNames.mockResolvedValue(new Set(["nonexistent"]));
  mockGetToolRegistry.mockReturnValue(new Map());
  mockBuildTool.mockReturnValue({ _type: "mock-tool" });
  mockCreateTaskTool.mockReturnValue({ _type: "task-tool" });
  mockBuildPrompt.mockResolvedValue({ system: "System prompt content", turnContext: "" });
  mockChat.mockResolvedValue(defaultChatResponse);
  mockBuildMcpTools.mockResolvedValue({
    tools: { mcp__gh__x: mcpTool },
    close: vi.fn().mockResolvedValue(undefined),
  });
});

describe("supervise + MCP tools", () => {
  it("merges MCP tools into the tools passed to chat", async () => {
    await supervise({ instanceId: TEST_INSTANCE, message: "hi" });

    const toolsArg = mockChat.mock.calls[0][0].tools;
    expect(toolsArg).toHaveProperty("mcp__gh__x", mcpTool);
  });

  it("passes instanceUuid + instanceSlug + conversationId + allowOAuth to buildMcpTools", async () => {
    await supervise({ instanceId: TEST_INSTANCE, message: "hi", conversationId: "conv-1" });

    expect(mockBuildMcpTools).toHaveBeenCalledWith({
      instanceUuid: "uuid-123",
      instanceSlug: "default",
      conversationId: "conv-1",
      allowOAuth: false,
    });
  });

  it("defaults allowOAuth to false when the caller does not opt in (room/webhook safe default)", async () => {
    await supervise({ instanceId: TEST_INSTANCE, message: "hi", conversationId: "room:inst:123" });

    expect(mockBuildMcpTools).toHaveBeenCalledWith(expect.objectContaining({ allowOAuth: false }));
  });

  it("forwards the agent's provider so MCP tool names fit its limit (#424)", async () => {
    await supervise({ instanceId: TEST_INSTANCE, message: "hi", provider: "bedrock" });

    expect(mockBuildMcpTools).toHaveBeenCalledWith(expect.objectContaining({ provider: "bedrock" }));
  });

  it("names a stored MCP tool call by the key this turn equips it under (#424)", async () => {
    const stored = "mcp__aws-iac__get_cloudformation_pre_deploy_validation_instructions";
    const equipped = "mcp__aws-iac__get_cloudformation_pre_deploy_validation__0123abcd";
    mockBuildMcpTools.mockResolvedValue({
      tools: { [equipped]: mcpTool },
      history: { maxNameLength: 64, renamed: { [stored]: equipped } },
      close: vi.fn().mockResolvedValue(undefined),
    });
    const conversationHistory = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: stored, input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: stored, output: { type: "text", value: "ok" } }] },
    ] as unknown as ModelMessage[];

    await supervise({ instanceId: TEST_INSTANCE, message: "hi", provider: "bedrock", conversationHistory });

    const sent = mockChat.mock.calls[0][0].messages as Array<{ content: unknown }>;
    const names = sent.flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ toolName?: string }>).map((p) => p.toolName) : []));
    expect(names).toEqual([equipped, equipped]);
  });

  it("drops a stale turn's reasoning even when it renames that turn's MCP tool call (#424)", async () => {
    const stored = "mcp__aws-iac__get_cloudformation_pre_deploy_validation_instructions";
    const equipped = "mcp__aws-iac__get_cloudformation_pre_deploy_validation__0123abcd";
    mockBuildMcpTools.mockResolvedValue({
      tools: { [equipped]: mcpTool },
      history: { maxNameLength: 64, renamed: { [stored]: equipped } },
      close: vi.fn().mockResolvedValue(undefined),
    });
    // A turn replayed exactly, run under another prefix (another provider): its
    // signed reasoning must go, and its tool call must take the equipped name.
    const conversationHistory = buildExactHistory(
      [
        { role: "user", content: "validate", steps: null, createdAt: null, exactReplay: { messages: [{ role: "user", content: "validate" }] } },
        {
          role: "assistant",
          content: "done",
          steps: null,
          createdAt: null,
          exactReplay: {
            prefixKey: "key-of-another-provider",
            messages: [
              { role: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "tool-call", toolCallId: "c1", toolName: stored, input: {} }] },
              { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: stored, output: { type: "text", value: "ok" } }] },
            ],
          },
        },
      ] as unknown as MessageRow[],
      { keepReasoning: true },
    );

    await supervise({ instanceId: TEST_INSTANCE, message: "hi", provider: "bedrock", conversationHistory });

    const sent = mockChat.mock.calls[0][0].messages as Array<{ content: unknown }>;
    const sentParts = sent.flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ type: string; toolName?: string }>) : []));
    expect(sentParts.some((p) => p.type === "reasoning")).toBe(false);
    expect(sentParts.filter((p) => p.toolName).map((p) => p.toolName)).toEqual([equipped, equipped]);
  });

  it("forwards allowOAuth: true when the conversational caller opts in", async () => {
    await supervise({ instanceId: TEST_INSTANCE, message: "hi", conversationId: "conv-1", allowOAuth: true });

    expect(mockBuildMcpTools).toHaveBeenCalledWith(expect.objectContaining({ allowOAuth: true }));
  });

  it.each([["buffered", supervise], ["streamed", superviseStream]] as const)(
    "builds nothing for a %s turn cancelled before it reaches the supervisor",
    async (_name, run) => {
      const controller = new AbortController();
      controller.abort();

      await expect(run({ instanceId: TEST_INSTANCE, message: "hi", abortSignal: controller.signal }))
        .rejects.toMatchObject({ name: "AbortError" });

      expect(mockGetEnabledToolNames).not.toHaveBeenCalled();
      expect(mockBuildMcpTools).not.toHaveBeenCalled();
      expect(mockBuildPrompt).not.toHaveBeenCalled();
    },
  );

  it("calls close() exactly once after a successful turn", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });

    await supervise({ instanceId: TEST_INSTANCE, message: "hi" });

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("calls close() even when chat() throws", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });
    mockChat.mockRejectedValue(new Error("boom"));

    await expect(supervise({ instanceId: TEST_INSTANCE, message: "hi" })).rejects.toThrow("boom");

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("calls close() when buildSupervisorSystemPrompt throws (leak window after buildMcpTools opens clients)", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });
    mockBuildPrompt.mockRejectedValue(new Error("prompt boom"));

    await expect(supervise({ instanceId: TEST_INSTANCE, message: "hi" })).rejects.toThrow("prompt boom");

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not let an MCP tool clobber a same-named core tool", async () => {
    mockGetToolRegistry.mockReturnValue(
      new Map([["search", { name: "search", description: "Core search", category: "workspace", create: vi.fn() }]]),
    );
    mockGetEnabledToolNames.mockResolvedValue(new Set(["search"]));
    mockBuildMcpTools.mockResolvedValue({ tools: { search: mcpTool }, close: vi.fn().mockResolvedValue(undefined) });
    const warnSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await supervise({ instanceId: TEST_INSTANCE, message: "hi" });

    const toolsArg = mockChat.mock.calls[0][0].tools;
    expect(toolsArg.search).not.toBe(mcpTool);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("search"));
    warnSpy.mockRestore();
  });

  it("audit-wraps a merged MCP tool: invoking it records a toolCallTraces entry", async () => {
    const mcpToolWithExecute = {
      description: "MCP tool",
      inputSchema: { type: "object" },
      execute: vi.fn().mockResolvedValue({ ok: true }),
    };
    mockBuildMcpTools.mockResolvedValue({
      tools: { mcp__gh__x: mcpToolWithExecute },
      close: vi.fn().mockResolvedValue(undefined),
    });
    // Simulate the AI SDK invoking the merged tool mid-turn, exactly like it
    // would for any other equipped tool.
    mockChat.mockImplementation(async (opts) => {
      await opts.tools.mcp__gh__x.execute({});
      return defaultChatResponse;
    });

    const result = await supervise({ instanceId: TEST_INSTANCE, message: "hi" });

    expect(mcpToolWithExecute.execute).toHaveBeenCalledOnce();
    expect(result.toolCallTraces).toEqual([
      expect.objectContaining({ name: "mcp__gh__x", success: true }),
    ]);
  });
});

describe("superviseStream + MCP tools", () => {
  beforeEach(() => {
    mockChatStream.mockReturnValue({
      textStream: (async function* () {
        yield "hi";
      })(),
      fullStream: (async function* () {
        yield { type: "text-delta" };
      })(),
      response: Promise.resolve(defaultChatResponse),
    });
  });

  it("merges MCP tools into the tools passed to chatStream", async () => {
    await superviseStream({ instanceId: TEST_INSTANCE, message: "hi" });

    const toolsArg = mockChatStream.mock.calls[0][0].tools;
    expect(toolsArg).toHaveProperty("mcp__gh__x", mcpTool);
  });

  it("does not close MCP clients before the stream completes", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });

    await superviseStream({ instanceId: TEST_INSTANCE, message: "hi" });

    expect(close).not.toHaveBeenCalled();
  });

  it("closes MCP clients once the completed promise settles", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });

    const result = await superviseStream({ instanceId: TEST_INSTANCE, message: "hi" });
    await result.completed;

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes MCP clients even when the underlying stream response rejects", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });
    mockChatStream.mockReturnValue({
      textStream: (async function* () {})(),
      fullStream: (async function* () {})(),
      response: Promise.reject(new Error("stream boom")),
    });

    const result = await superviseStream({ instanceId: TEST_INSTANCE, message: "hi" });
    await expect(result.completed).rejects.toThrow("stream boom");

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("calls close() when chatStream() throws synchronously (before a stream/completed exists)", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mockBuildMcpTools.mockResolvedValue({ tools: { mcp__gh__x: mcpTool }, close });
    mockChatStream.mockImplementation(() => {
      throw new Error("chatStream boom");
    });

    await expect(superviseStream({ instanceId: TEST_INSTANCE, message: "hi" })).rejects.toThrow("chatStream boom");

    expect(close).toHaveBeenCalledTimes(1);
  });
});
