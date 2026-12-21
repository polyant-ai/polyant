// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { analyticsDb } from "../database/client.js";
import { type DateRange, toISO, asRows, historyAgentFilter, historyAgentJoin, pctChange, previousRange, snapToHours } from "../utils/query-helpers.js";
import { asInstanceSlug, type InstanceSlug } from "../instances/identifiers.js";
import { buildOrgScopedAgentFilterFragment, type TenantScope } from "../authz/scope-filter.js";

export type { DateRange };

/**
 * Every figure here is read from the hourly rollups (`analytics_hourly_*`), not
 * from the raw tables: a window costs the same whatever the volume, and it
 * still answers after the raw rows are deleted by retention.
 *
 * Windows. A rollup row is a whole UTC hour, so the requested range is snapped
 * to whole hours (`snapToHours`): `from` down, `to` up to the next hour boundary (left as is when already on one).
 * The previous window is the snapped window's length immediately before it,
 * half-open, so the two never overlap. Days are UTC days.
 *
 * Backfill. History older than the rollups is filled in by the rollup sweep
 * after a deploy; until it has finished, windows reaching back before its
 * floor show partial figures.
 *
 * What the calls rollup (`analytics_hourly_calls`, one row per agent, hour,
 * provider, model, call type and tier) keeps apart. Spend counts every call;
 * counts and averages count calls that RETURNED:
 *
 * - `cost` and the token columns sum every logged call, failed ones included:
 *   the provider billed the work a failed call completed.
 * - `answered` counts the rows whose outcome is `ok`, and `answered_dur_sum_ms`
 *   sums their duration: a 300 ms failure must not join the average of
 *   six-second answers. An average is the sum over `answered`.
 * - `rows` counts every row, answered or not.
 *
 * Embedder calls (`call_type = 'embedding'`) are priced rows like any other, so
 * the sums count them. The overview's call count and response time measure
 * MODEL calls (`call_type <> 'embedding'`): a 100 ms embedding beside every
 * retrieval would pull the average down and double the count. The per-model
 * breakdown keeps them (each row is its own model) and the tier breakdown
 * leaves them out, an embedder having no tier; a tier with only embedder rows
 * is dropped.
 *
 * Figures with a changed meaning against the raw reads: messages count in the
 * hour they were SENT (not on the day their conversation started), and the
 * per-agent comparison's conversations are the conversations started. Unique
 * users still come from `conversations`, so they cover the conversation
 * retention only.
 */
const NOT_EMBEDDING = sql`call_type <> 'embedding'`;
/** The UTC day of a rollup row. */
const DAY = sql`DATE(hour_start AT TIME ZONE 'UTC')`;
/** The window's rows of a rollup table: whole hours, `[from, to)`. */
const inWindow = (w: DateRange) => sql`hour_start >= ${toISO(w.from)} AND hour_start < ${toISO(w.to)}`;

export interface OverviewStats {
  totalCost: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  /** Prompt-cache reads (cache HIT). Subset of promptTokens. */
  cachedInputTokens: number;
  /** Prompt-cache writes (cache creation). Subset of promptTokens. */
  cacheCreationInputTokens: number;
  totalConversations: number;
  totalMessages: number;
  uniqueUsers: number;
  avgCostPerConversation: number;
  avgResponseTime: number;
  trends: {
    cost: number | null;
    conversations: number | null;
    messages: number | null;
    responseTime: number | null;
  };
  /**
   * The same window shifted back by its own duration, as absolute values. A
   * percentage says nothing when the previous figure is near zero, and the
   * panel then shows the previous figure itself; the cache hit rate is a rate,
   * so its change is read in points from these two sums.
   */
  previousPeriod: {
    totalCost: number;
    totalConversations: number;
    totalMessages: number;
    avgResponseTime: number;
    promptTokens: number;
    cachedInputTokens: number;
  };
}

export interface DailyTrendRow {
  date: string;
  cost: number;
  tokens: number;
  /** With `cachedInputTokens`, the day's cache hit rate. */
  promptTokens: number;
  cachedInputTokens: number;
  conversations: number;
  messages: number;
}

/** The previous window's daily cost, keyed by days since that window began. */
export interface PreviousDailyCostRow {
  dayOffset: number;
  cost: number;
}

/** Messages people sent, per day of the week (0 = Monday) and hour of the day. */
export interface HourlyRow {
  weekday: number;
  hour: number;
  count: number;
}

