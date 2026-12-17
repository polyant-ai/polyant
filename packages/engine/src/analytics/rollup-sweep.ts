// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { createLogger } from "../utils/create-logger.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { hourStartUtc, recomputeHours, utcDayHours } from "./rollup-recompute.js";
import { recordToolCallEventsBetween, recordToolCallEventsSince } from "./tool-call-events.store.js";

const log = createLogger();

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Time the backfill may spend in one tick, checked between days: a day that has started
 * finishes. A 90-day history completes in a handful of ticks and a tick never holds the
 * lease for long.
 */
export const BACKFILL_BUDGET_MS = 60_000;

/**
 * Keeps the hourly rollups up to date from raw data. Run every few minutes by the Room
 * scheduler under the work lease "analytics:rollup-sweep" (exclusive across processes);
 * nothing in the turn path enqueues or records anything for it.
 *
 * Each tick has two steps.
 *
 * 1. Live. Record the tool calls of messages from the previous UTC hour on, then
 *    recompute the previous hour and the current one for every agent with raw rows in
 *    them. Hours older than that are consolidated: the live step never rewrites them.
 *    The recompute replaces an hour, so it would empty an hour whose raw rows are gone;
 *    here the raw rows are at most two hours old and retention is days, so it cannot.
 *
 * 2. Backfill, while `analytics_backfill_progress.finished_at` is null. The first tick
 *    stores `floor` (the UTC day of the oldest raw row) and `done_before` (the start of
 *    the live window); then it works backwards one UTC day at a time, recomputing the
 *    day's hours that lie before `done_before`, and moves `done_before` to the start of
 *    that day with a compare-and-set. It finishes when `done_before` reaches `floor`.
 *    All state is in that row, so a crash resumes at the day it was on.
 *
 *    Invariant against wiping valid rollups: a recompute replaces an hour, so a recompute
 *    of an hour whose raw ai_logs / pipeline_traces were purged by retention but whose
 *    rollups exist would delete them. The backfill therefore only recomputes hours
 *    strictly before `done_before` that no earlier pass has covered: `done_before` only
 *    decreases, a day is recomputed before `done_before` moves past it, and never again
 *    after. The first pass finds the rollups empty, so a purge cannot cost anything; hours
 *    after `done_before` belong to the live step. Two sweeps running a day at once write
 *    the same absolute rows, and only the one whose compare-and-set matches advances.
 *
 *    Tool calls: for days inside the events' retention the day's messages are recorded
 *    into `tool_call_events` first and the tools rollup reads them; older days read the
 *    tools straight from the messages' steps. Calls and turns of days whose ai_logs and
 *    pipeline_traces are already purged stay empty.
 */
export interface RollupSweepResult {
  /** Hours recomputed by the live step. */
  liveHours: number;
  /** UTC days recomputed by the backfill in this tick. */
  daysBackfilled: number;
  /** Whether the backfill is complete (before or by this tick). */
  backfillFinished: boolean;
}

export interface RollupSweepOptions {
  /** Backfill time budget for this tick; default `BACKFILL_BUDGET_MS`. */
  backfillBudgetMs?: number;
  /** The raw retention in days; default the platform's `analyticsRetentionDays`. */
  retentionDays?: number;
}

interface Progress {
  floor: Date | null;
  doneBefore: Date | null;
  finishedAt: Date | null;
}

const dayStartUtc = (d: Date) => new Date(Math.floor(d.getTime() / DAY_MS) * DAY_MS);

async function readProgress(): Promise<Progress | null> {
  const [row] = (await db.execute(sql`
    SELECT floor, done_before, finished_at FROM analytics_backfill_progress WHERE id = 1
  `)) as unknown as Array<{ floor: Date | string | null; done_before: Date | string | null; finished_at: Date | string | null }>;
  if (!row) return null;
  const d = (v: Date | string | null) => (v ? new Date(v) : null);
  return { floor: d(row.floor), doneBefore: d(row.done_before), finishedAt: d(row.finished_at) };
}

