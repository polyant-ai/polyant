// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Daily housekeeping for the tables that grow with traffic rather than with
 * configuration.
 *
 * Retention existed for exactly the two tables somebody had already watched grow
 * — `ai_logs` and `pipeline_traces`. Four more grow the same way and had no
 * policy at all: `tool_audit_logs` (one row per tool call, holding the tool's
 * arguments and its serialized output), `hook_executions` (one row per hook
 * firing), `scheduled_task_runs` (one row per run) and the completed half of
 * `event_backlog`. Those four are also what the heaviest analytics aggregations
 * read, so their unbounded growth is felt on the dashboard before it is felt on
 * disk.
 *
 * NOT included, deliberately: `conversation_messages`, `memories` and the
 * knowledge tables. Those are product data, not telemetry — ageing them out
 * would change what the product does, which is a decision for an operator and
 * not for a housekeeping job. The same holds for what debug mode records beside
 * a conversation (`conversation_messages.debug_payload`, `model_exchanges`): it
 * goes with its conversation. Only unlinked exchanges or those left behind
 * after their agent was deleted age out with `ai_logs`.
 *
 * Pure functions, no scheduling and no side-state: they are wired into the
 * existing daily branch of `RoomScheduler` so there is no second timer.
 */

import { sql, type SQL } from "drizzle-orm";
import { ALL_TENANTS } from "../authz/scope-filter.js";
import type { InstanceUuid } from "../instances/identifiers.js";
import { db } from "../database/client.js";
import { DELIVERY_KEY_TTL } from "../webhooks/webhook-deliveries.store.js";
import { INBOUND_DELIVERY_TTL } from "../channels/inbound-dedupe.js";
import { deleteEndedSlugQuarantines } from "../instances/slug-quarantine.js";
import { deleteExpiredRefreshClaims } from "../server/oauth/refresh-claim.js";
import { deleteExpiredA2aTasks } from "../server/a2a/postgres-task.store.js";
import { createLogger } from "../utils/create-logger.js";
import {
  PARTITIONED_TABLES, ROLLUP_HORIZON_MONTHS, dropPartitionsBefore, ensurePartitionsSerialized, monthPartitionName, withPartitionsLock,
} from "./partitions.js";
import { ROLLUP_TABLES } from "./rollup-recompute.js";

const log = createLogger();

export interface AnalyticsCleanupResult {
  aiLogsDeleted: number;
  pipelineTracesDeleted: number;
  toolAuditLogsDeleted: number;
  hookExecutionsDeleted: number;
  scheduledTaskRunsDeleted: number;
  eventBacklogDeleted: number;
  modelExchangesDeleted: number;
  /** Shared prompt and tool blobs no remaining exchange can reference (`model_exchange_blobs`). */
  exchangeBlobsDeleted: number;
  webhookDeliveriesDeleted: number;
  inboundDeliveriesDeleted: number;
  activeTriggersDeleted: number;
  toolArtifactsDeleted: number;
  throttleBucketsDeleted: number;
  /** Slugs of deleted agents whose quarantine is over (`freed_agent_slugs`). */
  endedSlugQuarantinesDeleted: number;
  /** OAuth refresh claims left past their expiry by a refresh that crashed (`oauth_refresh_claims`). */
  expiredRefreshClaimsDeleted: number;
  /** A2A tasks past their expiry (`a2a_tasks`); each new task drops them too. */
  expiredA2aTasksDeleted: number;
  /** Monthly partitions of the analytics tables ensured ahead (`analytics_hourly_*`, `tool_call_events`). */
  partitionsCreated: number;
  /** Partitions dropped: `tool_call_events` past retention, rollup tables past their horizon. */
  partitionsDropped: number;
  /** `tool_call_events` rows past retention deleted from the month the cutoff falls in. */
  toolCallEventsDeleted: number;
  cutoff: Date;
}

