// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";
import { db } from "../database/client.js";
import { CHANNEL } from "./analytics.store.js";
import { LATENCY_BUCKET_COUNT, bucketIndexSql } from "./latency-histogram.js";
import { ensurePartitionsSerialized, type PartitionedTable } from "./partitions.js";
import { toolCallsFromStepsSql } from "./tool-calls-from-steps.js";

/**
 * Rebuilds the hourly rollup rows of given (agent, UTC hour) pairs from raw data
 * as ABSOLUTE values: a recompute replaces what is stored for those keys, it never
 * adds to it, so running it twice, or twice at once, gives the same rows.
 *
 * Per table, one statement: aggregate the raw rows, upsert them
 * (`ON CONFLICT (pk) DO UPDATE SET <every column>`), and delete the stored rows of
 * the same keys that the aggregate did not produce (their raw rows are gone), so
 * the result is a true replacement. All tables of a call go in one transaction.
 *
 * Serialisation: the transaction first takes a transaction-scoped advisory lock
 * per distinct hour, in hour order (no deadlock between overlapping calls). A
 * second recompute of the same hour waits, then reads the committed state of the
 * first and writes the same values.
 *
 * Partitions: the months the hours span are ensured, for the four rollup tables,
 * before the transaction (a missing month would refuse the insert).
 *
 * Raw rows that name no agent: `ai_logs.agent_id` is nullable (rows written
 * without an agent), and the calls rollup holds them under a NULL agent (platform
 * totals count them). They are rolled up, and their stale rows removed, only when
 * no agents are named (`agentIds` omitted and no pairs). The other tables skip
 * them: a conversation whose instance no longer exists resolves to no agent.
 *
 * Source of every table (hour = UTC hour of the row's own time):
 * - turns: `pipeline_traces.created_at`
 * - calls: `ai_logs.created_at`, per provider/model/call_type/tier
 * - channels: conversations by `created_at`, messages by their own `created_at`
 *   (all roles / role 'user'), the conversation's channel normalised like the
 *   dashboard (`CHANNEL`)
 * - tools: `tool_call_events.called_at`, or with `toolsFrom: "steps"` straight
 *   from the messages' steps through the shared extraction (for hours older than
 *   the events' retention). The messages are scanned in a window of
 *   `STEPS_MESSAGE_SLACK_MS` around the hours: a call is stamped with its start
 *   and the message when the turn ends, so a turn longer than the slack is missed
 *   by this variant.
 *
 * Histogram arrays are dense: `LATENCY_BUCKET_COUNT` ints, zeros included.
 */

const HOUR_MS = 3_600_000;
export const STEPS_MESSAGE_SLACK_MS = 24 * HOUR_MS;

export const ROLLUP_TABLES = [
  "analytics_hourly_turns",
  "analytics_hourly_calls",
  "analytics_hourly_channels",
  "analytics_hourly_tools",
] as const satisfies readonly PartitionedTable[];
export type RollupTable = (typeof ROLLUP_TABLES)[number];

/**
 * Which (agent, hour) keys to recompute: every listed hour for the listed agents
 * (all agents with raw rows in those hours when `agentIds` is omitted: "this whole
 * UTC day for everyone" is `{ hours: utcDayHours(day) }`), or exact pairs (the
 * hours a sweep found active for each agent).
 */
export type RecomputeRequest =
  | { hours: readonly Date[]; agentIds?: readonly string[] }
  | { pairs: readonly { agentId: string; hour: Date }[] };

export interface RecomputeOptions {
  /** Where the tools rollup reads: the events table (default) or the messages' steps. */
  toolsFrom?: "events" | "steps";
  /**
   * The rollup tables to rebuild; default all four. The stale-key delete touches only
   * these, so a caller that knows a table's raw rows may be gone (retention) leaves it alone.
   */
  tables?: readonly RollupTable[];
}

export interface RecomputeResult {
  hours: number;
  /** Rows written (inserted or updated) and rows removed, per table. */
  tables: Record<RollupTable, { written: number; removed: number }>;
}

/** The first instant of the UTC hour containing `d`. */
export function hourStartUtc(d: Date): Date {
  return new Date(Math.floor(d.getTime() / HOUR_MS) * HOUR_MS);
}

