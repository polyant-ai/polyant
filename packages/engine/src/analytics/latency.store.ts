// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { analyticsDb } from "../database/client.js";
import { type DateRange, toISO, asRows, historyAgentFilter, previousRange, snapToHours } from "../utils/query-helpers.js";
import { buildOrgScopedAgentFilterFragment, type TenantScope } from "../authz/scope-filter.js";
import { LATENCY_BUCKET_COUNT, LATENCY_BUCKET_UPPER_MS, addBuckets, percentileFromBuckets } from "./latency-histogram.js";

/**
 * Response times are read from the hourly rollups (`analytics_hourly_turns`,
 * `analytics_hourly_tools`), over the same whole-UTC-hour windows as the other
 * dashboard reads (`snapToHours`). Percentiles come from the latency histogram
 * summed over the window (`percentileFromBuckets`), so they are approximations
 * within one bucket of the exact value, rounded to whole milliseconds; an
 * average is a sum over its count.
 */

/** The overflow bucket of a tool's timings has no recorded maximum; it reads as the last edge. */
const TOOL_OVERFLOW_MS = LATENCY_BUCKET_UPPER_MS[LATENCY_BUCKET_UPPER_MS.length - 1]!;
const DAY = sql`DATE(hour_start AT TIME ZONE 'UTC')`;
const inWindow = (w: DateRange) => sql`hour_start >= ${toISO(w.from)} AND hour_start < ${toISO(w.to)}`;

// ── Types ────────────────────────────────────────────────────────────

export interface LatencyOverview {
  p50: number;
  p95: number;
  p99: number;
  avgTotal: number;
  avgTtfb: number | null;
  sampleCount: number;
}

export interface LatencyDailyRow {
  date: string;
  p50: number;
  p95: number;
  p99: number;
  /**
   * The day's turns: the pipeline and the direct turns each record one per
   * reply; replay passes add up into it; auto-tasks record none. The panel divides the day's cost by it.
   */
  turns: number;
}

export interface PhaseBreakdownRow {
  date: string;
  contextPrep: number;
  toolBuilding: number;
  llmCall: number;
}

export interface ToolLatencyRow {
  tool: string;
  avgDurationMs: number;
  callCount: number;
  p95: number;
  successRate: number;
}

export interface LatencyData {
  overview: LatencyOverview;
  /** The same figures for the window just before, so the panel can show how the response time moved. */
  previousOverview: LatencyOverview;
  dailyLatency: LatencyDailyRow[];
  phaseBreakdown: PhaseBreakdownRow[];
  slowestTools: ToolLatencyRow[];
  /**
   * Timings of the most called tools, named as the model calls them
   * (`plugin__tool`) so they join `toolUsage`, which reports its counts under
   * that name. `slowestTools` carries the same names.
   */
  toolTimings: ToolLatencyRow[];
}

// ── Overview (percentiles + averages) ────────────────────────────────

interface TurnSums {
  turns: number;
  lat_count: number;
  lat_sum_ms: number;
  lat_max_ms: number;
  ttfb_count: number;
  ttfb_sum_ms: number;
  context_prep_sum_ms: number;
  context_prep_n: number;
  tool_building_sum_ms: number;
  tool_building_n: number;
  llm_call_sum_ms: number;
  llm_call_n: number;
}

const turnSums = sql`
  COALESCE(SUM(turns), 0)::float8 AS turns,
  COALESCE(SUM(lat_count), 0)::float8 AS lat_count,
  COALESCE(SUM(lat_sum_ms), 0)::float8 AS lat_sum_ms,
  COALESCE(MAX(lat_max_ms), 0)::float8 AS lat_max_ms,
  COALESCE(SUM(ttfb_count), 0)::float8 AS ttfb_count,
  COALESCE(SUM(ttfb_sum_ms), 0)::float8 AS ttfb_sum_ms,
  COALESCE(SUM(context_prep_sum_ms), 0)::float8 AS context_prep_sum_ms,
  COALESCE(SUM(context_prep_n), 0)::float8 AS context_prep_n,
  COALESCE(SUM(tool_building_sum_ms), 0)::float8 AS tool_building_sum_ms,
  COALESCE(SUM(tool_building_n), 0)::float8 AS tool_building_n,
  COALESCE(SUM(llm_call_sum_ms), 0)::float8 AS llm_call_sum_ms,
  COALESCE(SUM(llm_call_n), 0)::float8 AS llm_call_n`;

const average = (sum: number, n: number): number => (n > 0 ? sum / n : 0);

type Reader = Pick<typeof analyticsDb, "execute">;