/** Conversations started on a day through one channel. */
export interface DailyChannelRow {
  date: string;
  channel: string;
  conversations: number;
}

export interface ChannelRow {
  channel: string;
  conversations: number;
  messages: number;
}

export interface ModelRow {
  provider: string;
  model: string;
  /** The call type: conversation, service (titles, summaries, checks) or embedding. */
  callType: string;
  calls: number;
  tokens: number;
  cost: number;
  avgDuration: number;
}

export interface TierRow {
  tier: string;
  calls: number;
  tokens: number;
  cost: number;
}

export interface ToolRow {
  tool: string;
  count: number;
}

export interface InstanceComparisonRow {
  instanceId: InstanceSlug;
  name: string;
  conversations: number;
  cost: number;
  tokens: number;
}

export interface AnalyticsData {
  overview: OverviewStats;
  dailyTrend: DailyTrendRow[];
  previousDailyCost: PreviousDailyCostRow[];
  hourlyDistribution: HourlyRow[];
  channelDistribution: ChannelRow[];
  /** `dailyTrend`'s conversations split by channel, named as `channelDistribution` names them. */
  dailyChannels: DailyChannelRow[];
  modelDistribution: ModelRow[];
  tierDistribution: TierRow[];
  toolUsage: ToolRow[];
  instanceComparison?: InstanceComparisonRow[];
}

/** A conversation's channel as the dashboard names it: the web chat and the OpenAI-compatible API are one. */
export const CHANNEL = sql`CASE WHEN c.channel IN ('openai-api', '') OR c.channel IS NULL THEN 'web' ELSE c.channel END`;

// ── Calls rollup: one read per window ───────────────────────────────

/**
 * Which grouping set a row comes from: the bits of `GROUPING(day, provider,
 * tier)`, one per argument that the set leaves out, the first argument the
 * highest bit.
 */
const SET_TOTAL = 0b111;
const SET_DAY = 0b011;
const SET_MODEL = 0b101;
const SET_TIER = 0b110;

interface CurrentCallsRow {
  grouping_set: number;
  date: string | null;
  provider: string | null;
  model: string | null;
  call_type: string | null;
  tier: string | null;
  cost: number;
  tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  calls: number;
  avg_duration: number;
  model_call_rows: number;
  model_calls: number;
  model_avg_duration: number;
  model_call_tokens: number;
  model_call_cost: number;
}

interface CurrentCalls {
  overview: OverviewAiRow | undefined;
  daily: CurrentCallsRow[];
  models: ModelRow[];
  tiers: TierRow[];
}

/**
 * The window's calls rollup READ ONCE for the overview, the daily trend and the
 * model and tier breakdowns: the grouping sets aggregate one scan four ways.
 * The tier set leaves embedder calls out with `FILTER`, and a tier with only
 * embedder rows is dropped. Sums are cast to float8 (see the cost and token
 * guardrails); an average is a duration sum over the answered count.
 */