/** The 24 UTC hours of the day containing `day`. */
export function utcDayHours(day: Date): Date[] {
  const start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
  return Array.from({ length: 24 }, (_, h) => new Date(start.getTime() + h * HOUR_MS));
}

// ── Keys ─────────────────────────────────────────────────────────────

interface Keys {
  hours: Date[];
  /** First instant of the first hour, and the end of the last: bounds for the raw time column. */
  from: Date;
  to: Date;
  hoursJson: string;
  agentsJson: string | null;
  pairsJson: string | null;
}

function normalise(request: RecomputeRequest): Keys | null {
  const rawHours = "pairs" in request ? request.pairs.map((p) => p.hour) : request.hours;
  const hours = [...new Set(rawHours.map((h) => hourStartUtc(h).getTime()))].sort((a, b) => a - b).map((t) => new Date(t));
  if (hours.length === 0) return null;
  let agents: string[] | null = null;
  let pairsJson: string | null = null;
  if ("pairs" in request) {
    agents = [...new Set(request.pairs.map((p) => p.agentId))];
    pairsJson = JSON.stringify(
      request.pairs.map((p) => ({ agent_id: p.agentId, hour_start: hourStartUtc(p.hour).toISOString() })),
    );
  } else if (request.agentIds) {
    agents = [...new Set(request.agentIds)];
  }
  if (agents && agents.length === 0) return null;
  return {
    hours,
    from: hours[0]!,
    to: new Date(hours[hours.length - 1]!.getTime() + HOUR_MS),
    hoursJson: JSON.stringify(hours.map((h) => h.toISOString())),
    agentsJson: agents ? JSON.stringify(agents) : null,
    pairsJson,
  };
}

/** The UTC hour of a timestamptz expression, independent of the session time zone. */
const hourOf = (column: string): SQL =>
  sql.raw(`(date_trunc('hour', ${column} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`);

const hoursSet = (k: Keys): SQL =>
  sql`ARRAY(SELECT jsonb_array_elements_text(${k.hoursJson}::jsonb)::timestamptz)`;

/**
 * The agent restriction alone, for pre-filtering a scan before the hour is known.
 * Without named agents it keeps every agent, and the rows with none too when
 * `includeUnowned` (the calls rollup holds calls logged without an agent).
 */
function agentOnly(k: Keys, agentColumn: string, includeUnowned = false): SQL {
  const col = sql.raw(agentColumn);
  if (k.agentsJson) return sql`AND ${col} = ANY(ARRAY(SELECT jsonb_array_elements_text(${k.agentsJson}::jsonb)::uuid))`;
  return includeUnowned ? sql`` : sql`AND ${col} IS NOT NULL`;
}

/** Whether `(agentColumn, hourExpr)` is one of the keys being recomputed. */
function keyFilter(k: Keys, agentColumn: string, hourExpr: SQL, includeUnowned = false): SQL {
  const pairs = k.pairsJson
    ? sql`AND (${sql.raw(agentColumn)}, ${hourExpr}) IN (
        SELECT p.agent_id, p.hour_start FROM jsonb_to_recordset(${k.pairsJson}::jsonb) AS p(agent_id uuid, hour_start timestamptz))`
    : sql``;
  return sql`${hourExpr} = ANY(${hoursSet(k)}) ${agentOnly(k, agentColumn, includeUnowned)} ${pairs}`;
}

/** A raw table's rows in the keys: time bounds (for the index) plus the key test. */
function rawFilter(k: Keys, agentColumn: string, timeColumn: string, includeUnowned = false): SQL {
  return sql`${sql.raw(timeColumn)} >= ${k.from.toISOString()}::timestamptz AND ${sql.raw(timeColumn)} < ${k.to.toISOString()}::timestamptz
    AND ${keyFilter(k, agentColumn, hourOf(timeColumn), includeUnowned)}`;
}