/**
 * Run the reads of one figure on one connection under one snapshot: the sums and the
 * histogram of a window come from the same committed state of the rollups, so a sweep
 * commit between them cannot give a count from one state and a median from another.
 */
function readSnapshot<T>(fn: (tx: Reader) => Promise<T>): Promise<T> {
  return analyticsDb.transaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** A window's histogram, summed bucket by bucket in the database: one row per (day, bucket). */
async function readBuckets(
  tx: Reader,
  window: DateRange,
  instFilter: ReturnType<typeof historyAgentFilter>,
  tenant: ReturnType<typeof buildOrgScopedAgentFilterFragment>,
): Promise<Map<string, number[]>> {
  const rows = asRows<{ date: string; bucket: number; n: number }>(
    await tx.execute(sql`
      SELECT ${DAY} AS date, (b.ord - 1)::int AS bucket, SUM(b.n)::float8 AS n
      FROM analytics_hourly_turns, unnest(lat_buckets) WITH ORDINALITY AS b(n, ord)
      WHERE ${inWindow(window)}
        ${instFilter} ${tenant}
      GROUP BY 1, 2
    `),
  );
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    const counts = byDay.get(String(r.date)) ?? new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
    counts[r.bucket] = r.n;
    byDay.set(String(r.date), counts);
  }
  return byDay;
}

const percentiles = (counts: readonly number[], maxMs: number) => ({
  p50: Math.round(percentileFromBuckets(counts, 0.5, maxMs)),
  p95: Math.round(percentileFromBuckets(counts, 0.95, maxMs)),
  p99: Math.round(percentileFromBuckets(counts, 0.99, maxMs)),
});

function toLatencyOverview(sums: TurnSums | undefined, counts: readonly number[]): LatencyOverview {
  if (!sums || sums.turns === 0) return { p50: 0, p95: 0, p99: 0, avgTotal: 0, avgTtfb: null, sampleCount: 0 };
  return {
    ...percentiles(counts, sums.lat_max_ms),
    avgTotal: average(sums.lat_sum_ms, sums.lat_count),
    avgTtfb: sums.ttfb_count > 0 ? sums.ttfb_sum_ms / sums.ttfb_count : null,
    sampleCount: sums.turns,
  };
}

/** Element-wise sum of every day's histogram: the window's. */
function sumDays(byDay: Map<string, number[]>): number[] {
  let total: number[] = [];
  for (const counts of byDay.values()) total = addBuckets(total, counts);
  return total;
}

/**
 * The window's percentiles and averages, overall and per day, with the daily
 * phase averages, from the turns rollup: the overview and the daily series group
 * the same rows. `GROUPING(day)` is 1 on the overall row and 0 on each day's.
 */
async function readCurrentLatency(
  scope: TenantScope,
  window: DateRange,
  instanceId?: string,
): Promise<{ overview: LatencyOverview; dailyLatency: LatencyDailyRow[]; phaseBreakdown: PhaseBreakdownRow[] }> {
  const instFilter = historyAgentFilter(instanceId);
  const tenant = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const { rows, byDay } = await readSnapshot(async (tx) => ({
    rows: asRows<TurnSums & { grouping_set: number; date: string | null }>(await tx.execute(sql`
      SELECT GROUPING(${DAY}) AS grouping_set, ${DAY} AS date, ${turnSums}
      FROM analytics_hourly_turns
      WHERE ${inWindow(window)}
        ${instFilter} ${tenant}
      GROUP BY GROUPING SETS ((), (${DAY}))
    `)),
    byDay: await readBuckets(tx, window, instFilter, tenant),
  }));

  const days = rows.filter((r) => r.grouping_set === 0).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    overview: toLatencyOverview(rows.find((r) => r.grouping_set === 1), sumDays(byDay)),
    dailyLatency: days.map((r) => ({
      date: String(r.date),
      ...percentiles(byDay.get(String(r.date)) ?? [], r.lat_max_ms),
      turns: r.turns,
    })),
    phaseBreakdown: days.map((r) => ({
      date: String(r.date),
      contextPrep: average(r.context_prep_sum_ms, r.context_prep_n),
      toolBuilding: average(r.tool_building_sum_ms, r.tool_building_n),
      llmCall: average(r.llm_call_sum_ms, r.llm_call_n),
    })),
  };
}

/** The window before, for the response time's change: `window` is already the previous snapped window. */
async function readPreviousLatency(
  scope: TenantScope,
  window: DateRange,
  instanceId?: string,
): Promise<LatencyOverview> {
  const instFilter = historyAgentFilter(instanceId);
  const tenant = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const { rows, byDay } = await readSnapshot(async (tx) => ({
    rows: asRows<TurnSums>(await tx.execute(sql`
      SELECT ${turnSums}
      FROM analytics_hourly_turns
      WHERE ${inWindow(window)}
        ${instFilter} ${tenant}
    `)),
    byDay: await readBuckets(tx, window, instFilter, tenant),
  }));
  return toLatencyOverview(rows[0], sumDays(byDay));
}

