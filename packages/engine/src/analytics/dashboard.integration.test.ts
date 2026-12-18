// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard's figures, field by field, on a small fixed history.
 *
 * The history has what makes the aggregates disagree when one of them is
 * wrong: answered, failed and preempted calls, an embedder call alone in its
 * tier, a service call, two agents, a call and a conversation at the exact
 * instant the window starts, and rows in the window before. Every expected
 * value below is worked out from the inserted rows, not read back from the
 * code under test.
 *
 * Another organization has a conversation and a turn on the same days: no
 * figure of this organization may count them.
 *
 * The dashboard reads the hourly rollups, so the history is seeded as raw rows
 * and rolled up with `recomputeHours` before each read. Days sit in the current
 * UTC month (D0 is its 12th), a month the migration has partitions for.
 *
 * The windows: the current one is [D0, D0 + 2 days), both ends already on an
 * hour boundary so snapping leaves them as they are; the previous one is the
 * same length immediately before. A row at D0 is in the current window, and
 * only there.
 */

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { queryClient } from "../database/client.js";
import { orgScope, type TenantScope } from "../authz/scope-filter.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { getAnalytics } from "./analytics.store.js";
import { getLatencyAnalytics } from "./latency.store.js";
import { bucketIndex } from "./latency-histogram.js";
import { recomputeHours, utcDayHours } from "./rollup-recompute.js";
import { recordToolCallEvents } from "./tool-call-events.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-dashboard";
const AGENT = `${MARKER}-a`;
const OTHER = `${MARKER}-b`;
const FOREIGN = `${MARKER}-x`;
const HOUR = 3_600_000;
const DAY_MS = 24 * HOUR;
const NOW = new Date();
const D0 = Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 12);
/** An instant `day` days and `hhmm` after D0, as an ISO string. */
const t = (day: number, hhmm = "00:00") => {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(D0 + day * DAY_MS + h! * HOUR + m! * 60_000).toISOString();
};
const dateOf = (day: number) => t(day).slice(0, 10);
const weekdayOf = (day: number) => (new Date(D0 + day * DAY_MS).getUTCDay() + 6) % 7;
const RANGE = { from: new Date(t(0)), to: new Date(t(2)) };
/** Percentiles come from histogram buckets: within one bucket of the exact value. */
const nearBucket = (actual: number, exact: number) => expect(Math.abs(bucketIndex(actual) - bucketIndex(exact))).toBeLessThanOrEqual(1);

let scope: TenantScope;
let agentId: string;
let otherId: string;
let foreignId: string;

/** Roll up every hour of the days the fixture spans, for every agent of the file. */
async function rollUp(): Promise<void> {
  const hours = [-3, -2, -1, 0, 1, 2].flatMap((day) => utcDayHours(new Date(t(day))));
  await recomputeHours({ hours, agentIds: [agentId, otherId, foreignId] });
}