/** A dense `int[]` of `LATENCY_BUCKET_COUNT` from a `{ "<bucket>": count }` jsonb (NULL reads as no counts). */
const denseBuckets = (histColumn: string): SQL =>
  sql.raw(
    `ARRAY(SELECT COALESCE((COALESCE(${histColumn}, '{}'::jsonb)->>g::text)::int, 0) FROM generate_series(0, ${LATENCY_BUCKET_COUNT - 1}) AS g)`,
  );

// ── Aggregates, one per table ────────────────────────────────────────

function turnsSelect(k: Keys): SQL {
  return sql`
    WITH src AS MATERIALIZED (
      SELECT agent_id, ${hourOf("created_at")} AS hour_start, total_ms, ttfb_ms,
             context_prep_ms, tool_building_ms, llm_call_ms, ${bucketIndexSql("total_ms")} AS bucket
      FROM pipeline_traces
      WHERE ${rawFilter(k, "agent_id", "created_at")}
    ),
    hist AS (
      SELECT agent_id, hour_start, jsonb_object_agg(bucket::text, n) AS m
      FROM (SELECT agent_id, hour_start, bucket, count(*) AS n FROM src GROUP BY 1, 2, 3) b
      GROUP BY 1, 2
    )
    SELECT s.agent_id, s.hour_start,
      count(*)::int AS turns,
      count(s.total_ms)::int AS lat_count,
      COALESCE(sum(s.total_ms), 0)::bigint AS lat_sum_ms,
      COALESCE(max(s.total_ms), 0)::int AS lat_max_ms,
      ${denseBuckets("h.m")} AS lat_buckets,
      count(s.ttfb_ms)::int AS ttfb_count,
      COALESCE(sum(s.ttfb_ms), 0)::bigint AS ttfb_sum_ms,
      COALESCE(sum(s.context_prep_ms), 0)::bigint AS context_prep_sum_ms,
      count(s.context_prep_ms)::int AS context_prep_n,
      COALESCE(sum(s.tool_building_ms), 0)::bigint AS tool_building_sum_ms,
      count(s.tool_building_ms)::int AS tool_building_n,
      COALESCE(sum(s.llm_call_ms), 0)::bigint AS llm_call_sum_ms,
      count(s.llm_call_ms)::int AS llm_call_n
    FROM src s
    JOIN hist h ON h.agent_id = s.agent_id AND h.hour_start = s.hour_start
    GROUP BY s.agent_id, s.hour_start, h.m
  `;
}

function callsSelect(k: Keys): SQL {
  return sql`
    SELECT agent_id, ${hourOf("created_at")} AS hour_start, provider, model, call_type, tier,
      count(*)::int AS rows,
      (count(*) FILTER (WHERE outcome = 'ok'))::int AS answered,
      COALESCE(SUM(duration_ms) FILTER (WHERE outcome = 'ok'), 0)::bigint AS answered_dur_sum_ms,
      COALESCE(SUM(estimated_cost_usd::float8), 0)::float8 AS cost,
      COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
      COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
      COALESCE(SUM(cached_input_tokens), 0)::bigint AS cached_input_tokens,
      COALESCE(SUM(cache_creation_input_tokens), 0)::bigint AS cache_creation_input_tokens
    FROM ai_logs
    WHERE ${rawFilter(k, "agent_id", "created_at", true)}
    GROUP BY agent_id, ${hourOf("created_at")}, provider, model, call_type, tier
  `;
}

function channelsSelect(k: Keys): SQL {
  return sql`
    SELECT agent_id, hour_start, channel,
      sum(started)::int AS conversations_started,
      sum(msgs)::int AS messages,
      sum(user_msgs)::int AS user_messages
    FROM (
      SELECT i.id AS agent_id, ${hourOf("c.created_at")} AS hour_start, ${CHANNEL} AS channel,
             1 AS started, 0 AS msgs, 0 AS user_msgs
      FROM conversations c
      JOIN instances i ON i.slug = c.instance_id
      WHERE ${rawFilter(k, "i.id", "c.created_at")}
      UNION ALL
      SELECT i.id, ${hourOf("cm.created_at")}, ${CHANNEL},
             0, 1, (cm.role = 'user')::int
      FROM conversation_messages cm
      JOIN conversations c ON c.conversation_id = cm.conversation_id
      JOIN instances i ON i.slug = c.instance_id
      WHERE ${rawFilter(k, "i.id", "cm.created_at")}
    ) x
    GROUP BY agent_id, hour_start, channel
  `;
}