// ── Tool timings ─────────────────────────────────────────────────────

/**
 * Every tool's timings in the window, from the tools rollup; the slowest and
 * the most called are cut from the same rows. Ordered by name so that ties keep
 * one order. `callCount` counts every call; the average and the percentile are
 * over the timed ones; the success rate is the `ok` calls over every call (a
 * call the turn never ran counts against it), 1 for a tool with no calls.
 */
async function readToolTimings(
  scope: TenantScope,
  window: DateRange,
  instanceId: string | undefined,
): Promise<ToolLatencyRow[]> {
  const instFilter = historyAgentFilter(instanceId);
  const tenant = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const { sums, buckets } = await readSnapshot(async (tx) => ({
    sums: asRows<{
      tool: string; call_count: number; timed_calls: number; dur_sum_ms: number; ok_calls: number;
    }>(await tx.execute(sql`
      SELECT
        tool,
        SUM(calls)::float8 AS call_count,
        SUM(timed_calls)::float8 AS timed_calls,
        SUM(dur_sum_ms)::float8 AS dur_sum_ms,
        COALESCE(SUM(calls) FILTER (WHERE outcome = 'ok'), 0)::float8 AS ok_calls
      FROM analytics_hourly_tools
      WHERE ${inWindow(window)}
        ${instFilter} ${tenant}
      GROUP BY tool
      ORDER BY tool
    `)),
    buckets: asRows<{ tool: string; bucket: number; n: number }>(await tx.execute(sql`
      SELECT tool, (b.ord - 1)::int AS bucket, SUM(b.n)::float8 AS n
      FROM analytics_hourly_tools, unnest(dur_buckets) WITH ORDINALITY AS b(n, ord)
      WHERE ${inWindow(window)}
        ${instFilter} ${tenant}
      GROUP BY 1, 2
    `)),
  }));

  const byTool = new Map<string, number[]>();
  for (const r of buckets) {
    const counts = byTool.get(r.tool) ?? new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
    counts[r.bucket] = r.n;
    byTool.set(r.tool, counts);
  }
  return sums.map((r) => {
    const counts = byTool.get(r.tool) ?? [];
    return {
      tool: r.tool,
      avgDurationMs: average(r.dur_sum_ms, r.timed_calls),
      callCount: r.call_count,
      p95: Math.round(percentileFromBuckets(counts, 0.95, TOOL_OVERFLOW_MS)),
      // A call the turn never ran (vetoed) counts as not successful, as it did in the traces.
      successRate: r.call_count > 0 ? r.ok_calls / r.call_count : 1,
    };
  });
}

// ── Main Aggregator ──────────────────────────────────────────────────

/** The response-time figures, from the turns rollup. */
export type LatencySummary = Omit<LatencyData, "slowestTools" | "toolTimings">;
/** The per-tool timings, from the tools rollup. */
export type LatencyActivity = Pick<LatencyData, "slowestTools" | "toolTimings">;

export async function getLatencySummary(
  scope: TenantScope,
  range: DateRange,
  instanceId?: string,
): Promise<LatencySummary> {
  const window = snapToHours(range);
  const [{ overview, dailyLatency, phaseBreakdown }, previousOverview] = await Promise.all([
    readCurrentLatency(scope, window, instanceId),
    readPreviousLatency(scope, previousRange(window), instanceId),
  ]);
  return { overview, previousOverview, dailyLatency, phaseBreakdown };
}

export async function getLatencyActivity(
  scope: TenantScope,
  range: DateRange,
  instanceId?: string,
): Promise<LatencyActivity> {
  const tools = await readToolTimings(scope, snapToHours(range), instanceId);
  const slowestTools = [...tools].sort((a, b) => b.avgDurationMs - a.avgDurationMs).slice(0, 10);
  const toolTimings = [...tools]
    .sort((a, b) => b.callCount - a.callCount)
    .slice(0, 20);
  return { slowestTools, toolTimings };
}

export async function getLatencyAnalytics(
  scope: TenantScope,
  range: DateRange,
  instanceId?: string,
): Promise<LatencyData> {
  const [summary, activity] = await Promise.all([
    getLatencySummary(scope, range, instanceId),
    getLatencyActivity(scope, range, instanceId),
  ]);
  return { ...summary, ...activity };
}