async function teardown(): Promise<void> {
  const ids = queryClient`SELECT id FROM agent_identities WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM analytics_hourly_turns WHERE agent_id IN (${ids})`;
  await queryClient`DELETE FROM analytics_hourly_calls WHERE agent_id IN (${ids})`;
  await queryClient`DELETE FROM analytics_hourly_channels WHERE agent_id IN (${ids})`;
  await queryClient`DELETE FROM analytics_hourly_tools WHERE agent_id IN (${ids})`;
  await queryClient`DELETE FROM tool_call_events WHERE agent_id IN (${ids})`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM pipeline_traces WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${MARKER + "%"})`;
  await queryClient`DELETE FROM ai_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${MARKER + "%"})`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM agent_identities WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM freed_agent_slugs WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("dashboard figures (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'd', false) RETURNING id`;
    const [{ id: wsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'd', false) RETURNING id`;
    const [a, b] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${AGENT}, 'Agent A', ${wsId}), (${OTHER}, 'Agent B', ${wsId}) RETURNING id`;
    agentId = a.id;
    otherId = b.id;
    scope = orgScope(orgId);

    const [{ id: foreignOrgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${FOREIGN}, 'x', false) RETURNING id`;
    const [{ id: foreignWsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${foreignOrgId}, ${FOREIGN}, 'x', false) RETURNING id`;
    const [{ id: fid }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id) VALUES (${FOREIGN}, 'Foreign', ${foreignWsId}) RETURNING id`;
    foreignId = fid;
    await queryClient`
      INSERT INTO conversations (conversation_id, instance_id, channel, user_identifier, message_count, created_at, last_message_at)
      VALUES (${`${FOREIGN}-c`}, ${FOREIGN}, 'web', 'ux', 2, ${t(0, "09:00")}, ${t(0, "09:00")})`;
    await queryClient`
      INSERT INTO pipeline_traces (conversation_id, agent_id, channel, total_ms, created_at)
      VALUES (${`${FOREIGN}-c`}, (SELECT id FROM instances WHERE slug = ${FOREIGN}), 'web', 700, ${t(0, "09:00")})`;

    const c1 = `${MARKER}-c1`;
    const c2 = `${MARKER}-c2`;
    const c3 = `${MARKER}-c3`;
    const cp = `${MARKER}-cp`;
    const cb = `${MARKER}-cb`;

    await queryClient`
      INSERT INTO ai_logs (provider, model, tier, call_type, outcome, prompt_tokens, completion_tokens, total_tokens,
                           cached_input_tokens, cache_creation_input_tokens, estimated_cost_usd, duration_ms,
                           agent_id, conversation_id, created_at)
      VALUES
        -- current window, agent A
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 80, 20, 100, 10, 0, 0.5, 1000, ${agentId}, ${c1}, ${t(0, "00:00")}),
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 150, 50, 200, 50, 5, 1.0, 3000, ${agentId}, ${c1}, ${t(0, "10:00")}),
        ('openai', 'gpt-a', 'standard', 'conversation', 'error', 25, 5, 30, 0, 0, 0.25, 300, ${agentId}, ${c1}, ${t(1, "10:00")}),
        ('anthropic', 'claude-b', 'advanced', 'service', 'ok', 40, 10, 50, 0, 0, 0.1, 2000, ${agentId}, ${c2}, ${t(1, "11:00")}),
        ('openai', 'embed-c', 'fast', 'embedding', 'ok', 500, 0, 500, 0, 0, 0.01, 90, ${agentId}, ${c2}, ${t(1, "12:00")}),
        ('openai', 'gpt-a', 'standard', 'conversation', 'aborted', 30, 10, 40, 0, 0, 0.05, 200, ${agentId}, ${c3}, ${t(1, "13:00")}),
        -- previous window, agent A (its start is inside, the instant before it is not)
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 100, 0, 100, 40, 0, 2.0, 4000, ${agentId}, ${cp}, ${t(-1, "12:00")}),
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 100, 0, 100, 0, 0, 0.5, 2000, ${agentId}, ${cp}, ${t(-2, "00:00")}),
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 100, 0, 100, 0, 0, 9.0, 9000, ${agentId}, ${cp}, ${t(-3, "12:00")}),
        -- current window, agent B
        ('openai', 'gpt-a', 'standard', 'conversation', 'ok', 8, 2, 10, 0, 0, 3.0, 500, ${b.id}, ${cb}, ${t(0, "12:00")})`;

    await queryClient`
      INSERT INTO conversations (conversation_id, instance_id, channel, user_identifier, message_count, created_at, last_message_at)
      VALUES (${c1}, ${AGENT}, 'web', 'u1', 4, ${t(0, "00:00")}, ${t(0, "10:30")}),
             (${c2}, ${AGENT}, 'whatsapp', 'u2', 2, ${t(1, "11:00")}, ${t(1, "11:01")}),
             (${c3}, ${AGENT}, NULL, 'u1', 2, ${t(1, "13:00")}, ${t(1, "13:00")}),
             (${cp}, ${AGENT}, 'web', 'u3', 6, ${t(-1, "12:00")}, ${t(-1, "12:00")})`;

    // Tool calls with a duration and a result, as the agent loop persists them.
    const steps = (...calls: [string, number, boolean][]) =>
      JSON.stringify([
        {
          stepType: "tool-result",
          toolCalls: calls.map(([toolName, durationMs], i) => ({ toolCallId: `t${i}`, toolName, args: {}, durationMs })),
          toolResults: calls.map(([, , ok], i) => ({ toolCallId: `t${i}`, result: ok ? { ok: 1 } : { error: "x" } })),
        },
        { stepType: "initial", text: "done" },
      ]);
    await queryClient`
      INSERT INTO conversation_messages (conversation_id, role, content, steps, created_at)
      VALUES (${c1}, 'user', 'q', NULL, ${t(0, "10:00")}),
             (${c1}, 'assistant', 'a', ${steps(["crm__lookup", 100, true])}::jsonb, ${t(0, "10:00")}::timestamptz + interval '5 seconds'),
             (${c1}, 'user', 'q', NULL, ${t(0, "10:30")}),
             (${c1}, 'assistant', 'a', ${steps(["crm__lookup", 300, true], ["calendar__book", 900, false])}::jsonb, ${t(0, "10:30")}::timestamptz + interval '5 seconds'),
             (${c2}, 'user', 'q', NULL, ${t(1, "11:00")}),
             (${c2}, 'assistant', 'a', ${steps()}::jsonb, ${t(1, "11:01")})`;
    await queryClient`
      INSERT INTO conversation_messages (conversation_id, role, content, created_at)
      SELECT ${cp}, 'user', 'q', ${t(-1, "12:00")}::timestamptz FROM generate_series(1, 6)`;

    await queryClient`
      INSERT INTO pipeline_traces (conversation_id, agent_id, channel, total_ms, ttfb_ms, context_prep_ms,
                                   tool_building_ms, llm_call_ms, created_at)
      VALUES (${c1}, ${agentId}, 'web', 1000, 100, 10, 5, 800, ${t(0, "00:00")}),
             (${c1}, ${agentId}, 'web', 3000, 300, 30, 15, 2500, ${t(0, "10:00")}),
             (${c2}, ${agentId}, 'web', 2000, NULL, 20, 10, 1500, ${t(1, "10:00")}),
             (${cp}, ${agentId}, 'web', 5000, 500, 50, 25, 4000, ${t(-1, "12:00")})`;

    const assistant = await queryClient<{ id: string }[]>`
      SELECT id FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"} AND role = 'assistant'`;
    await recordToolCallEvents(assistant.map((m) => m.id));
    await rollUp();
  });

  afterAll(teardown);

  it("composes the overview from the window's calls and conversations, and the window before", async () => {
    const { overview } = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));

    expect(overview).toEqual({
      totalCost: expect.closeTo(1.91, 6),
      totalTokens: 920,
      promptTokens: 825,
      completionTokens: 95,
      cachedInputTokens: 60,
      cacheCreationInputTokens: 5,
      totalConversations: 3,
      // Messages count in the hour they were sent: c1's four and c2's two (c3 has none stored).
      totalMessages: 6,
      uniqueUsers: 2,
      avgCostPerConversation: expect.closeTo(1.91 / 3, 6),
      // Answered model calls only: 1000, 3000 and 2000 ms.
      avgResponseTime: 2000,
      trends: {
        cost: expect.closeTo(((1.91 - 2.5) / 2.5) * 100, 4),
        conversations: 200,
        messages: 0,
        responseTime: expect.closeTo(((2000 - 3000) / 3000) * 100, 4),
      },
      previousPeriod: {
        totalCost: expect.closeTo(2.5, 6),
        totalConversations: 1,
        totalMessages: 6,
        avgResponseTime: 3000,
        promptTokens: 200,
        cachedInputTokens: 40,
      },
    });
  });

  it("splits the window by day, and the previous window's cost by day from its start", async () => {
    const data = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));

    expect(data.dailyTrend).toEqual([
      { date: dateOf(0), cost: expect.closeTo(1.5, 6), tokens: 300, promptTokens: 230, cachedInputTokens: 60, conversations: 1, messages: 4 },
      { date: dateOf(1), cost: expect.closeTo(0.41, 6), tokens: 620, promptTokens: 595, cachedInputTokens: 0, conversations: 2, messages: 2 },
    ]);
    // The same conversations by channel; c3 has none and is counted as web, as in the channel breakdown.
    expect(data.dailyChannels).toEqual([
      { date: dateOf(0), channel: "web", conversations: 1 },
      { date: dateOf(1), channel: "web", conversations: 1 },
      { date: dateOf(1), channel: "whatsapp", conversations: 1 },
    ]);
    // The window is 48 hours ending on a boundary (the end is exclusive), so the previous one starts at
    // 00:00 of day -2 and the days it holds are offsets 0 and 1 from that day.
    expect(data.previousDailyCost).toEqual([
      { dayOffset: 0, cost: expect.closeTo(0.5, 6) },
      { dayOffset: 1, cost: expect.closeTo(2.0, 6) },
    ]);
  });

  it("breaks spend down by model and by tier, the embedder in the first only", async () => {
    const data = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));

    expect(data.modelDistribution).toEqual([
      { provider: "openai", model: "gpt-a", callType: "conversation", calls: 2, tokens: 370, cost: expect.closeTo(1.8, 6), avgDuration: 2000 },
      { provider: "anthropic", model: "claude-b", callType: "service", calls: 1, tokens: 50, cost: expect.closeTo(0.1, 6), avgDuration: 2000 },
      { provider: "openai", model: "embed-c", callType: "embedding", calls: 1, tokens: 500, cost: expect.closeTo(0.01, 6), avgDuration: 90 },
    ]);
    expect(data.tierDistribution).toEqual([
      { tier: "standard", calls: 2, tokens: 370, cost: expect.closeTo(1.8, 6) },
      { tier: "advanced", calls: 1, tokens: 50, cost: expect.closeTo(0.1, 6) },
    ]);
  });

  it("counts people's messages by weekday and hour, conversations by channel, and tool calls by name", async () => {
    const data = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));

    const nonEmpty = data.hourlyDistribution.filter((cell) => cell.count > 0);
    expect(nonEmpty).toEqual(
      [
        { weekday: weekdayOf(0), hour: 10, count: 2 },
        { weekday: weekdayOf(1), hour: 11, count: 1 },
      ].sort((a, b) => a.weekday * 24 + a.hour - (b.weekday * 24 + b.hour)),
    );
    expect(data.channelDistribution).toEqual([
      { channel: "web", conversations: 2, messages: 4 },
      { channel: "whatsapp", conversations: 1, messages: 2 },
    ]);
    expect(data.toolUsage).toEqual([
      { tool: "crm__lookup", count: 2 },
      { tool: "calendar__book", count: 1 },
    ]);
  });

  it("compares the organization's agents by spend", async () => {
    const data = await getAnalytics(scope, RANGE, undefined, true);

    expect(data.instanceComparison).toEqual([
      // B has a call and no conversation started.
      { instanceId: OTHER, name: "Agent B", conversations: 0, cost: expect.closeTo(3.0, 6), tokens: 10 },
      // Conversations started in the window: c1, c2 and c3.
      { instanceId: AGENT, name: "Agent A", conversations: 3, cost: expect.closeTo(1.91, 6), tokens: 920 },
    ]);
  });

  it("reads response times overall, by day, by phase and by tool, and the window before", async () => {
    const latency = await getLatencyAnalytics(scope, RANGE, AGENT);

    // Percentiles come from the latency histogram: within one bucket of the exact 2000 / 2900 / 2980.
    expect(latency.overview).toEqual({
      p50: expect.any(Number), p95: expect.any(Number), p99: expect.any(Number), avgTotal: 2000, avgTtfb: 200, sampleCount: 3,
    });
    nearBucket(latency.overview.p50, 2000);
    nearBucket(latency.overview.p95, 2900);
    nearBucket(latency.overview.p99, 2980);
    expect(latency.previousOverview).toEqual({
      p50: expect.any(Number), p95: expect.any(Number), p99: expect.any(Number), avgTotal: 5000, avgTtfb: 500, sampleCount: 1,
    });
    nearBucket(latency.previousOverview.p50, 5000);
    expect(latency.dailyLatency.map(({ date, turns }) => ({ date, turns }))).toEqual([
      { date: dateOf(0), turns: 2 },
      { date: dateOf(1), turns: 1 },
    ]);
    // Day 0 holds a 1000 ms and a 3000 ms turn: exact p50 interpolates to 2000, the histogram can only say it lies between them.
    expect(latency.dailyLatency[0]!.p50).toBeGreaterThanOrEqual(1000);
    expect(latency.dailyLatency[0]!.p50).toBeLessThanOrEqual(3000);
    nearBucket(latency.dailyLatency[0]!.p95, 2900);
    nearBucket(latency.dailyLatency[1]!.p99, 2000);
    expect(latency.phaseBreakdown).toEqual([
      { date: dateOf(0), contextPrep: 20, toolBuilding: 10, llmCall: 1650 },
      { date: dateOf(1), contextPrep: 20, toolBuilding: 10, llmCall: 1500 },
    ]);
    const timing = (rows: typeof latency.slowestTools) => rows.map((r) => ({ ...r, p95: undefined }));
    expect(timing(latency.slowestTools)).toEqual([
      { tool: "calendar__book", avgDurationMs: 900, callCount: 1, p95: undefined, successRate: 0 },
      { tool: "crm__lookup", avgDurationMs: 200, callCount: 2, p95: undefined, successRate: 1 },
    ]);
    expect(timing(latency.toolTimings)).toEqual([
      { tool: "crm__lookup", avgDurationMs: 200, callCount: 2, p95: undefined, successRate: 1 },
      { tool: "calendar__book", avgDurationMs: 900, callCount: 1, p95: undefined, successRate: 0 },
    ]);
    nearBucket(latency.toolTimings[0]!.p95, 290);
    nearBucket(latency.toolTimings[1]!.p95, 900);
  });

  it("keeps another organization's conversations and turns out of the daily splits", async () => {
    // Organization-wide, so only the scope keeps the foreign rollups of day 0 out.
    const [data, latency] = await Promise.all([getAnalytics(scope, RANGE), getLatencyAnalytics(scope, RANGE)]);

    expect(data.dailyChannels).toEqual([
      { date: dateOf(0), channel: "web", conversations: 1 },
      { date: dateOf(1), channel: "web", conversations: 1 },
      { date: dateOf(1), channel: "whatsapp", conversations: 1 },
    ]);
    expect(latency.dailyLatency.map(({ date, turns }) => ({ date, turns }))).toEqual([
      { date: dateOf(0), turns: 2 },
      { date: dateOf(1), turns: 1 },
    ]);
    // The foreign agent's own rollups exist, so the equality above is the scope's doing.
    const [{ n }] = await queryClient<{ n: number }[]>`
      SELECT count(*)::int AS n FROM analytics_hourly_turns WHERE agent_id = ${foreignId}`;
    expect(n).toBe(1);
  });

  it("snaps the window to whole UTC hours, the hour of an end inside one included", async () => {
    // 10:20 to 10:40 reads the whole 10:00 hour of day 0: c1's two user messages and the 3000 ms turn.
    const range = { from: new Date(t(0, "10:20")), to: new Date(t(0, "10:40")) };
    const [data, latency] = await Promise.all([getAnalytics(scope, range, asInstanceSlug(AGENT)), getLatencyAnalytics(scope, range, AGENT)]);

    expect(data.hourlyDistribution.filter((cell) => cell.count > 0)).toEqual([{ weekday: weekdayOf(0), hour: 10, count: 2 }]);
    expect(data.overview.totalCost).toBeCloseTo(1.0, 6);
    expect(latency.overview).toEqual(expect.objectContaining({ sampleCount: 1, avgTotal: 3000 }));
  });

  it("still shows a window after the raw rows are gone, which is how retention treats them", async () => {
    const before = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));
    const latencyBefore = await getLatencyAnalytics(scope, RANGE, AGENT);

    await queryClient`DELETE FROM tool_call_events WHERE agent_id = ${agentId}`;
    await queryClient`DELETE FROM pipeline_traces WHERE agent_id = ${agentId}`;
    await queryClient`DELETE FROM ai_logs WHERE agent_id = ${agentId}`;
    await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;

    const after = await getAnalytics(scope, RANGE, asInstanceSlug(AGENT));
    // Everything but the unique users, which read `conversations` and stay within its retention.
    expect({ ...after, overview: { ...after.overview, uniqueUsers: 0 } }).toEqual({
      ...before,
      overview: { ...before.overview, uniqueUsers: 0 },
    });
    expect(after.overview.uniqueUsers).toBe(0);
    expect(after.overview.totalCost).toBeCloseTo(1.91, 6);
    expect(after.toolUsage).toEqual(before.toolUsage);
    expect(await getLatencyAnalytics(scope, RANGE, AGENT)).toEqual(latencyBefore);
  });

  it("counts a call the turn never ran as not successful and leaves unknown outcomes out of the rate", async () => {
    const hour = new Date(t(0, "14:00")).toISOString();
    await queryClient`
      INSERT INTO analytics_hourly_tools (agent_id, hour_start, tool, outcome, calls)
      VALUES (${agentId}, ${hour}::timestamptz, 'ratio__tool', 'ok', 2),
             (${agentId}, ${hour}::timestamptz, 'ratio__tool', 'error', 1),
             (${agentId}, ${hour}::timestamptz, 'ratio__tool', 'not_run', 1),
             (${agentId}, ${hour}::timestamptz, 'ratio__tool', 'unknown', 6)`;
    try {
      const latency = await getLatencyAnalytics(scope, RANGE, AGENT);
      expect(latency.toolTimings.find((r) => r.tool === "ratio__tool")?.successRate).toBe(0.5);
    } finally {
      await queryClient`DELETE FROM analytics_hourly_tools WHERE agent_id = ${agentId} AND tool = 'ratio__tool'`;
    }
  });
});