/** Tool-call rows (agent_id, tool, outcome, duration_ms, called_at) of the keys, from the events table. */
function toolCallsFromEvents(k: Keys): SQL {
  return sql`
    SELECT agent_id, tool, outcome, duration_ms, called_at
    FROM tool_call_events
    WHERE ${rawFilter(k, "agent_id", "called_at")}
  `;
}

/** The same rows, extracted from the messages' steps. */
function toolCallsFromSteps(k: Keys): SQL {
  const lo = new Date(k.from.getTime() - STEPS_MESSAGE_SLACK_MS).toISOString();
  const hi = new Date(k.to.getTime() + STEPS_MESSAGE_SLACK_MS).toISOString();
  const extracted = toolCallsFromStepsSql(
    sql`cm.created_at >= ${lo}::timestamptz AND cm.created_at < ${hi}::timestamptz ${agentOnly(k, "i.id")}`,
  );
  return sql`
    SELECT e.agent_id, e.tool, e.outcome, e.duration_ms, e.called_at
    FROM (${extracted}) e
    WHERE ${rawFilter(k, "e.agent_id", "e.called_at")}
  `;
}

function toolsSelect(calls: SQL): SQL {
  return sql`
    WITH src AS MATERIALIZED (
      SELECT agent_id, ${hourOf("called_at")} AS hour_start, tool, outcome, duration_ms,
             CASE WHEN duration_ms IS NOT NULL THEN ${bucketIndexSql("duration_ms")} END AS bucket
      FROM (${calls}) e
    ),
    hist AS (
      SELECT agent_id, hour_start, tool, outcome, jsonb_object_agg(bucket::text, n) AS m
      FROM (
        SELECT agent_id, hour_start, tool, outcome, bucket, count(*) AS n
        FROM src WHERE bucket IS NOT NULL GROUP BY 1, 2, 3, 4, 5
      ) b
      GROUP BY 1, 2, 3, 4
    )
    SELECT s.agent_id, s.hour_start, s.tool, s.outcome,
      count(*)::int AS calls,
      count(s.duration_ms)::int AS timed_calls,
      COALESCE(sum(s.duration_ms), 0)::bigint AS dur_sum_ms,
      ${denseBuckets("h.m")} AS dur_buckets
    FROM src s
    LEFT JOIN hist h ON h.agent_id = s.agent_id AND h.hour_start = s.hour_start AND h.tool = s.tool AND h.outcome = s.outcome
    GROUP BY s.agent_id, s.hour_start, s.tool, s.outcome, h.m
  `;
}

// ── The replacement of one table ─────────────────────────────────────

interface TableSpec {
  table: RollupTable;
  pk: readonly string[];
  /** Every column the aggregate yields besides the pk. */
  values: readonly string[];
  /** The agent column may be NULL (calls logged without an agent), so keys compare NULL-safely. */
  unownedAgent?: boolean;
}

const TABLE_SPECS: Record<RollupTable, TableSpec> = {
  analytics_hourly_turns: {
    table: "analytics_hourly_turns",
    pk: ["agent_id", "hour_start"],
    values: [
      "turns", "lat_count", "lat_sum_ms", "lat_max_ms", "lat_buckets", "ttfb_count", "ttfb_sum_ms",
      "context_prep_sum_ms", "context_prep_n", "tool_building_sum_ms", "tool_building_n", "llm_call_sum_ms", "llm_call_n",
    ],
  },
  analytics_hourly_calls: {
    table: "analytics_hourly_calls",
    pk: ["agent_id", "hour_start", "provider", "model", "call_type", "tier"],
    unownedAgent: true,
    values: [
      "rows", "answered", "answered_dur_sum_ms", "cost", "total_tokens", "prompt_tokens", "completion_tokens",
      "cached_input_tokens", "cache_creation_input_tokens",
    ],
  },
  analytics_hourly_channels: {
    table: "analytics_hourly_channels",
    pk: ["agent_id", "hour_start", "channel"],
    values: ["conversations_started", "messages", "user_messages"],
  },
  analytics_hourly_tools: {
    table: "analytics_hourly_tools",
    pk: ["agent_id", "hour_start", "tool", "outcome"],
    values: ["calls", "timed_calls", "dur_sum_ms", "dur_buckets"],
  },
};