/** Compute the cutoff date (now - retentionDays). */
export function computeCutoff(retentionDays: number, now: Date = new Date()): Date {
  const ms = retentionDays * 24 * 60 * 60 * 1000;
  return new Date(now.getTime() - ms);
}

/** Rows deleted per statement: each statement stays far under the main pool's per-statement cap. */
const DELETE_BATCH = 5000;

/**
 * Delete the rows `where` selects, a batch per statement, and report how many,
 * WITHOUT materialising their ids.
 *
 * One statement over the whole backlog meets the per-statement cap of the main
 * pool on a large installation (a shortened retention, a table never trimmed),
 * and rolls back everything it did: the next try, a day later, has more to do.
 * Batches commit as they go, so a run that stops still leaves less behind.
 */
async function deleteInBatches(table: string, where: SQL, signal?: AbortSignal): Promise<number> {
  const target = sql.identifier(table);
  let deleted = 0;
  for (;;) {
    // A pass whose lease was lost stops between batches: another holder may run it now.
    signal?.throwIfAborted();
    const result = await db.execute(sql`
      delete from ${target} where ctid = any(array(
        select ctid from ${target} where ${where} limit ${DELETE_BATCH}
      ))`);
    const count = (result as unknown as { count?: number }).count ?? 0;
    deleted += count;
    if (count < DELETE_BATCH) return deleted;
  }
}

async function deleteOlderThan(table: string, column: string, cutoff: Date, signal?: AbortSignal): Promise<number> {
  // The cutoff goes in as an ISO STRING with an explicit cast, not as a Date.
  // Drizzle's typed builder knows a column is `timestamptz` and serializes for
  // you; raw SQL does not, and postgres.js rejects a Date parameter outright
  // ("The 'string' argument must be ... Received an instance of Date").
  return deleteInBatches(table, sql`${sql.identifier(column)} < ${cutoff.toISOString()}::timestamptz`, signal);
}

/** The daily job spans every agent. A targeted purge must name one permanent identity. */
export async function purgeAgentHistory(
  agent: InstanceUuid | typeof ALL_TENANTS,
  cutoff: Date,
  signal?: AbortSignal,
) {
  const owner = agent === ALL_TENANTS ? sql`` : sql`and agent_id = ${agent}`;
  const expired = sql`created_at < ${cutoff.toISOString()}::timestamptz ${owner}`;
  const [aiLogsDeleted, pipelineTracesDeleted, toolAuditLogsDeleted, hookExecutionsDeleted, modelExchangesDeleted] =
    await Promise.all([
      deleteInBatches("ai_logs", expired, signal),
      deleteInBatches("pipeline_traces", expired, signal),
      deleteInBatches("tool_audit_logs", expired, signal),
      deleteInBatches("hook_executions", expired, signal),
      deleteInBatches("model_exchanges", sql`${expired} and (
        conversation_id is null or agent_id is null or agent_id in (select id from agent_identities where deleted_at is not null)
      )`, signal),
    ]);
  return { aiLogsDeleted, pipelineTracesDeleted, toolAuditLogsDeleted, hookExecutionsDeleted, modelExchangesDeleted };
}

/**
 * Delete the blobs no exchange can reference. A write refreshes `last_used_at`
 * at most an hour late, and every exchange row is inserted after the blob it
 * references was written, so a blob whose `last_used_at` plus that hour is
 * older than the agent's oldest exchange has none left; so does an old blob of
 * an agent with no exchanges at all. The row of a blob just written may not be
 * there yet, whatever the agent's other exchanges say. Each attempt to insert
 * it writes the blob again, so the wait is one statement's: an hour covers it.
 */
export function sweepExchangeBlobs(signal?: AbortSignal): Promise<number> {
  return deleteInBatches(
    "model_exchange_blobs",
    // `least` skips the null of an agent with no exchanges.
    sql`last_used_at + interval '1 hour' < least(
      (select min(e.created_at) from model_exchanges e where e.agent_id = model_exchange_blobs.agent_id),
      now() - interval '1 hour'
    )`,
    signal,
  );
}