async function readCurrentCalls(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
): Promise<CurrentCalls> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const rows = asRows<CurrentCallsRow>(
    await analyticsDb.execute(sql`
      SELECT
        GROUPING(${DAY}, provider, tier) AS grouping_set,
        ${DAY} AS date,
        provider,
        model,
        call_type,
        tier,
        COALESCE(SUM(cost::float8), 0)::float8 AS cost,
        COALESCE(SUM(total_tokens), 0)::float8 AS tokens,
        COALESCE(SUM(prompt_tokens), 0)::float8 AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)::float8 AS completion_tokens,
        COALESCE(SUM(cached_input_tokens), 0)::float8 AS cached_input_tokens,
        COALESCE(SUM(cache_creation_input_tokens), 0)::float8 AS cache_creation_input_tokens,
        COALESCE(SUM(answered), 0)::float8 AS calls,
        COALESCE(SUM(answered_dur_sum_ms)::float8 / NULLIF(SUM(answered), 0), 0)::float8 AS avg_duration,
        COALESCE(SUM(rows) FILTER (WHERE ${NOT_EMBEDDING}), 0)::float8 AS model_call_rows,
        COALESCE(SUM(answered) FILTER (WHERE ${NOT_EMBEDDING}), 0)::float8 AS model_calls,
        COALESCE(
          SUM(answered_dur_sum_ms) FILTER (WHERE ${NOT_EMBEDDING})::float8
            / NULLIF(SUM(answered) FILTER (WHERE ${NOT_EMBEDDING}), 0), 0
        )::float8 AS model_avg_duration,
        COALESCE(SUM(total_tokens) FILTER (WHERE ${NOT_EMBEDDING}), 0)::float8 AS model_call_tokens,
        COALESCE(SUM(cost::float8) FILTER (WHERE ${NOT_EMBEDDING}), 0)::float8 AS model_call_cost
      FROM analytics_hourly_calls
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY GROUPING SETS ((), (${DAY}), (provider, model, call_type), (tier))
    `),
  );

  const total = rows.find((r) => r.grouping_set === SET_TOTAL);
  return {
    overview: total && {
      total_cost: total.cost,
      total_tokens: total.tokens,
      prompt_tokens: total.prompt_tokens,
      completion_tokens: total.completion_tokens,
      cached_input_tokens: total.cached_input_tokens,
      cache_creation_input_tokens: total.cache_creation_input_tokens,
      avg_duration_ms: total.model_avg_duration,
      total_calls: total.model_calls,
    },
    daily: rows.filter((r) => r.grouping_set === SET_DAY),
    models: rows
      .filter((r) => r.grouping_set === SET_MODEL)
      .sort((a, b) => b.cost - a.cost)
      .map((r) => ({
        provider: r.provider!,
        model: r.model!,
        callType: r.call_type!,
        calls: r.calls,
        tokens: r.tokens,
        cost: r.cost,
        avgDuration: r.avg_duration,
      })),
    tiers: rows
      .filter((r) => r.grouping_set === SET_TIER && r.model_call_rows > 0)
      .sort((a, b) => b.model_call_cost - a.model_call_cost)
      .map((r) => ({ tier: r.tier!, calls: r.model_calls, tokens: r.model_call_tokens, cost: r.model_call_cost })),
  };
}

interface PreviousCallsRow {
  grouping_set: number;
  day_offset: number | null;
  cost: number;
  prompt_tokens: number;
  cached_input_tokens: number;
  model_avg_duration: number;
}

/**
 * The previous window's calls, read once for the overview's comparison and the
 * cost drawn under the current one. `window` is the previous window, already
 * snapped (half-open, ending where the current window starts).
 */
async function readPreviousCalls(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
): Promise<{ overview: OverviewPrevAiRow | undefined; dailyCost: PreviousDailyCostRow[] }> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const rows = asRows<PreviousCallsRow>(
    await analyticsDb.execute(sql`
      SELECT
        GROUPING(${DAY}) AS grouping_set,
        (${DAY} - DATE(${toISO(window.from)}::timestamptz AT TIME ZONE 'UTC'))::int AS day_offset,
        COALESCE(SUM(cost::float8), 0)::float8 AS cost,
        COALESCE(SUM(prompt_tokens), 0)::float8 AS prompt_tokens,
        COALESCE(SUM(cached_input_tokens), 0)::float8 AS cached_input_tokens,
        COALESCE(
          SUM(answered_dur_sum_ms) FILTER (WHERE ${NOT_EMBEDDING})::float8
            / NULLIF(SUM(answered) FILTER (WHERE ${NOT_EMBEDDING}), 0), 0
        )::float8 AS model_avg_duration
      FROM analytics_hourly_calls
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY GROUPING SETS ((), (${DAY}))
    `),
  );

  // `GROUPING(day)` is 1 on the whole window's row and 0 on each day's.
  const total = rows.find((r) => r.grouping_set === 1);
  return {
    overview: total && {
      total_cost: total.cost,
      prompt_tokens: total.prompt_tokens,
      cached_input_tokens: total.cached_input_tokens,
      avg_duration_ms: total.model_avg_duration,
    },
    dailyCost: rows
      .filter((r) => r.grouping_set === 0)
      .map((r) => ({ dayOffset: r.day_offset!, cost: r.cost }))
      .sort((a, b) => a.dayOffset - b.dayOffset),
  };
}

// ── Conversation totals ─────────────────────────────────────────────

/**
 * The overview's conversation figures, current and previous window, from the
 * channels rollup: conversations started and messages sent in the window's
 * hours. Unique users are the one figure read from `conversations`, for the
 * conversations created in the window (within the conversation retention).
 */
