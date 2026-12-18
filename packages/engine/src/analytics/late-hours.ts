// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { StepDetail } from "../conversations/schema.js";

const HOUR_MS = 3_600_000;
/** At most this many hours are marked by one write; the oldest are kept. */
const MAX_MARKED_HOURS = 48;

/** The minimal executor the marking needs: a transaction or the database. */
interface Executor {
  execute(query: ReturnType<typeof sql>): PromiseLike<unknown>;
}

/**
 * The UTC hours (hour starts, oldest first) that rows with these times would fall into
 * after the rollup sweep has consolidated them: every hour before the start of the previous
 * UTC hour of `now`. Empty on the happy path.
 */
export function lateHoursOf(times: Iterable<Date | null | undefined>, now: Date = new Date(Date.now())): Date[] {
  const cutoff = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - HOUR_MS;
  const hours = new Set<number>();
  for (const t of times) {
    if (!t) continue;
    const ms = t.getTime();
    if (Number.isNaN(ms)) continue;
    const h = Math.floor(ms / HOUR_MS) * HOUR_MS;
    if (h < cutoff) hours.add(h);
  }
  return [...hours].sort((a, b) => a - b).slice(0, MAX_MARKED_HOURS).map((h) => new Date(h));
}

/** The times a message row contributes to the rollups: its own and its tool calls' start. */
export function messageTimes(createdAt: Date | undefined, steps: StepDetail[] | undefined): Array<Date | undefined> {
  const times: Array<Date | undefined> = [createdAt];
  for (const step of steps ?? []) {
    for (const call of step.toolCalls ?? []) {
      if (call.startedAt) times.push(new Date(call.startedAt));
    }
  }
  return times;
}

/**
 * Mark hours the sweep must recompute, in the caller's transaction. `marked_at` is moved
 * on every call so the sweep can tell a mark it has handled from one written meanwhile.
 */
export async function markLateHours(tx: Executor, hours: readonly Date[]): Promise<void> {
  if (hours.length === 0) return;
  const values = sql.join(hours.map((h) => sql`(${h.toISOString()}::timestamptz, clock_timestamp())`), sql`, `);
  await tx.execute(sql`
    INSERT INTO analytics_late_hours (hour_start, marked_at) VALUES ${values}
    ON CONFLICT (hour_start) DO UPDATE SET marked_at = clock_timestamp()
  `);
}
