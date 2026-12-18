// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hourly analytics rollups: derived telemetry, rebuilt from raw data
 * (`pipeline_traces`, `ai_logs`, `conversations`, `conversation_messages`).
 *
 * Declared here for typing and for the schema snapshot only. Drizzle cannot
 * declare partitioning, so the tables are created by hand in
 * `0152_analytics_rollups.sql`: all but `analytics_backfill_progress` and `analytics_late_hours` are
 * `PARTITION BY RANGE` on their time column, one partition per UTC month
 * (`<table>_pYYYYMM`, see `partitions.ts`). The primary key of a partitioned
 * table includes the partition column.
 *
 * `hour_start` is the UTC start of the hour. Histogram arrays follow the bucket
 * edges in `latency-histogram.ts`.
 *
 * `ai_logs.provider/model/tier` are NOT NULL, so the `analytics_hourly_calls`
 * key columns need no empty-string stand-in for "none". `ai_logs.agent_id` is
 * nullable and so is the calls rollup's: platform totals count unowned calls.
 */

import { sql } from "drizzle-orm";
import {
  pgTable, uuid, text, integer, smallint, bigint, doublePrecision, timestamp, primaryKey, unique, index, check,
} from "drizzle-orm/pg-core";
import { agentIdentities } from "../instances/schema.js";

const bigCount = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);
const count = (name: string) => integer(name).notNull().default(0);
const histogram = (name: string) => integer(name).array().notNull().default(sql`'{}'::integer[]`);
const hourStart = () => timestamp("hour_start", { withTimezone: true }).notNull();
const agentId = () => uuid("agent_id").notNull().references(() => agentIdentities.id);
/** Calls the gateway logged without an agent have no owner: only the calls rollup holds them, under a NULL agent. */
const optionalAgentId = () => uuid("agent_id").references(() => agentIdentities.id);
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

export const analyticsHourlyTurns = pgTable(
  "analytics_hourly_turns",
  {
    agentId: agentId(),
    hourStart: hourStart(),
    turns: count("turns"),
    latCount: count("lat_count"),
    latSumMs: bigCount("lat_sum_ms"),
    latMaxMs: count("lat_max_ms"),
    latBuckets: histogram("lat_buckets"),
    ttfbCount: count("ttfb_count"),
    ttfbSumMs: bigCount("ttfb_sum_ms"),
    contextPrepSumMs: bigCount("context_prep_sum_ms"),
    contextPrepN: count("context_prep_n"),
    toolBuildingSumMs: bigCount("tool_building_sum_ms"),
    toolBuildingN: count("tool_building_n"),
    llmCallSumMs: bigCount("llm_call_sum_ms"),
    llmCallN: count("llm_call_n"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ name: "analytics_hourly_turns_pk", columns: [t.agentId, t.hourStart] })],
);

export const analyticsHourlyCalls = pgTable(
  "analytics_hourly_calls",
  {
    agentId: optionalAgentId(),
    hourStart: hourStart(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    callType: text("call_type").notNull(),
    tier: text("tier").notNull(),
    rows: count("rows"),
    answered: count("answered"),
    answeredDurSumMs: bigCount("answered_dur_sum_ms"),
    cost: doublePrecision("cost").notNull().default(0),
    totalTokens: bigCount("total_tokens"),
    promptTokens: bigCount("prompt_tokens"),
    completionTokens: bigCount("completion_tokens"),
    cachedInputTokens: bigCount("cached_input_tokens"),
    cacheCreationInputTokens: bigCount("cache_creation_input_tokens"),
    updatedAt: updatedAt(),
  },
  (t) => [
    // No primary key: the agent may be NULL (unowned calls), and NULLs must conflict with each other.
    unique("analytics_hourly_calls_uq")
      .on(t.agentId, t.hourStart, t.provider, t.model, t.callType, t.tier)
      .nullsNotDistinct(),
  ],
);

export const analyticsHourlyChannels = pgTable(
  "analytics_hourly_channels",
  {
    agentId: agentId(),
    hourStart: hourStart(),
    channel: text("channel").notNull(),
    conversationsStarted: count("conversations_started"),
    messages: count("messages"),
    userMessages: count("user_messages"),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ name: "analytics_hourly_channels_pk", columns: [t.agentId, t.hourStart, t.channel] })],
);

export const analyticsHourlyTools = pgTable(
  "analytics_hourly_tools",
  {
    agentId: agentId(),
    hourStart: hourStart(),
    tool: text("tool").notNull(),
    outcome: text("outcome").notNull(),
    calls: count("calls"),
    timedCalls: count("timed_calls"),
    durSumMs: bigCount("dur_sum_ms"),
    durBuckets: histogram("dur_buckets"),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "analytics_hourly_tools_pk", columns: [t.agentId, t.hourStart, t.tool, t.outcome] }),
  ],
);

/** One row per tool call of a turn. `outcome` is 'ok', 'error' or 'not_run'. */
export const toolCallEvents = pgTable(
  "tool_call_events",
  {
    agentId: agentId(),
    conversationId: text("conversation_id").notNull(),
    messageId: uuid("message_id").notNull(),
    callIndex: smallint("call_index").notNull(),
    tool: text("tool").notNull(),
    outcome: text("outcome").notNull(),
    durationMs: integer("duration_ms"),
    calledAt: timestamp("called_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: "tool_call_events_pk", columns: [t.messageId, t.callIndex, t.calledAt] }),
    index("idx_tool_call_events_agent_called").on(t.agentId, t.calledAt),
    index("idx_tool_call_events_conversation").on(t.conversationId),
  ],
);

/** Single row: how far the rollups have been backfilled (`done_before`, backwards) and kept live (`live_before`, forwards). */
export const analyticsBackfillProgress = pgTable(
  "analytics_backfill_progress",
  {
    id: smallint("id").primaryKey().default(1),
    floor: timestamp("floor", { withTimezone: true }),
    doneBefore: timestamp("done_before", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Every hour strictly before this is consolidated: the live step never rewrites it. */
    liveBefore: timestamp("live_before", { withTimezone: true }),
  },
  () => [check("analytics_backfill_progress_single_row", sql`id = 1`)],
);

/**
 * (agent, UTC hour) pairs that received a message-derived row (a message, a conversation's
 * tool call) after the live step had consolidated the hour: a turn longer than an hour, a
 * message queued for long, a write that committed after the hour ticked over. The write
 * path marks them; the sweep recomputes the channels and tools rollups of exactly those
 * pairs and deletes the mark only if `marked_at` is unchanged.
 */
export const analyticsLateHours = pgTable(
  "analytics_late_hours",
  {
    // No foreign key: a mark must never block the deletion of an agent; the sweep drops marks of gone agents.
    agentId: uuid("agent_id").notNull(),
    hourStart: hourStart(),
    markedAt: timestamp("marked_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ name: "analytics_late_hours_pk", columns: [t.agentId, t.hourStart] })],
);
