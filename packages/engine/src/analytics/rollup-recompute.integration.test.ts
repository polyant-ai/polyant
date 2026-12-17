// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `recomputeHours` rebuilds the hourly rollups from raw data, and summing them
 * over a window gives what the dashboard's own queries return for that window.
 *
 * The fixture has what makes the two disagree when one is wrong: two agents, a
 * web chat, an OpenAI-API and an empty-channel conversation (both "web"), Slack
 * and WhatsApp; answered, failed and preempted calls, embedder calls, rows on the
 * exact hour boundary; traces with missing and zero timings; tool calls that
 * failed, never ran, have no result or no timing; a call that started in the hour
 * before its message was saved; and ai_logs rows with no agent (which no rollup
 * can hold).
 *
 * Hours sit in the current month, which the migration has partitions for, so the
 * recompute here runs no partition DDL; partitions.integration covers the months
 * a recompute has to create. Self-skips without a migrated database.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockAnalyticsPartitions, resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { orgScope, type TenantScope } from "../authz/scope-filter.js";
import { getAnalytics } from "./analytics.store.js";
import { getLatencySummary } from "./latency.store.js";
import { LATENCY_BUCKET_COUNT, bucketIndex, percentileFromBuckets } from "./latency-histogram.js";
import { recordToolCallEvents } from "./tool-call-events.store.js";
import { recomputeHours, utcDayHours } from "./rollup-recompute.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
// These files delete agents while another may run partition DDL: see lockAnalyticsPartitions.
const releasePartitionsLock = await lockAnalyticsPartitions("shared");
afterAll(releasePartitionsLock);
const MARKER = `itest-rollup-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const HOUR = 3_600_000;
// Two UTC days, the 12th and 13th of the current month, and a day of the next one: months the
// migration has partitions for, so no recompute here runs partition DDL (partitions.integration does).
const MONTH0 = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
const D1 = Date.UTC(MONTH0.getUTCFullYear(), MONTH0.getUTCMonth(), 12);
const NEXT_MONTH_DAY3 = Date.UTC(MONTH0.getUTCFullYear(), MONTH0.getUTCMonth() + 1, 3);
const at = (hour: number, minute = 0, second = 0) => new Date(D1 + hour * HOUR + minute * 60_000 + second * 1000);
const RANGE = { from: new Date(D1), to: new Date(D1 + 48 * HOUR - 1) };
const ALL_HOURS = [...utcDayHours(new Date(D1)), ...utcDayHours(new Date(D1 + 24 * HOUR))];

let scope: TenantScope;
let workspaceId: string;
let A: { slug: string; id: string };
let B: { slug: string; id: string };

// A deterministic generator: the same fixture on every run.
let seed = 20260312;
const rand = (n: number) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % n;
};

async function newAgent(label: string) {
  const slug = `${MARKER}-${label}`;
  const [row] = await queryClient<{ id: string }[]>`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${label}, ${workspaceId}) RETURNING id`;
  return { slug, id: row!.id };
}

// ── Fixture ──────────────────────────────────────────────────────────

interface Call { name: string; dur?: number; result?: "ok" | "error" | "notRun" | "none"; startedAt?: Date }
const stepsOf = (calls: Call[]) => [
  {
    index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 5,
    toolCalls: calls.map((c, i) => ({
      toolCallId: `t${i}`, toolName: c.name, args: {},
      ...(c.startedAt ? { startedAt: c.startedAt.toISOString() } : {}),
      ...(c.dur !== undefined ? { durationMs: c.dur } : {}),
    })),
    toolResults: calls.flatMap((c, i) =>
      c.result === "none" ? [] : [{
        toolCallId: `t${i}`,
        result: c.result === "error" ? { error: "x" } : c.result === "notRun" ? { error: "off", notRun: true } : { ok: 1 },
      }]),
  },
  { index: 1, stepType: "continue", text: "done", finishReason: "stop", durationMs: 5, toolCalls: [] },
];

interface Msg { role: "user" | "assistant"; at: Date; calls?: Call[] }
interface Conv { id: string; agent: { slug: string; id: string }; channel: string | null; createdAt: Date; msgs: Msg[] }

function buildConversations(): Conv[] {
  const u = (t: Date): Msg => ({ role: "user", at: t });
  const a = (t: Date, calls?: Call[]): Msg => ({ role: "assistant", at: t, ...(calls ? { calls } : {}) });
  return [
    { id: `${MARKER}-c1`, agent: A, channel: "web", createdAt: at(10, 15), msgs: [
      u(at(10, 15)),
      a(at(10, 15, 20), [{ name: "crm:find", dur: 120, result: "ok" }, { name: "crm:note", dur: 30, result: "error" }]),
      u(at(10, 50)),
      // The call started in the hour before the message was saved.
      a(at(11, 0, 4), [{ name: "crm:find", dur: 80, result: "ok", startedAt: at(10, 59, 58) }, { name: "x:off", result: "notRun" }]),
      u(at(11, 5)),
      a(at(11, 6), [{ name: "crm:find", result: "none" }, { name: "kb:search", dur: 2500, result: "ok" }]),
    ] },
    { id: `${MARKER}-c2`, agent: A, channel: "openai-api", createdAt: at(10, 45), msgs: [
      u(at(10, 45)), a(at(10, 45, 9), [{ name: "kb:search", dur: 310, result: "ok" }]), u(at(14, 0)), a(at(14, 0, 30)),
    ] },
    { id: `${MARKER}-c3`, agent: A, channel: "whatsapp", createdAt: at(26, 5), msgs: [
      u(at(26, 5)), a(at(26, 5, 40), [{ name: "crm:note", dur: 45, result: "ok" }]), u(at(27, 0)), a(at(27, 1)),
    ] },
    { id: `${MARKER}-c4`, agent: B, channel: "slack", createdAt: at(10, 20), msgs: [
      u(at(10, 20)), a(at(10, 21), [{ name: "crm:find", dur: 9000, result: "ok" }, { name: "crm:find", dur: 10, result: "ok" }]), u(at(12, 30)), a(at(12, 31)),
    ] },
    { id: `${MARKER}-c5`, agent: B, channel: "", createdAt: at(47, 30), msgs: [
      u(at(47, 30)), a(at(47, 31), [{ name: "kb:search", dur: 700, result: "error" }]),
    ] },
    { id: `${MARKER}-c6`, agent: B, channel: null, createdAt: at(0, 0), msgs: [u(at(0, 0)), a(at(0, 0, 1))] },
  ];
}

interface AiLog {
  agent: string | null; at: Date; provider: string; model: string; tier: string; call_type: string; outcome: string;
  dur: number; cost: number; prompt: number; completion: number; cached: number; created: number;
}

function buildAiLogs(): AiLog[] {
  const rows: AiLog[] = [];
  const shapes = [
    { provider: "openai", model: "gpt-test", tier: "standard", call_type: "conversation" },
    { provider: "openai", model: "gpt-mini", tier: "fast", call_type: "service" },
    { provider: "openai", model: "embed-test", tier: "fast", call_type: "embedding" },
    { provider: "anthropic", model: "claude-test", tier: "pro", call_type: "conversation" },
  ];
  for (let h = 0; h < 48; h++) {
    for (const agent of [A.id, B.id]) {
      for (let k = 0; k < 2 + rand(2); k++) {
        const shape = shapes[rand(shapes.length)]!;
        const prompt = 100 + rand(5000);
        const completion = rand(800);
        const outcome = shape.call_type === "embedding" ? "ok" : (["ok", "ok", "ok", "error", "aborted"] as const)[rand(5)]!;
        rows.push({
          agent, ...shape, outcome, at: at(h, k === 0 ? 0 : rand(60), rand(60)), dur: 50 + rand(9000),
          cost: (1 + rand(900)) * 0.000123, prompt, completion, cached: rand(prompt), created: rand(300),
        });
      }
    }
  }
  // Calls no rollup can hold: no agent.
  rows.push({ agent: null, ...shapes[0]!, outcome: "ok", at: at(5, 5), dur: 100, cost: 0.5, prompt: 10, completion: 5, cached: 0, created: 0 });
  rows.push({ agent: null, ...shapes[3]!, outcome: "error", at: at(30, 5), dur: 100, cost: 0.25, prompt: 10, completion: 5, cached: 0, created: 0 });
  return rows;
}

interface Trace {
  agent: string; at: Date; total: number; ttfb: number | null; ctx: number | null; tools: number | null; llm: number | null;
}

function buildTraces(): Trace[] {
  const rows: Trace[] = [];
  for (let h = 0; h < 48; h++) {
    for (const agent of [A.id, B.id]) {
      for (let k = 0; k < rand(4); k++) {
        const nullable = (max: number) => (rand(3) === 0 ? null : rand(5) === 0 ? 0 : rand(max));
        rows.push({
          agent, at: at(h, rand(60), rand(60)), total: 20 + rand(rand(2) === 0 ? 1500 : 40000),
          ttfb: nullable(2000), ctx: nullable(200), tools: nullable(100), llm: nullable(30000),
        });
      }
    }
  }
  return rows;
}

let CONVS: Conv[];
let AI_LOGS: AiLog[];
let TRACES: Trace[];

async function insertFixture(): Promise<void> {
  CONVS = buildConversations();
  AI_LOGS = buildAiLogs();
  TRACES = buildTraces();

  for (const c of CONVS) {
    await queryClient`
      INSERT INTO conversations (conversation_id, instance_id, channel, created_at)
      VALUES (${c.id}, ${c.agent.slug}, ${c.channel}, ${c.createdAt.toISOString()}::timestamptz)`;
    for (const m of c.msgs) {
      await queryClient`
        INSERT INTO conversation_messages (conversation_id, role, content, steps, created_at)
        VALUES (${c.id}, ${m.role}, 'x', ${m.calls ? JSON.stringify(stepsOf(m.calls)) : null}::jsonb, ${m.at.toISOString()}::timestamptz)`;
    }
    // The counters appendMessages keeps, as the dashboard reads them.
    await queryClient`
      UPDATE conversations SET
        message_count = ${c.msgs.length},
        user_message_count = ${c.msgs.filter((m) => m.role === "user").length},
        last_message_at = ${new Date(Math.max(...c.msgs.map((m) => m.at.getTime()))).toISOString()}::timestamptz
      WHERE conversation_id = ${c.id}`;
  }

  await queryClient`
    INSERT INTO ai_logs (agent_id, created_at, provider, model, tier, call_type, outcome, duration_ms,
                         estimated_cost_usd, prompt_tokens, completion_tokens, total_tokens, cached_input_tokens, cache_creation_input_tokens)
    SELECT r.agent::uuid, r.at::timestamptz, r.provider, CASE WHEN r.agent IS NULL THEN ${MARKER + "-noagent"} ELSE r.model END,
           r.tier, r.call_type, r.outcome, r.dur, r.cost, r.prompt, r.completion, r.prompt + r.completion, r.cached, r.created
    FROM jsonb_to_recordset(${JSON.stringify(AI_LOGS.map((r) => ({ ...r, at: r.at.toISOString() })))}::jsonb)
      AS r(agent text, at text, provider text, model text, tier text, call_type text, outcome text, dur int, cost float8,
           prompt int, completion int, cached int, created int)`;

  await queryClient`
    INSERT INTO pipeline_traces (conversation_id, agent_id, channel, created_at, total_ms, ttfb_ms, context_prep_ms, tool_building_ms, llm_call_ms)
    SELECT ${MARKER + "-trace"}, r.agent::uuid, 'web', r.at::timestamptz, r.total, r.ttfb, r.ctx, r.tools, r.llm
    FROM jsonb_to_recordset(${JSON.stringify(TRACES.map((r) => ({ ...r, at: r.at.toISOString() })))}::jsonb)
      AS r(agent text, at text, total int, ttfb int, ctx int, tools int, llm int)`;

  const messages = await queryClient<{ id: string }[]>`
    SELECT id FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"} AND role = 'assistant'`;
  await recordToolCallEvents(messages.map((m) => m.id));
}

