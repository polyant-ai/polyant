// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { createLogger } from "../utils/create-logger.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { hourStartUtc, recomputeHours, utcDayHours } from "./rollup-recompute.js";
import { recordToolCallEventsSince } from "./tool-call-events.store.js";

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
 * Two watermarks in the single row of `analytics_backfill_progress` say which hours are
 * consolidated, that is, never recomputed again:
 * - `live_before`: every hour strictly before it. It only increases.
 * - `done_before`: every hour from `floor` (the UTC day of the oldest raw row) up to it,
 *   once the backfill has passed it. It only decreases. The first tick sets both to the
 *   start of the previous UTC hour, so no hour falls between the live step and the backfill.
 *
 * A recompute replaces an hour, so recomputing an hour whose raw ai_logs / pipeline_traces
 * retention has purged, while rollups for it exist, would delete valid rollups. Each step
 * therefore only recomputes hours not yet consolidated: the live step only hours at or after
 * `live_before` (and it moves `live_before` forward only past what it has recomputed), the
 * backfill only hours strictly before `done_before` (and it moves that back only past what
 * it has recomputed). An hour is recomputed by one step, in the window that step owns, and
 * once its watermark has passed it nothing rewrites it. In the backfill's first pass the
 * rollups are empty, so a purge cannot cost anything either.
 *
 * 1. Live. From `live_before` (the previous UTC hour on the first tick) through the current
 *    hour, oldest first, one UTC day at a time: record the tool calls of the messages in the
 *    span, recompute the day's hours for every agent with raw rows in them, then advance
 *    `live_before` with a compare-and-set to the smaller of the previous hour's start and the
 *    end of what was recomputed. The previous and the current hour stay open for the next
 *    tick, which recomputes them again. After an outage the catch-up runs over as many ticks
 *    as the time budget needs, so no hour stays empty while its raw rows exist. Tool calls
 *    come from `tool_call_events` for hours at or after the raw retention cutoff and from the
 *    messages' steps for older ones; calls and turns get whatever raw rows remain.
 *    Within the retention window (days) the live step cannot wipe a rollup.
 *
 * 2. Late hours. A row can land in an hour the live step has already consolidated: a user
 *    message is stored at the end of its turn stamped with its arrival, a tool call with its
 *    start, so a turn (or a queue wait) longer than about an hour writes into the past, and a
 *    write that computed its time just before an hour boundary can commit just after it. The
 *    conversation store marks every (agent, hour) before the current hour that a write
 *    touches in `analytics_late_hours`, in the transaction of the insert. Each tick reads the
 *    marks after the live step: a mark at or after `live_before`, before the raw retention
 *    cutoff, or inside the part the unfinished backfill has still to do (`floor` up to
 *    `done_before`) is only deleted (a step that owns the hour covers it, or a recompute would
 *    wipe rollups whose raw data retention has purged); any other pair is recomputed from the
 *    steps, and its mark deleted only if `marked_at` is still the value read, so a mark
 *    written meanwhile survives to the next tick. Only the channels and tools rollups of the
 *    marked agent and hour are rebuilt: turns and calls are never written late and their raw
 *    rows may be purged, and another agent's figures are none of the mark's business.
 *
 * 3. Backfill, while `finished_at` is null and the live step is caught up. The first tick
 *    stores `floor` and `done_before`; then it works backwards one UTC day at a time,
 *    recomputing the day's hours before `done_before`, and moves `done_before` to the start
 *    of that day with a compare-and-set. It finishes when `done_before` reaches `floor`. All
 *    state is in the row, so a crash resumes at the day it was on, and two sweeps running a
 *    day at once write the same absolute rows while only the one whose compare-and-set
 *    matches advances. The backfill never writes `tool_call_events`: it reads the
 *    tools straight from the steps, whatever the day's age.
 *
 * Each tick spends at most `BACKFILL_BUDGET_MS` on the steps, checked between days; a day
 * that has started finishes.
 */
export interface RollupSweepResult {
  /** Hours recomputed by the live step (more than two while it catches up after an outage). */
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
  liveBefore: Date | null;
}

const dayStartUtc = (d: Date) => new Date(Math.floor(d.getTime() / DAY_MS) * DAY_MS);