/**
 * Runs age out by `started_at` (this table has no `created_at`), except the one
 * in progress: its outcome is still to be written on the row. A run marked
 * `running` whose task is not was abandoned, and ages out like the others.
 */
export function deleteOldScheduledTaskRuns(cutoff: Date, signal?: AbortSignal): Promise<number> {
  return deleteInBatches(
    "scheduled_task_runs",
    sql`started_at < ${cutoff.toISOString()}::timestamptz and not (status = 'running' and exists (
      select 1 from scheduled_tasks t where t.id = scheduled_task_runs.task_id and t.last_run_status = 'running'
    ))`,
    signal,
  );
}

/**
 * Only COMPLETED backlog events age out.
 *
 * `pending` is work still queued, and `processing` may be a zombie from a prior
 * crash that the Room tick requeues once its lease expires — deleting either
 * by age would silently drop events the system still owes an answer for.
 */
export function deleteOldCompletedBacklog(cutoff: Date, signal?: AbortSignal): Promise<number> {
  return deleteInBatches("event_backlog", sql`status = 'completed' and created_at < ${cutoff.toISOString()}::timestamptz`, signal);
}

/** Forget the webhook delivery keys past their window, for every source, a batch per statement. */
export function deleteExpiredWebhookDeliveries(signal?: AbortSignal): Promise<number> {
  return deleteInBatches("webhook_deliveries", sql`received_at < now() - ${DELIVERY_KEY_TTL}::interval`, signal);
}

/** Forget the channel delivery ids past their window, a batch per statement. */
export function deleteExpiredInboundDeliveries(signal?: AbortSignal): Promise<number> {
  return deleteInBatches("inbound_deliveries", sql`received_at < now() - ${INBOUND_DELIVERY_TTL}::interval`, signal);
}

/** Forget the webhook trigger routings past their day, a batch per statement. */
export function deleteExpiredActiveTriggers(signal?: AbortSignal): Promise<number> {
  return deleteInBatches("active_triggers", sql`expires_at < now()`, signal);
}

/** Drop the tool artifacts nobody took before they expired (every put drops them too). */
export function deleteExpiredToolArtifacts(signal?: AbortSignal): Promise<number> {
  return deleteInBatches("tool_artifacts", sql`expires_at < now()`, signal);
}

/** Drop the shared throttle buckets whose window and block are both over. */
export function deleteIdleThrottleBuckets(signal?: AbortSignal): Promise<number> {
  return deleteInBatches(
    "throttle_buckets",
    sql`window_ends_at < now() and (blocked_until is null or blocked_until < now())`,
    signal,
  );
}

/** Months ahead of the current one whose partitions each run makes sure exist. */
const PARTITIONS_AHEAD = 3;

const monthStart = (d: Date, offset = 0): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));

async function countPartitions(): Promise<number> {
  const [{ n }] = (await db.execute(sql`
    select count(*)::int as n from pg_inherits i
    where i.inhparent = any(array[${sql.join(PARTITIONED_TABLES.map((t) => sql`${t}::regclass`), sql`, `)}])`,
  )) as unknown as Array<{ n: number }>;
  return n;
}

/**
 * Keep the partitioned analytics tables in shape: partitions for the current
 * month through +3 exist; `tool_call_events` follows the raw retention (whole
 * months past the cutoff are dropped, the rows older than the cutoff inside the
 * month it falls in are deleted); the hourly rollup tables keep
 * `ROLLUP_HORIZON_MONTHS` months. Each step is isolated: one failing is logged
 * and does not stop the others.
 */