async function readConversationTotals(
  scope: TenantScope,
  window: DateRange,
  previous: DateRange,
  instanceId?: InstanceSlug,
): Promise<[OverviewConvRow | undefined, OverviewPrevConvRow | undefined]> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");
  const convFilter = instanceId ? sql`AND c.instance_id = ${instanceId}` : sql``;
  const orgConv = buildOrgScopedAgentFilterFragment(scope, "c.instance_id");

  const totals = (w: DateRange) => analyticsDb.execute(sql`
    SELECT
      COALESCE(SUM(conversations_started), 0)::float8 AS total_conversations,
      COALESCE(SUM(messages), 0)::float8 AS total_messages
    FROM analytics_hourly_channels
    WHERE ${inWindow(w)}
      ${instFilter} ${orgInst}
  `);

  const [current, prev, users] = await Promise.all([
    totals(window),
    totals(previous),
    analyticsDb.execute(sql`
      SELECT COUNT(DISTINCT c.user_identifier)::int AS unique_users
      FROM conversations c
      WHERE c.created_at >= ${toISO(window.from)} AND c.created_at < ${toISO(window.to)}
        ${convFilter} ${orgConv}
    `),
  ]);
  const cur = asRows<Omit<OverviewConvRow, "unique_users">>(current)[0];
  return [
    cur && { ...cur, unique_users: asRows<{ unique_users: number }>(users)[0]?.unique_users ?? 0 },
    asRows<OverviewPrevConvRow>(prev)[0],
  ];
}

/** The aggregate rows an overview is composed from, current and previous period. */
export interface OverviewAiRow {
  total_cost: number;
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  avg_duration_ms: number;
  total_calls: number;
}
export interface OverviewConvRow {
  total_conversations: number;
  total_messages: number;
  unique_users: number;
}
export interface OverviewPrevAiRow {
  total_cost: number;
  prompt_tokens: number;
  cached_input_tokens: number;
  avg_duration_ms: number;
}
export interface OverviewPrevConvRow {
  total_conversations: number;
  total_messages: number;
}

/**
 * Compose an overview from its four aggregate rows. Pure, and exported so a
 * caller that reads the rows grouped by tenant (one query for many tenants)
 * composes each tenant's overview exactly as a single-tenant read does.
 */
export function overviewFromRows(
  aiStats: OverviewAiRow | undefined,
  convStats: OverviewConvRow | undefined,
  prevAi: OverviewPrevAiRow | undefined,
  prevConv: OverviewPrevConvRow | undefined,
): OverviewStats {
  const totalConversations = convStats?.total_conversations ?? 0;
  const totalCost = aiStats?.total_cost ?? 0;

  return {
    totalCost,
    totalTokens: aiStats?.total_tokens ?? 0,
    promptTokens: aiStats?.prompt_tokens ?? 0,
    completionTokens: aiStats?.completion_tokens ?? 0,
    cachedInputTokens: aiStats?.cached_input_tokens ?? 0,
    cacheCreationInputTokens: aiStats?.cache_creation_input_tokens ?? 0,
    totalConversations,
    totalMessages: convStats?.total_messages ?? 0,
    uniqueUsers: convStats?.unique_users ?? 0,
    avgCostPerConversation: totalConversations > 0 ? totalCost / totalConversations : 0,
    avgResponseTime: aiStats?.avg_duration_ms ?? 0,
    trends: {
      cost: pctChange(totalCost, prevAi?.total_cost ?? 0),
      conversations: pctChange(totalConversations, prevConv?.total_conversations ?? 0),
      messages: pctChange(convStats?.total_messages ?? 0, prevConv?.total_messages ?? 0),
      responseTime: pctChange(aiStats?.avg_duration_ms ?? 0, prevAi?.avg_duration_ms ?? 0),
    },
    previousPeriod: {
      totalCost: prevAi?.total_cost ?? 0,
      totalConversations: prevConv?.total_conversations ?? 0,
      totalMessages: prevConv?.total_messages ?? 0,
      avgResponseTime: prevAi?.avg_duration_ms ?? 0,
      promptTokens: prevAi?.prompt_tokens ?? 0,
      cachedInputTokens: prevAi?.cached_input_tokens ?? 0,
    },
  };
}

// ── Daily Trends ────────────────────────────────────────────────────

interface DailyConversationRow {
  date: string;
  conversations: number;
  messages: number;
}

/**
 * The conversations started and the messages sent each day, per channel, and
 * the day's totals summed from them: one scan serves both the trend and its
 * split by channel. Channels that only had messages that day stay out of the
 * split, which counts conversations started.
 */