async function readProgress(): Promise<Progress | null> {
  const [row] = (await db.execute(sql`
    SELECT floor, done_before, finished_at, live_before FROM analytics_backfill_progress WHERE id = 1
  `)) as unknown as Array<{
    floor: Date | string | null; done_before: Date | string | null; finished_at: Date | string | null; live_before: Date | string | null;
  }>;
  if (!row) return null;
  const d = (v: Date | string | null) => (v ? new Date(v) : null);
  return { floor: d(row.floor), doneBefore: d(row.done_before), finishedAt: d(row.finished_at), liveBefore: d(row.live_before) };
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
    INSERT INTO analytics_backfill_progress (id, floor, done_before, finished_at, live_before)
    VALUES (1, ${floor?.toISOString() ?? null}::timestamptz, ${liveStart.toISOString()}::timestamptz,
            ${finishedAt?.toISOString() ?? null}::timestamptz, ${liveStart.toISOString()}::timestamptz)
    ON CONFLICT (id) DO NOTHING
  `);
  return (await readProgress())!;
}

/** Recompute the hours of one UTC day that lie before `doneBefore`, reading the tools from the steps. */
async function backfillDay(day: Date, doneBefore: Date): Promise<void> {
  const hours = utcDayHours(day).filter((h) => h < doneBefore);
  await recomputeHours({ hours }, { toolsFrom: "steps" });
}

/** Process days backwards until the budget is spent, the signal aborts or the floor is reached. Returns the days done. */
async function runBackfill(
  progress: Progress,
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
    await backfillDay(day, doneBefore!);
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

/** The hours of `[from, to)`, both hour-aligned. */
function hoursBetween(from: Date, to: Date): Date[] {
  const hours: Date[] = [];
  for (let t = from.getTime(); t < to.getTime(); t += HOUR_MS) hours.push(new Date(t));
  return hours;
}

/**
 * The live step: recompute every hour from `live_before` through the current hour, oldest
 * first, a UTC day at a time, advancing `live_before` after each chunk. Returns the hours
 * recomputed and whether it reached the current hour.
 */
async function runLive(
  liveBefore: Date,
  thisHour: Date,
  retentionCutoff: Date,
  budgetMs: number,
  startedAt: number,
  signal: AbortSignal | undefined,
): Promise<{ hours: number; caughtUp: boolean }> {
  const openStart = new Date(thisHour.getTime() - HOUR_MS);
  const end = new Date(thisHour.getTime() + HOUR_MS);
  let current = hourStartUtc(liveBefore);
  let cursor = current;
  if (cursor >= end) return { hours: 0, caughtUp: true };

  // Recorded for the whole span first: a call is stamped with its start, which can lie in the
  // hour before its message, an hour an earlier chunk has already recomputed.
  await recordToolCallEventsSince(cursor > retentionCutoff ? cursor : retentionCutoff);

  let hours = 0;
  while (cursor < end) {
    const chunkEnd = new Date(Math.min(dayStartUtc(cursor).getTime() + DAY_MS, end.getTime()));
    const chunk = await recomputeHours(
      { hours: hoursBetween(cursor, chunkEnd) },
      { toolsFrom: cursor >= retentionCutoff ? "events" : "steps" },
    );
    hours += chunk.hours;
    const next = new Date(Math.max(current.getTime(), Math.min(openStart.getTime(), chunkEnd.getTime())));
    const [moved] = (await db.execute(sql`
      UPDATE analytics_backfill_progress SET live_before = ${next.toISOString()}::timestamptz
      WHERE id = 1 AND COALESCE(live_before, ${current.toISOString()}::timestamptz) = ${current.toISOString()}::timestamptz
      RETURNING live_before
    `)) as unknown as Array<unknown>;
    // Another sweep advanced it first: it has the state, this one stops.
    if (!moved) return { hours, caughtUp: false };
    current = next;
    cursor = chunkEnd;
    if (cursor < end && (signal?.aborted || Date.now() - startedAt >= budgetMs)) return { hours, caughtUp: false };
  }
  return { hours, caughtUp: true };
}

/**
 * The late-hours step: recompute the marked (agent, hour) pairs no step owns, for the tables
 * derived from messages only, and clear the marks. Returns the pairs recomputed.
 *
 * Turns and calls are never written late (a trace is stamped at its insert, an AI log too),
 * and their raw rows may already be purged, so a late recompute must not touch them.
 */
async function runLate(
  liveBefore: Date,
  progress: Progress,
  retentionCutoff: Date,
  signal: AbortSignal | undefined,
): Promise<number> {
  const rows = (await db.execute(sql`
    SELECT agent_id, hour_start, marked_at::text AS marked_at FROM analytics_late_hours ORDER BY hour_start LIMIT 100
  `)) as unknown as Array<{ agent_id: string; hour_start: Date | string; marked_at: string }>;
  if (rows.length === 0) return 0;
  // The progress row may have moved since the tick began (the live step advanced it).
  const [fresh] = (await db.execute(sql`SELECT floor, live_before, done_before, finished_at FROM analytics_backfill_progress WHERE id = 1`)) as unknown as Array<{
    floor: Date | string | null; live_before: Date | string | null; done_before: Date | string | null; finished_at: Date | string | null;
  }>;
  const liveEdge = fresh?.live_before ? new Date(fresh.live_before) : liveBefore;
  const backfillPending = !(fresh ? fresh.finished_at : progress.finishedAt);
  const doneBefore = fresh?.done_before ? new Date(fresh.done_before) : progress.doneBefore;
  const floor = fresh?.floor ? new Date(fresh.floor) : progress.floor;

  // `marked_at` is read as text to keep its microseconds for the compare below.
  const marks = rows.map((r) => ({ agentId: r.agent_id, hour: new Date(r.hour_start), markedAt: r.marked_at }));
  // The unfinished backfill owns [floor, done_before) only: an hour before the floor has
  // no step coming for it, so it is recomputed here when raw data still exists.
  const inBackfill = (h: Date) =>
    backfillPending && (doneBefore === null || floor === null || (h >= floor && h < doneBefore));
  const owned = (h: Date) => h >= liveEdge || h < retentionCutoff || inBackfill(h);
  const toRecompute = marks.filter((m) => !owned(m.hour));
  if (toRecompute.length > 0 && signal?.aborted) return 0;
  if (toRecompute.length > 0) {
    await recomputeHours(
      { pairs: toRecompute.map((m) => ({ agentId: m.agentId, hour: m.hour })) },
      { toolsFrom: "steps", tables: ["analytics_hourly_channels", "analytics_hourly_tools"] },
    );
  }
  for (const m of marks) {
    // A mark re-upserted since the read has a new `marked_at` and survives.
    await db.execute(sql`
      DELETE FROM analytics_late_hours
      WHERE agent_id = ${m.agentId}::uuid AND hour_start = ${m.hour.toISOString()}::timestamptz
        AND marked_at = ${m.markedAt}::timestamptz
    `);
  }
  return toRecompute.length;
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
    const startedAt = Date.now();
    const thisHour = hourStartUtc(now);
    const liveStart = new Date(thisHour.getTime() - HOUR_MS);
    const retentionDays = options.retentionDays ?? (await resolvePlatformSettings()).analyticsRetentionDays;
    const retentionCutoff = new Date(now.getTime() - retentionDays * DAY_MS);
    const budgetMs = options.backfillBudgetMs ?? BACKFILL_BUDGET_MS;

    const progress = (await readProgress()) ?? (await initProgress(liveStart, now));
    // A row from before the live watermark existed: start it at the previous hour.
    const live = await runLive(progress.liveBefore ?? liveStart, thisHour, retentionCutoff, budgetMs, startedAt, signal);
    result.liveHours = live.hours;
    if (!signal?.aborted && Date.now() - startedAt < budgetMs) {
      await runLate(progress.liveBefore ?? liveStart, progress, retentionCutoff, signal);
    }

    if (progress.finishedAt) {
      result.backfillFinished = true;
    } else if (live.caughtUp && progress.floor && progress.doneBefore && !signal?.aborted) {
      const backfill = await runBackfill(progress, Math.max(0, budgetMs - (Date.now() - startedAt)), signal);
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
