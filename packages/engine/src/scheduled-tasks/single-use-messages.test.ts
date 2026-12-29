// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which scheduled runs pay to write their messages to the prompt cache, from
 * the scheduler down to the request on the wire. Only the stores and the
 * network are replaced; the handler does what the engine's own one does.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { jsonSchema, tool, type Tool } from "ai";

const { mockTaskStore, mockResolveConfig, mockMcpTools, mockEnabledTools } = vi.hoisted(() => ({
  mockTaskStore: {
    markRunning: vi.fn(async () => new Date()),
    markCompleted: vi.fn(async () => new Date()),
    markFailed: vi.fn(async () => true),
    claimDueTasks: vi.fn(),
    findExpiredRunLeases: vi.fn(async () => []),
    findStuckRunning: vi.fn(async () => []),
    countStuckRunning: vi.fn(async () => 0),
    renewRunLease: vi.fn(async () => true),
    releaseRunLease: vi.fn(async () => undefined),
  },
  mockResolveConfig: vi.fn(),
  mockMcpTools: vi.fn(),
  mockEnabledTools: vi.fn(),
}));

vi.mock("./store.js", () => mockTaskStore);
vi.mock("./run-log.store.js", () => ({
  createRun: vi.fn(async () => "run-1"),
  completeRun: vi.fn(async () => undefined),
  failRun: vi.fn(async () => undefined),
  findDanglingRuns: vi.fn(async () => []),
  failDanglingRuns: vi.fn(async () => 0),
}));
vi.mock("../database/client.js", () => ({ db: {}, queryClient: {} }));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ schedulerOrphanGraceMs: 900_000, schedulerDefaultMaxRunMs: 1_800_000 }),
}));
vi.mock("../instances/store.js", () => ({ findInstanceBySlug: vi.fn(async () => ({ id: "agent-1", status: "active" })) }));
vi.mock("../instances/instance-tools.store.js", () => ({ getEnabledToolNames: mockEnabledTools }));
vi.mock("../instances/config-resolver.js", () => ({ resolveInstanceConfig: mockResolveConfig }));
vi.mock("../instances/instance-meta.js", () => ({ resolveInstanceUuid: async () => "agent-1", resolveInstanceMeta: async () => undefined }));
vi.mock("../activity-stream/emit-helpers.js", () => ({ resolveInstanceMeta: async () => undefined }));
vi.mock("../conversations/index.js", () => ({
  conversationStore: {
    openConversationTurn: async () => ({ created: false, contextPrompt: null, summary: null, summaryThrough: null }),
    getHistoryWindow: async () => [],
  },
}));
vi.mock("../conversations/state.buffer.js", () => ({
  ConversationStateBuffer: class {
    static load = async () => new this();
    api() { return {}; }
    snapshot() { return {}; }
    pendingChanges() { return undefined; }
  },
}));
vi.mock("../hooks/hook-runner.js", async (original) => ({ ...(await original<object>()), runHooks: async () => [] }));
vi.mock("../agents/tools/mcp/mcp-tools.js", () => ({ startMcpConnections: async () => [], buildMcpTools: mockMcpTools }));
vi.mock("../agents/supervisor/prompt.js", () => ({
  buildSupervisorSystemPrompt: async () => ({ system: "Agent system text", turnContext: "minute 1" }),
}));

import { schedulerService } from "./scheduler.service.js";
import type { ScheduleConfig, ScheduledTask } from "./schema.js";
import { runPipelinePre } from "../pipeline.js";
import { supervise } from "../agents/supervisor/index.js";

const NOW = new Date("2026-01-10T12:00:00Z");
const MINUTE = 60_000;
const mcpTool: Tool = tool({ description: "d", inputSchema: jsonSchema({ type: "object", properties: {} }), execute: async () => "ok" });

let bodies: Record<string, unknown>[] = [];

/** Runs `task` as a claimed one and returns the request its turn sent. */
async function requestOf(task: { schedule: ScheduleConfig; keepHistory: boolean }): Promise<Record<string, unknown>> {
  mockTaskStore.claimDueTasks.mockResolvedValueOnce([{
    id: "task-1", instanceId: "agent", name: "t", prompt: "Write the report", enabled: true, deleteAfterRun: false, ...task,
  } as unknown as ScheduledTask]);
  await schedulerService.tick();
  expect(mockTaskStore.markFailed).not.toHaveBeenCalled();
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

const cachesMessages = (body: Record<string, unknown>) => body.prompt_cache_options === undefined;

describe("prompt cache of a scheduled run's messages", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: NOW });
    bodies = [];
    mockTaskStore.markFailed.mockClear();
    mockEnabledTools.mockResolvedValue(new Set());
    mockMcpTools.mockResolvedValue({ tools: {}, close: async () => undefined });
    mockResolveConfig.mockResolvedValue({
      agentId: "agent-1", provider: "openai", model: "gpt-6.1-terra", apiKeys: { openai: "test" }, secrets: {},
      langsmith: { enabled: false }, cacheConfig: { enabled: true, ttl: "1h", userTurn: false },
    });
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        id: "resp_1", object: "response", created_at: 1, status: "completed", model: "gpt", usage: { input_tokens: 1, output_tokens: 1 },
        output: [{ type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    schedulerService.initialize(async (msg, signal) => {
      const { ctx, messageText } = await runPipelinePre(msg, undefined, signal);
      const cfg = ctx.instanceConfig;
      const result = await supervise({
        message: messageText, instanceId: ctx.instanceId, agentId: cfg.agentId, conversationId: ctx.conversationId,
        provider: cfg.provider, model: cfg.model, apiKeys: cfg.apiKeys, cacheConfig: cfg.cacheConfig,
      });
      return { text: result.text, outcome: result.outcome };
    });
  });

  afterEach(() => {
    schedulerService.shutdown();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const every = (minutes: number): ScheduleConfig => ({ type: "interval", everyMs: minutes * MINUTE });
  const daily: ScheduleConfig = { type: "cron", expression: "0 12 * * *", timezone: "UTC" };
  const past: ScheduleConfig = { type: "one-shot", runAt: new Date(NOW.getTime() - MINUTE).toISOString() };
  const soon: ScheduleConfig = { type: "one-shot", runAt: new Date(NOW.getTime() + 5 * MINUTE).toISOString() };

  it.each([
    ["every 10 minutes, no history", every(10), false, false],
    ["every 10 minutes, with history", every(10), true, true],
    ["every 30 minutes, with history", every(30), true, true],
    ["every 31 minutes, with history", every(31), true, false],
    ["daily, with history", daily, true, false],
    ["one-shot at its time, with history", past, true, false],
    ["one-shot run by hand shortly before its time, with history", soon, true, true],
  ])("%s", async (_name, schedule, keepHistory, cached) => {
    expect(cachesMessages(await requestOf({ schedule, keepHistory }))).toBe(cached);
  });

  it("keeps caching when the run can loop over tools the agent did not configure, as an MCP server's", async () => {
    mockMcpTools.mockResolvedValue({ tools: { mcp__crm__find: mcpTool }, close: async () => undefined });
    expect(cachesMessages(await requestOf({ schedule: daily, keepHistory: false }))).toBe(true);
  });

  it("leaves the agent's shared configuration as it was", async () => {
    await requestOf({ schedule: daily, keepHistory: false });
    expect((await mockResolveConfig()).cacheConfig).toEqual({ enabled: true, ttl: "1h", userTurn: false });
  });
});