async function readDailyConversations(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
): Promise<{ daily: DailyConversationRow[]; byChannel: DailyChannelRow[] }> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  const rows = asRows<DailyConversationRow & { channel: string }>(
    await analyticsDb.execute(sql`
      SELECT
        ${DAY} AS date,
        channel,
        SUM(conversations_started)::float8 AS conversations,
        SUM(messages)::float8 AS messages
      FROM analytics_hourly_channels
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY 1, 2
      ORDER BY 1, 2
    `),
  );

  const daily = new Map<string, DailyConversationRow>();
  for (const r of rows) {
    const date = String(r.date);
    const day = daily.get(date) ?? { date, conversations: 0, messages: 0 };
    day.conversations += r.conversations;
    day.messages += r.messages;
    daily.set(date, day);
  }
  return {
    daily: [...daily.values()],
    byChannel: rows
      .filter((r) => r.conversations > 0)
      .map((r) => ({ date: String(r.date), channel: r.channel, conversations: r.conversations })),
  };
}

/** The day's spend from the calls rollup beside the day's conversations, every day either has. */
function mergeDailyTrend(
  aiRows: readonly CurrentCallsRow[],
  convRows: readonly DailyConversationRow[],
): DailyTrendRow[] {
  const dateMap = new Map<string, DailyTrendRow>();

  for (const r of aiRows) {
    const d = String(r.date);
    dateMap.set(d, {
      date: d,
      cost: r.cost,
      tokens: r.tokens,
      promptTokens: r.prompt_tokens,
      cachedInputTokens: r.cached_input_tokens,
      conversations: 0,
      messages: 0,
    });
  }
  for (const r of convRows) {
    const d = String(r.date);
    const existing = dateMap.get(d);
    if (existing) {
      existing.conversations = r.conversations;
      existing.messages = r.messages;
    } else {
      dateMap.set(d, {
        date: d,
        cost: 0,
        tokens: 0,
        promptTokens: 0,
        cachedInputTokens: 0,
        conversations: r.conversations,
        messages: r.messages,
      });
    }
  }

  return Array.from(dateMap.values()).sort((a, b) => a.date.localeCompare(b.date));
}

// ── Hourly Distribution ─────────────────────────────────────────────

/**
 * People's messages by weekday and hour of the day, from the channels rollup
 * (`user_messages`). The hour is read in `timeZone` (UTC by default; the rollup
 * rows are UTC hours, so a zone is applied as `hour_start AT TIME ZONE tz`).
 */
async function getHourlyDistribution(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
  timeZone = "UTC",
): Promise<HourlyRow[]> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");
  const local = sql`(hour_start AT TIME ZONE ${timeZone}::text)`;

  const rows = asRows<{ weekday: number; hour: number; count: number }>(
    await analyticsDb.execute(sql`
      SELECT
        (EXTRACT(ISODOW FROM ${local})::int - 1) AS weekday,
        EXTRACT(HOUR FROM ${local})::int AS hour,
        SUM(user_messages)::float8 AS count
      FROM analytics_hourly_channels
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY 1, 2
      ORDER BY 1, 2
    `),
  );

  // Every cell of the week, empty ones included, so the grid never has holes.
  const counts = new Map(rows.map((r) => [r.weekday * 24 + r.hour, r.count]));
  return Array.from({ length: 7 * 24 }, (_, i) => ({
    weekday: Math.floor(i / 24),
    hour: i % 24,
    count: counts.get(i) ?? 0,
  }));
}

// ── Channel Distribution ────────────────────────────────────────────

async function getChannelDistribution(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
): Promise<ChannelRow[]> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  return asRows<ChannelRow>(
    await analyticsDb.execute(sql`
      SELECT
        channel,
        SUM(conversations_started)::float8 AS conversations,
        SUM(messages)::float8 AS messages
      FROM analytics_hourly_channels
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY channel
      ORDER BY conversations DESC, channel
    `),
  );
}

// ── Tool Usage ──────────────────────────────────────────────────────

/**
 * How often each tool was called (every outcome), from the tools rollup, which
 * is built from `tool_call_events` and so outlives the conversations' raw rows.
 */
async function getToolUsage(
  scope: TenantScope,
  window: DateRange,
  instanceId?: InstanceSlug,
): Promise<ToolRow[]> {
  const instFilter = historyAgentFilter(instanceId);
  const orgInst = buildOrgScopedAgentFilterFragment(scope, "agent_id");

  return asRows<ToolRow>(
    await analyticsDb.execute(sql`
      SELECT
        tool,
        SUM(calls)::float8 AS count
      FROM analytics_hourly_tools
      WHERE ${inWindow(window)}
        ${instFilter} ${orgInst}
      GROUP BY tool
      ORDER BY count DESC, tool
      LIMIT 20
    `),
  );
}