async function cleanup(): Promise<void> {
  const like = `${MARKER}%`;
  await queryClient`DELETE FROM analytics_hourly_turns WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM analytics_hourly_calls WHERE model = ${MARKER + "-unowned"}`;
  await queryClient`DELETE FROM ai_logs WHERE model = ${MARKER + "-unowned"}`;
  await queryClient`DELETE FROM analytics_hourly_calls WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM analytics_hourly_channels WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM analytics_hourly_tools WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM tool_call_events WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM pipeline_traces WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  await queryClient`DELETE FROM ai_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like}) OR model = ${MARKER + "-noagent"}`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM agent_identities WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM freed_agent_slugs WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${like}`;
}

// ── Reading the rollups, independently of the code under test ────────

type Row = Record<string, unknown>;
const rollupRows = (table: string, agentIds = [A.id, B.id]) =>
  queryClient<Row[]>`
    SELECT * FROM ${queryClient(table)} WHERE agent_id = ANY(${agentIds}::uuid[])
    ORDER BY agent_id, hour_start, 3, 4, 5, 6`.then((rows) => rows.map(({ updated_at: _u, ...rest }) => rest));

async function snapshot(): Promise<Record<string, Row[]>> {
  return {
    turns: await rollupRows("analytics_hourly_turns"),
    calls: await rollupRows("analytics_hourly_calls"),
    channels: await rollupRows("analytics_hourly_channels"),
    tools: await rollupRows("analytics_hourly_tools"),
  };
}