export async function maintainAnalyticsPartitions(
  retentionDays: number,
  signal?: AbortSignal,
  now: Date = new Date(),
): Promise<Pick<AnalyticsCleanupResult, "partitionsCreated" | "partitionsDropped" | "toolCallEventsDeleted">> {
  const result = { partitionsCreated: 0, partitionsDropped: 0, toolCallEventsDeleted: 0 };
  const step = async (what: string, run: () => Promise<void>) => {
    signal?.throwIfAborted();
    try {
      await run();
    } catch (err) {
      if (signal?.aborted) throw err;
      log.error("Scheduler", `analytics partition maintenance failed (${what})`, err);
    }
  };

  await step("create partitions ahead", async () => {
    const before = await countPartitions();
    await ensurePartitionsSerialized(PARTITIONED_TABLES, monthStart(now), monthStart(now, PARTITIONS_AHEAD));
    result.partitionsCreated = Math.max(0, (await countPartitions()) - before);
  });

  const cutoff = computeCutoff(retentionDays, now);
  await step("tool_call_events retention", async () => {
    result.partitionsDropped += (
      await withPartitionsLock((tx) => dropPartitionsBefore("tool_call_events", monthStart(cutoff), tx))
    ).length;
    // Rows are deleted inside the one partition holding the cutoff: `ctid` is only unique within a table.
    const partition = monthPartitionName("tool_call_events", cutoff);
    const [{ exists }] = (await db.execute(
      sql`select to_regclass(${`public.${partition}`}) is not null as exists`,
    )) as unknown as Array<{ exists: boolean }>;
    if (exists) {
      result.toolCallEventsDeleted = await deleteOlderThan(partition, "called_at", cutoff, signal);
    }
  });

  await step("rollup horizon", async () => {
    const horizon = monthStart(now, -ROLLUP_HORIZON_MONTHS);
    for (const table of ROLLUP_TABLES) {
      result.partitionsDropped += (await withPartitionsLock((tx) => dropPartitionsBefore(table, horizon, tx))).length;
    }
  });

  return result;
}

/**
 * Run a full cleanup pass. Safe to call repeatedly (idempotent). `signal` stops it
 * between batches (the pass's lease was lost).
 */
export async function runAnalyticsCleanup(retentionDays: number, signal?: AbortSignal): Promise<AnalyticsCleanupResult> {
  const cutoff = computeCutoff(retentionDays);
  const [
    history,
    scheduledTaskRunsDeleted,
    eventBacklogDeleted,
    webhookDeliveriesDeleted,
    inboundDeliveriesDeleted,
    activeTriggersDeleted,
    toolArtifactsDeleted,
    throttleBucketsDeleted,
    endedSlugQuarantinesDeleted,
    expiredRefreshClaimsDeleted,
    expiredA2aTasksDeleted,
    partitions,
  ] = await Promise.all([
    purgeAgentHistory(ALL_TENANTS, cutoff, signal).then(async (purged) => ({
      ...purged,
      // After the exchanges it may have just removed.
      exchangeBlobsDeleted: await sweepExchangeBlobs(signal),
    })),
    deleteOldScheduledTaskRuns(cutoff, signal),
    deleteOldCompletedBacklog(cutoff, signal),
    deleteExpiredWebhookDeliveries(signal),
    deleteExpiredInboundDeliveries(signal),
    deleteExpiredActiveTriggers(signal),
    deleteExpiredToolArtifacts(signal),
    deleteIdleThrottleBuckets(signal),
    deleteEndedSlugQuarantines(db),
    deleteExpiredRefreshClaims(),
    deleteExpiredA2aTasks(),
    maintainAnalyticsPartitions(retentionDays, signal),
  ]);
  return {
    ...history,
    scheduledTaskRunsDeleted,
    eventBacklogDeleted,
    webhookDeliveriesDeleted,
    inboundDeliveriesDeleted,
    activeTriggersDeleted,
    toolArtifactsDeleted,
    throttleBucketsDeleted,
    endedSlugQuarantinesDeleted,
    expiredRefreshClaimsDeleted,
    expiredA2aTasksDeleted,
    ...partitions,
    cutoff,
  };
}