async function replaceTable(
  tx: Pick<typeof db, "execute">,
  k: Keys,
  spec: TableSpec,
  aggregate: SQL,
): Promise<{ written: number; removed: number }> {
  const cols = [...spec.pk, ...spec.values];
  const list = sql.raw(cols.map((c) => `"${c}"`).join(", "));
  const upsertSet = sql.raw([...spec.values, "updated_at"]
    .map((c) => (c === "updated_at" ? `"updated_at" = now()` : `"${c}" = EXCLUDED."${c}"`)).join(", "));
  const pkList = sql.raw(spec.pk.map((c) => `"${c}"`).join(", "));
  const sameKey = sql.raw(spec.pk
    .map((c) => (spec.unownedAgent && c === "agent_id" ? `up."${c}" IS NOT DISTINCT FROM t."${c}"` : `up."${c}" = t."${c}"`))
    .join(" AND "));
  const table = sql.raw(`"${spec.table}"`);

  const [row] = (await tx.execute(sql`
    WITH agg AS (${aggregate}),
    up AS (
      INSERT INTO ${table} (${list}, "updated_at")
      SELECT ${list}, now() FROM agg
      ON CONFLICT (${pkList}) DO UPDATE SET ${upsertSet}
      RETURNING ${pkList}
    ),
    del AS (
      DELETE FROM ${table} t
      WHERE ${keyFilter(k, "t.agent_id", sql.raw("t.hour_start"), spec.unownedAgent)}
        AND NOT EXISTS (SELECT 1 FROM up WHERE ${sameKey})
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM up)::int AS written, (SELECT count(*) FROM del)::int AS removed
  `)) as unknown as Array<{ written: number; removed: number }>;
  return { written: row?.written ?? 0, removed: row?.removed ?? 0 };
}

/**
 * Recompute the rollups of the given keys from raw data. See the file comment.
 * Returns what was written and removed per table.
 */
export async function recomputeHours(
  request: RecomputeRequest,
  options: RecomputeOptions = {},
): Promise<RecomputeResult> {
  const empty = () => ({ written: 0, removed: 0 });
  const keys = normalise(request);
  if (!keys) {
    return {
      hours: 0,
      tables: {
        analytics_hourly_turns: empty(), analytics_hourly_calls: empty(),
        analytics_hourly_channels: empty(), analytics_hourly_tools: empty(),
      },
    };
  }

  const selected = new Set<RollupTable>(options.tables ?? ROLLUP_TABLES);
  await ensurePartitionsSerialized(ROLLUP_TABLES.filter((t) => selected.has(t)), keys.hours[0]!, keys.hours[keys.hours.length - 1]!);

  const toolCalls = options.toolsFrom === "steps" ? toolCallsFromSteps(keys) : toolCallsFromEvents(keys);
  const aggregates: Record<RollupTable, () => SQL> = {
    analytics_hourly_turns: () => turnsSelect(keys),
    analytics_hourly_calls: () => callsSelect(keys),
    analytics_hourly_channels: () => channelsSelect(keys),
    analytics_hourly_tools: () => toolsSelect(toolCalls),
  };
  const tables = await db.transaction(async (tx) => {
    // One lock per distinct hour, taken in hour order: the sorted subquery cannot be flattened away.
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext('analytics-rollup-hour:' || h))
      FROM (SELECT h FROM jsonb_array_elements_text(${keys.hoursJson}::jsonb) AS h ORDER BY h) ordered
    `);
    const out = {
      analytics_hourly_turns: empty(), analytics_hourly_calls: empty(),
      analytics_hourly_channels: empty(), analytics_hourly_tools: empty(),
    };
    for (const table of ROLLUP_TABLES) {
      if (selected.has(table)) out[table] = await replaceTable(tx, keys, TABLE_SPECS[table], aggregates[table]());
    }
    return out;
  });
  return { hours: keys.hours.length, tables };
}