const num = (v: unknown) => Number(v);

describe.skipIf(!DB_AVAILABLE)("hourly rollups (integration)", () => {
  beforeAll(async () => {
    await cleanup();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'ru', false) RETURNING id`;
    const [ws] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${MARKER}, 'ru', false) RETURNING id`;
    workspaceId = ws!.id;
    scope = orgScope(org!.id);
    A = await newAgent("a");
    B = await newAgent("b");
    await insertFixture();
    await recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] });
  });

  afterAll(cleanup);

  describe("summed over the window, the rollups equal the dashboard's queries", () => {
    it("matches the overview's cost, tokens, answered calls and response time", async () => {
      const data = await getAnalytics(scope, RANGE);
      const [r] = await queryClient<Row[]>`
        SELECT sum(cost)::float8 AS cost, sum(total_tokens)::float8 AS tokens, sum(prompt_tokens)::float8 AS prompt,
               sum(completion_tokens)::float8 AS completion, sum(cached_input_tokens)::float8 AS cached,
               sum(cache_creation_input_tokens)::float8 AS created,
               (sum(answered) FILTER (WHERE call_type <> 'embedding'))::float8 AS calls,
               (sum(answered_dur_sum_ms) FILTER (WHERE call_type <> 'embedding'))::float8 AS dur
        FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      const o = data.overview;
      expect(num(r!.cost)).toBeCloseTo(o.totalCost, 6);
      expect(num(r!.tokens)).toBe(o.totalTokens);
      expect(num(r!.prompt)).toBe(o.promptTokens);
      expect(num(r!.completion)).toBe(o.completionTokens);
      expect(num(r!.cached)).toBe(o.cachedInputTokens);
      expect(num(r!.created)).toBe(o.cacheCreationInputTokens);
      expect(num(r!.dur) / num(r!.calls)).toBeCloseTo(o.avgResponseTime, 6);
    });

    it("matches the models and tiers", async () => {
      const data = await getAnalytics(scope, RANGE);
      const models = await queryClient<Row[]>`
        SELECT provider, model, call_type, sum(answered)::float8 AS calls, sum(total_tokens)::float8 AS tokens,
               sum(cost)::float8 AS cost, COALESCE(sum(answered_dur_sum_ms)::float8 / NULLIF(sum(answered), 0), 0) AS avg_duration
        FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])
        GROUP BY provider, model, call_type`;
      expect(data.modelDistribution).toHaveLength(models.length);
      for (const m of data.modelDistribution) {
        const mine = models.find((x) => x.provider === m.provider && x.model === m.model && x.call_type === m.callType)!;
        expect(num(mine.calls)).toBe(m.calls);
        expect(num(mine.tokens)).toBe(m.tokens);
        expect(num(mine.cost)).toBeCloseTo(m.cost, 6);
        expect(num(mine.avg_duration)).toBeCloseTo(m.avgDuration, 6);
      }

      const tiers = await queryClient<Row[]>`
        SELECT tier, (sum(answered) FILTER (WHERE call_type <> 'embedding'))::float8 AS calls,
               (sum(total_tokens) FILTER (WHERE call_type <> 'embedding'))::float8 AS tokens,
               (sum(cost) FILTER (WHERE call_type <> 'embedding'))::float8 AS cost,
               (sum(rows) FILTER (WHERE call_type <> 'embedding'))::int AS model_rows
        FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])
        GROUP BY tier HAVING sum(rows) FILTER (WHERE call_type <> 'embedding') > 0`;
      expect(data.tierDistribution).toHaveLength(tiers.length);
      for (const t of data.tierDistribution) {
        const mine = tiers.find((x) => x.tier === t.tier)!;
        expect(num(mine.calls)).toBe(t.calls);
        expect(num(mine.tokens)).toBe(t.tokens);
        expect(num(mine.cost)).toBeCloseTo(t.cost, 6);
      }
    });

    it("matches the daily cost and tokens and the conversations started per day and channel", async () => {
      const data = await getAnalytics(scope, RANGE);
      const days = await queryClient<Row[]>`
        SELECT DATE(hour_start)::text AS date, sum(cost)::float8 AS cost, sum(total_tokens)::float8 AS tokens,
               sum(prompt_tokens)::float8 AS prompt, sum(cached_input_tokens)::float8 AS cached
        FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[]) GROUP BY 1`;
      const convDays = await queryClient<Row[]>`
        SELECT DATE(hour_start)::text AS date, sum(conversations_started)::float8 AS conversations
        FROM analytics_hourly_channels WHERE agent_id = ANY(${[A.id, B.id]}::uuid[]) GROUP BY 1`;
      expect(data.dailyTrend.length).toBeGreaterThan(0);
      for (const d of data.dailyTrend) {
        const ai = days.find((x) => x.date === d.date);
        expect(num(ai?.cost ?? 0)).toBeCloseTo(d.cost, 6);
        expect(num(ai?.tokens ?? 0)).toBe(d.tokens);
        expect(num(ai?.prompt ?? 0)).toBe(d.promptTokens);
        expect(num(ai?.cached ?? 0)).toBe(d.cachedInputTokens);
        expect(num(convDays.find((x) => x.date === d.date)?.conversations ?? 0)).toBe(d.conversations);
      }

      const channels = await queryClient<Row[]>`
        SELECT channel, sum(conversations_started)::float8 AS conversations
        FROM analytics_hourly_channels WHERE agent_id = ANY(${[A.id, B.id]}::uuid[]) GROUP BY 1 HAVING sum(conversations_started) > 0`;
      expect(data.channelDistribution.map((c) => [c.channel, c.conversations]).sort()).toEqual(
        channels.map((c) => [c.channel, num(c.conversations)]).sort(),
      );
      // "openai-api", "" and NULL all read as the web chat.
      expect(channels.map((c) => c.channel).sort()).toEqual(["slack", "web", "whatsapp"]);
    });

    it("matches the weekday-and-hour grid of the messages people sent", async () => {
      const data = await getAnalytics(scope, RANGE);
      const grid = await queryClient<Row[]>`
        SELECT (EXTRACT(ISODOW FROM hour_start)::int - 1) AS weekday, EXTRACT(HOUR FROM hour_start)::int AS hour,
               sum(user_messages)::float8 AS count
        FROM analytics_hourly_channels WHERE agent_id = ANY(${[A.id, B.id]}::uuid[]) GROUP BY 1, 2`;
      const total = data.hourlyDistribution.reduce((s, c) => s + c.count, 0);
      expect(total).toBe(CONVS.flatMap((c) => c.msgs).filter((m) => m.role === "user").length);
      for (const cell of data.hourlyDistribution) {
        const mine = grid.find((g) => g.weekday === cell.weekday && g.hour === cell.hour);
        expect(num(mine?.count ?? 0)).toBe(cell.count);
      }
    });

    it("matches the tool usage counts, and counts the calls the fixture holds", async () => {
      const data = await getAnalytics(scope, RANGE);
      const tools = await queryClient<Row[]>`
        SELECT tool, sum(calls)::float8 AS calls FROM analytics_hourly_tools
        WHERE agent_id = ANY(${[A.id, B.id]}::uuid[]) GROUP BY tool`;
      expect(data.toolUsage.map((t) => [t.tool, t.count]).sort()).toEqual(tools.map((t) => [t.tool, num(t.calls)]).sort());
      const fixtureCalls = CONVS.flatMap((c) => c.msgs).flatMap((m) => m.calls ?? []);
      expect(data.toolUsage.reduce((s, t) => s + t.count, 0)).toBe(fixtureCalls.length);
    });

    it("matches the latency averages, the daily phases and (within a bucket) the percentiles", async () => {
      const latency = await getLatencySummary(scope, RANGE);
      const ids = [A.id, B.id];
      const [t] = await queryClient<Row[]>`
        SELECT sum(lat_count)::float8 AS n, sum(lat_sum_ms)::float8 AS sum, sum(ttfb_count)::float8 AS ttfb_n,
               sum(ttfb_sum_ms)::float8 AS ttfb_sum FROM analytics_hourly_turns WHERE agent_id = ANY(${ids}::uuid[])`;
      expect(num(t!.n)).toBe(latency.overview.sampleCount);
      expect(num(t!.sum) / num(t!.n)).toBeCloseTo(latency.overview.avgTotal, 6);
      expect(num(t!.ttfb_sum) / num(t!.ttfb_n)).toBeCloseTo(latency.overview.avgTtfb!, 6);

      const days = await queryClient<Row[]>`
        SELECT DATE(hour_start)::text AS date, sum(lat_count)::float8 AS n,
               COALESCE(sum(context_prep_sum_ms)::float8 / NULLIF(sum(context_prep_n), 0), 0) AS ctx,
               COALESCE(sum(tool_building_sum_ms)::float8 / NULLIF(sum(tool_building_n), 0), 0) AS tools,
               COALESCE(sum(llm_call_sum_ms)::float8 / NULLIF(sum(llm_call_n), 0), 0) AS llm
        FROM analytics_hourly_turns WHERE agent_id = ANY(${ids}::uuid[]) GROUP BY 1`;
      expect(latency.phaseBreakdown.length).toBe(days.length);
      for (const p of latency.phaseBreakdown) {
        const mine = days.find((d) => d.date === p.date)!;
        expect(num(mine.ctx)).toBeCloseTo(p.contextPrep, 6);
        expect(num(mine.tools)).toBeCloseTo(p.toolBuilding, 6);
        expect(num(mine.llm)).toBeCloseTo(p.llmCall, 6);
      }
      for (const d of latency.dailyLatency) expect(num(days.find((x) => x.date === d.date)!.n)).toBe(d.turns);

      // Percentiles from the summed buckets land within one bucket of the exact ones.
      const rows = await queryClient<{ lat_buckets: number[]; lat_max_ms: number }[]>`
        SELECT lat_buckets, lat_max_ms FROM analytics_hourly_turns WHERE agent_id = ANY(${ids}::uuid[])`;
      const summed = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
      for (const r of rows) r.lat_buckets.forEach((c, i) => (summed[i]! += c));
      const max = Math.max(...rows.map((r) => r.lat_max_ms));
      for (const [q, exact] of [[0.5, latency.overview.p50], [0.95, latency.overview.p95], [0.99, latency.overview.p99]] as const) {
        expect(Math.abs(bucketIndex(percentileFromBuckets(summed, q, max)) - bucketIndex(exact))).toBeLessThanOrEqual(1);
      }
    });
  });

  describe("what a row holds", () => {
    it("stores dense histograms that agree with the raw timings, and exact sums", async () => {
      const rows = await queryClient<{ ms: number; agent_id: string; turns: number; lat_sum_ms: string; lat_max_ms: number; lat_buckets: number[]; ttfb_count: number }[]>`
        SELECT (extract(epoch FROM hour_start) * 1000)::float8 AS ms, agent_id, turns, lat_sum_ms, lat_max_ms, lat_buckets, ttfb_count
        FROM analytics_hourly_turns WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const mine = TRACES.filter((t) => t.agent === row.agent_id && Math.floor(t.at.getTime() / HOUR) * HOUR === row.ms);
        const expected = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
        for (const t of mine) expected[bucketIndex(t.total)]!++;
        expect(row.lat_buckets).toEqual(expected);
        expect(row.turns).toBe(mine.length);
        expect(num(row.lat_sum_ms)).toBe(mine.reduce((s, t) => s + t.total, 0));
        expect(row.lat_max_ms).toBe(Math.max(...mine.map((t) => t.total)));
        expect(row.ttfb_count).toBe(mine.filter((t) => t.ttfb !== null).length);
      }
    });

    it("keys a tool call to the hour it started in, and counts outcomes and timings per tool", async () => {
      const rows = await queryClient<{ hour_start: Date; tool: string; outcome: string; calls: number; timed_calls: number; dur_sum_ms: string; dur_buckets: number[] }[]>`
        SELECT hour_start, tool, outcome, calls, timed_calls, dur_sum_ms, dur_buckets
        FROM analytics_hourly_tools WHERE agent_id = ${A.id} AND hour_start IN (${at(10).toISOString()}::timestamptz, ${at(11).toISOString()}::timestamptz)
        ORDER BY hour_start, tool, outcome`;
      const find10 = rows.find((r) => r.tool === "crm:find" && new Date(r.hour_start).getTime() === at(10).getTime());
      // c1's first call (120 ms, ok) and the boundary call that started at 10:59:58 (80 ms, ok).
      expect(find10).toMatchObject({ outcome: "ok", calls: 2, timed_calls: 2, dur_sum_ms: "200" });
      const expected = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
      expected[bucketIndex(120)]!++;
      expected[bucketIndex(80)]!++;
      expect(find10!.dur_buckets).toEqual(expected);
      // The same message's x:off call never ran and has no timing; its zero buckets are still dense.
      const off = rows.find((r) => r.tool === "x:off")!;
      expect(off).toMatchObject({ outcome: "not_run", calls: 1, timed_calls: 0, dur_sum_ms: "0" });
      expect(off.dur_buckets).toEqual(new Array(LATENCY_BUCKET_COUNT).fill(0));
    });

    it("counts conversations by their creation hour and messages by their own hour", async () => {
      const [h10] = await queryClient<Row[]>`
        SELECT conversations_started, messages, user_messages FROM analytics_hourly_channels
        WHERE agent_id = ${A.id} AND channel = 'web' AND hour_start = ${at(10).toISOString()}::timestamptz`;
      // c1 and c2 (openai-api) start at 10:xx; messages in that hour: c1 user, assistant, user; c2 user, assistant.
      expect(h10).toEqual({ conversations_started: 2, messages: 5, user_messages: 3 });
    });

    it("leaves ai_logs rows without an agent out of every rollup", async () => {
      const [{ n }] = await queryClient<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_logs WHERE model = ${MARKER + "-noagent"}`;
      expect(n).toBe(2);
      const [tot] = await queryClient<{ rows: number }[]>`
        SELECT sum(rows)::int AS rows FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      expect(tot!.rows).toBe(AI_LOGS.filter((r) => r.agent !== null).length);
    });
  });

  describe("recompute", () => {
    it("is idempotent: a second run leaves identical rows", async () => {
      const before = await snapshot();
      const result = await recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] });
      expect(await snapshot()).toEqual(before);
      expect(result.tables.analytics_hourly_calls.removed).toBe(0);
    });

    it("gives the same rows when two recomputes of the same hours run at once", async () => {
      const before = await snapshot();
      await queryClient`DELETE FROM analytics_hourly_turns WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      await queryClient`DELETE FROM analytics_hourly_calls WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      await queryClient`DELETE FROM analytics_hourly_channels WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      await queryClient`DELETE FROM analytics_hourly_tools WHERE agent_id = ANY(${[A.id, B.id]}::uuid[])`;
      await Promise.all([
        recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] }),
        recomputeHours({ hours: ALL_HOURS.slice(10, 30), agentIds: [A.id] }),
        recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] }),
      ]);
      expect(await snapshot()).toEqual(before);
    });

    it("builds the tools rollup from the steps with the same result as from the events", async () => {
      const fromEvents = await rollupRows("analytics_hourly_tools");
      await recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] }, { toolsFrom: "steps" });
      expect(await rollupRows("analytics_hourly_tools")).toEqual(fromEvents);
    });

    it("recomputes only the pairs it is given", async () => {
      const hour = at(12);
      const change = (id: string) => queryClient`
        UPDATE ai_logs SET estimated_cost_usd = estimated_cost_usd + 100 WHERE agent_id = ${id}
          AND created_at >= ${hour.toISOString()}::timestamptz AND created_at < ${new Date(hour.getTime() + HOUR).toISOString()}::timestamptz`;
      const costOf = async (id: string) => {
        const [r] = await queryClient<{ c: number }[]>`
          SELECT COALESCE(sum(cost), 0)::float8 AS c FROM analytics_hourly_calls WHERE agent_id = ${id} AND hour_start = ${hour.toISOString()}::timestamptz`;
        return r!.c;
      };
      const [a0, b0] = [await costOf(A.id), await costOf(B.id)];
      await change(A.id);
      await change(B.id);

      await recomputeHours({ pairs: [{ agentId: A.id, hour: new Date(hour.getTime() + 20 * 60_000) }] });

      expect(await costOf(A.id)).toBeGreaterThan(a0 + 99);
      expect(await costOf(B.id)).toBeCloseTo(b0, 6);
      await recomputeHours({ hours: [hour], agentIds: [B.id] });
      expect(await costOf(B.id)).toBeGreaterThan(b0 + 99);
    });

    it("reaches every agent with raw rows when no agents are named, for a whole UTC day", async () => {
      // A day only this suite has data in, so recomputing "everyone" touches nobody else's rows.
      const day = new Date(NEXT_MONTH_DAY3);
      await queryClient`
        INSERT INTO ai_logs (agent_id, created_at, provider, model, tier, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, duration_ms)
        VALUES (${A.id}, ${new Date(day.getTime() + 3 * HOUR).toISOString()}::timestamptz, 'openai', 'gpt-test', 'standard', 1, 1, 2, 0.5, 10),
               (${B.id}, ${new Date(day.getTime() + 20 * HOUR).toISOString()}::timestamptz, 'openai', 'gpt-test', 'standard', 1, 1, 2, 0.5, 10)`;
      const result = await recomputeHours({ hours: utcDayHours(day) });
      expect(result.hours).toBe(24);
      expect(result.tables.analytics_hourly_calls.written).toBeGreaterThanOrEqual(2);
      const rows = await queryClient<{ agent_id: string }[]>`
        SELECT agent_id FROM analytics_hourly_calls WHERE hour_start >= ${day.toISOString()}::timestamptz
          AND hour_start < ${new Date(day.getTime() + 24 * HOUR).toISOString()}::timestamptz ORDER BY agent_id`;
      expect(rows.map((r) => r.agent_id).sort()).toEqual([A.id, B.id].sort());
    });

    it("rolls up calls without an agent under a NULL agent, only when no agents are named", async () => {
      const day = new Date(NEXT_MONTH_DAY3 + 2 * 24 * HOUR);
      const hour = new Date(day.getTime() + 7 * HOUR);
      await queryClient`
        INSERT INTO ai_logs (agent_id, created_at, provider, model, tier, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, duration_ms)
        VALUES (NULL, ${new Date(hour.getTime() + 5 * 60_000).toISOString()}::timestamptz, 'openai', ${MARKER + "-unowned"}, 'standard', 1, 1, 2, 0.5, 10),
               (NULL, ${new Date(hour.getTime() + 9 * 60_000).toISOString()}::timestamptz, 'openai', ${MARKER + "-unowned"}, 'standard', 1, 1, 2, 0.25, 30)`;
      const held = async () =>
        queryClient<{ rows: number; cost: number }[]>`
          SELECT rows, cost FROM analytics_hourly_calls WHERE agent_id IS NULL AND model = ${MARKER + "-unowned"}
            AND hour_start = ${hour.toISOString()}::timestamptz`;

      // Naming agents leaves the unowned calls alone.
      await recomputeHours({ hours: [hour], agentIds: [A.id] });
      expect(await held()).toEqual([]);

      // "Every agent" includes them, once, and a second run replaces rather than adds.
      await recomputeHours({ hours: [hour] });
      await recomputeHours({ hours: [hour] });
      expect(await held()).toEqual([{ rows: 2, cost: 0.75 }]);

      // Naming agents does not remove them; recomputing everyone after their rows are gone does.
      await recomputeHours({ hours: [hour], agentIds: [A.id] });
      expect(await held()).toHaveLength(1);
      await queryClient`DELETE FROM ai_logs WHERE model = ${MARKER + "-unowned"}`;
      await recomputeHours({ hours: [hour] });
      expect(await held()).toEqual([]);
    });

    it("removes rollup rows whose raw rows are gone, leaving other hours alone", async () => {
      const hour = at(5);
      const next = at(6);
      const count = async (table: string, h: Date) => {
        const [r] = await queryClient<{ n: number }[]>`
          SELECT count(*)::int AS n FROM ${queryClient(table)} WHERE agent_id = ${A.id} AND hour_start = ${h.toISOString()}::timestamptz`;
        return r!.n;
      };
      // Hour 5 has raw rows of A in ai_logs and (usually) traces: delete them all, keep hour 6.
      const range = (h: Date) => [h.toISOString(), new Date(h.getTime() + HOUR).toISOString()] as const;
      const [from, to] = range(hour);
      expect(await count("analytics_hourly_calls", hour)).toBeGreaterThan(0);
      expect(await count("analytics_hourly_calls", next)).toBeGreaterThan(0);
      await queryClient`DELETE FROM ai_logs WHERE agent_id = ${A.id} AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`;
      await queryClient`DELETE FROM pipeline_traces WHERE agent_id = ${A.id} AND created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`;

      const result = await recomputeHours({ hours: [hour, next], agentIds: [A.id] });

      expect(result.tables.analytics_hourly_calls.removed).toBeGreaterThan(0);
      expect(await count("analytics_hourly_calls", hour)).toBe(0);
      expect(await count("analytics_hourly_turns", hour)).toBe(0);
      expect(await count("analytics_hourly_calls", next)).toBeGreaterThan(0);
    });

    it("does nothing for no hours or no agents", async () => {
      const result = await recomputeHours({ hours: [], agentIds: [A.id] });
      expect(result.hours).toBe(0);
      expect((await recomputeHours({ hours: ALL_HOURS, agentIds: [] })).hours).toBe(0);
    });
  });
});