/** Create the progress row on the first tick; a concurrent first tick loses the insert and reads the winner's. */
async function initProgress(liveStart: Date, now: Date): Promise<Progress> {
  const [oldest] = (await db.execute(sql`
    SELECT least(
      (SELECT min(created_at) FROM conversations),
      (SELECT min(created_at) FROM conversation_messages),
      (SELECT min(created_at) FROM ai_logs),
      (SELECT min(created_at) FROM pipeline_traces)
    ) AS oldest
  `)) as unknown as Array<{ oldest: Date | string | null }>;
  const floor = oldest?.oldest ? dayStartUtc(new Date(oldest.oldest)) : null;
  // Nothing raw, or nothing before the live window: no backfill to do.
  const finishedAt = floor === null || floor >= liveStart ? now : null;
  await db.execute(sql`
    INSERT INTO analytics_backfill_progress (id, floor, done_before, finished_at)
    VALUES (1, ${floor?.toISOString() ?? null}::timestamptz, ${liveStart.toISOString()}::timestamptz,
            ${finishedAt?.toISOString() ?? null}::timestamptz)
    ON CONFLICT (id) DO NOTHING
  `);
  return (await readProgress())!;
}

/** Recompute the hours of one UTC day that lie before `doneBefore`. */
async function backfillDay(day: Date, doneBefore: Date, retentionCutoff: Date): Promise<void> {
  const hours = utcDayHours(day).filter((h) => h < doneBefore);
  // A day entirely inside the events' retention reads its tool calls from the events table;
  // the day holding the cutoff, and older ones, read them from the steps.
  if (day >= retentionCutoff) {
    await recordToolCallEventsBetween(day, new Date(day.getTime() + DAY_MS));
    await recomputeHours({ hours }, { toolsFrom: "events" });
  } else {
    await recomputeHours({ hours }, { toolsFrom: "steps" });
  }
}

/** Process days backwards until the budget is spent, the signal aborts or the floor is reached. Returns the days done. */
async function runBackfill(
  progress: Progress,
  retentionCutoff: Date,
  budgetMs: number,
  signal: AbortSignal | undefined,
): Promise<{ days: number; finished: boolean }> {
  const startedAt = Date.now();
  let { doneBefore } = progress;
  const floor = progress.floor!;
  let days = 0;
  while (doneBefore! > floor) {
    if (signal?.aborted) return { days, finished: false };
    // done_before is hour-aligned: the day to do is the one holding the instant just before it.
    const day = dayStartUtc(new Date(doneBefore!.getTime() - 1));
    await backfillDay(day, doneBefore!, retentionCutoff);
    const done = day <= floor;
    const [moved] = (await db.execute(sql`
      UPDATE analytics_backfill_progress
      SET done_before = ${day.toISOString()}::timestamptz,
          finished_at = CASE WHEN ${done}::boolean THEN now() ELSE finished_at END
      WHERE id = 1 AND done_before = ${doneBefore!.toISOString()}::timestamptz
      RETURNING done_before
    `)) as unknown as Array<{ done_before: Date | string }>;
    // Another sweep advanced it first: it has the state, this one stops.
    if (!moved) return { days, finished: false };
    days++;
    doneBefore = day;
    if (done) return { days, finished: true };
    if (Date.now() - startedAt >= budgetMs) return { days, finished: false };
  }
  return { days, finished: true };
}

/**
 * One tick of the sweep. `now` is a parameter so tests can place the live window; the
 * lease is the caller's. Errors are logged and end the tick: the next one retries.
 */
export async function runAnalyticsRollupSweep(
  now: Date,
  signal?: AbortSignal,
  options: RollupSweepOptions = {},
): Promise<RollupSweepResult> {
  const result: RollupSweepResult = { liveHours: 0, daysBackfilled: 0, backfillFinished: false };
  try {
    const thisHour = hourStartUtc(now);
    const liveStart = new Date(thisHour.getTime() - HOUR_MS);

    await recordToolCallEventsSince(liveStart);
    const live = await recomputeHours({ hours: [liveStart, thisHour] });
    result.liveHours = live.hours;

    let progress = await readProgress();
    if (!progress) progress = await initProgress(liveStart, now);
    if (progress.finishedAt) {
      result.backfillFinished = true;
    } else if (progress.floor && progress.doneBefore && !signal?.aborted) {
      const retentionDays = options.retentionDays ?? (await resolvePlatformSettings()).analyticsRetentionDays;
      const retentionCutoff = new Date(now.getTime() - retentionDays * DAY_MS);
      const backfill = await runBackfill(progress, retentionCutoff, options.backfillBudgetMs ?? BACKFILL_BUDGET_MS, signal);
      result.daysBackfilled = backfill.days;
      result.backfillFinished = backfill.finished;
    }
    log.info(
      "Scheduler",
      `analytics rollup sweep: ${result.liveHours} live hours, ${result.daysBackfilled} days backfilled, ` +
        `backfill ${result.backfillFinished ? "finished" : "pending"}`,
    );
  } catch (err) {
    log.error("Scheduler", "analytics rollup sweep failed, the next tick retries", err);
  }
  return result;
}