// ── Instance Comparison (global only) ───────────────────────────────

async function getInstanceComparison(
  scope: TenantScope,
  window: DateRange,
): Promise<InstanceComparisonRow[]> {
  const orgCalls = buildOrgScopedAgentFilterFragment(scope, "al.agent_id");
  const orgChannels = buildOrgScopedAgentFilterFragment(scope, "agent_id");
  return asRows<{
    instance_id: string;
    name: string;
    conversations: number;
    cost: number;
    tokens: number;
  }>(
    // Aggregated BEFORE the join: joining first looked up the agent's name for
    // every row of the window instead of once per agent. The conversations are
    // the ones started in the window.
    await analyticsDb.execute(sql`
      SELECT identity.slug AS instance_id, identity.agent_name AS name,
             COALESCE(ch.conversations, 0)::float8 AS conversations, a.cost, a.tokens
      FROM (
        SELECT
          al.agent_id,
          COALESCE(SUM(al.cost::float8), 0)::float8 AS cost,
          COALESCE(SUM(al.total_tokens), 0)::float8 AS tokens
        FROM analytics_hourly_calls al
        WHERE al.hour_start >= ${toISO(window.from)} AND al.hour_start < ${toISO(window.to)}
          ${orgCalls}
        GROUP BY al.agent_id
      ) a
      LEFT JOIN (
        SELECT agent_id, SUM(conversations_started) AS conversations
        FROM analytics_hourly_channels
        WHERE ${inWindow(window)}
          ${orgChannels}
        GROUP BY agent_id
      ) ch USING (agent_id)
      ${historyAgentJoin}
      ORDER BY a.cost DESC, identity.slug, a.agent_id
    `),
  ).map((r) => ({
    instanceId: asInstanceSlug(r.instance_id),
    name: r.name,
    conversations: r.conversations,
    cost: r.cost,
    tokens: r.tokens,
  }));
}

// ── Main Aggregator ─────────────────────────────────────────────────

/**
 * The dashboard split in two. The summary is the KPIs and trend charts; the
 * activity is the hourly grid and the tool counts. The panel asks for the two
 * separately.
 */
export type AnalyticsSummary = Omit<AnalyticsData, "hourlyDistribution" | "toolUsage">;
export type AnalyticsActivity = Pick<AnalyticsData, "hourlyDistribution" | "toolUsage">;

export async function getAnalyticsSummary(
  scope: TenantScope,
  range: DateRange,
  instanceId?: InstanceSlug,
  includeInstanceComparison = false,
): Promise<AnalyticsSummary> {
  const window = snapToHours(range);
  const previous = previousRange(window);
  const [current, prev, [convStats, prevConv], dailyConversations, channelDistribution, instanceComparison] =
    await Promise.all([
      readCurrentCalls(scope, window, instanceId),
      readPreviousCalls(scope, previous, instanceId),
      readConversationTotals(scope, window, previous, instanceId),
      readDailyConversations(scope, window, instanceId),
      getChannelDistribution(scope, window, instanceId),
      includeInstanceComparison ? getInstanceComparison(scope, window) : Promise.resolve(undefined),
    ]);

  return {
    overview: overviewFromRows(current.overview, convStats, prev.overview, prevConv),
    dailyTrend: mergeDailyTrend(current.daily, dailyConversations.daily),
    previousDailyCost: prev.dailyCost,
    channelDistribution,
    dailyChannels: dailyConversations.byChannel,
    modelDistribution: current.models,
    tierDistribution: current.tiers,
    ...(instanceComparison ? { instanceComparison } : {}),
  };
}

export async function getAnalyticsActivity(
  scope: TenantScope,
  range: DateRange,
  instanceId?: InstanceSlug,
): Promise<AnalyticsActivity> {
  const window = snapToHours(range);
  const [hourlyDistribution, toolUsage] = await Promise.all([
    getHourlyDistribution(scope, window, instanceId),
    getToolUsage(scope, window, instanceId),
  ]);
  return { hourlyDistribution, toolUsage };
}

export async function getAnalytics(
  scope: TenantScope,
  range: DateRange,
  instanceId?: InstanceSlug,
  includeInstanceComparison = false,
): Promise<AnalyticsData> {
  const [summary, activity] = await Promise.all([
    getAnalyticsSummary(scope, range, instanceId, includeInstanceComparison),
    getAnalyticsActivity(scope, range, instanceId),
  ]);
  return { ...summary, ...activity };
}
