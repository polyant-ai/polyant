// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { StepDetail } from "../conversations/schema.js";

const HOUR_MS = 3_600_000;

/** The minimal executor the marking needs: a transaction or the database. */
interface Executor {
  execute(query: ReturnType<typeof sql>): PromiseLike<unknown>;
}

/**
 * The UTC hours (hour starts, oldest first) that rows with these times would fall into
 * after their hour has closed: every hour before the start of the current UTC hour of
 * `now`. The sweep's live step recomputes the current and the previous hour on every tick,
 * but a write that computed its time just before an hour boundary and commits just after
 * it can land in an hour the live step has already moved past, so the current hour is the
 * only one that is never marked. The set is bounded by the rows written.
 */
export function lateHoursOf(times: Iterable<Date | null | undefined>, now: Date = new Date(Date.now())): Date[] {
  const cutoff = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const hours = new Set<number>();
  for (const t of times) {
    if (!t) continue;
    const ms = t.getTime();
    if (Number.isNaN(ms)) continue;
    const h = Math.floor(ms / HOUR_MS) * HOUR_MS;
    if (h < cutoff) hours.add(h);
  }
  return [...hours].sort((a, b) => a - b).map((h) => new Date(h));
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
 * Mark hours of a conversation's agent for the sweep to recompute, in the caller's
 * transaction. The agent is resolved in the same statement (conversation -> instance slug
 * -> instance id, as the tool-call extraction does); a conversation whose agent is gone
 * marks nothing. `marked_at` is moved on every call so the sweep can tell a mark it has
 * handled from one written meanwhile. The hours travel as one JSON parameter, so the
 * statement has a fixed number of binds whatever the write.
 */
export async function markLateHours(tx: Executor, conversationId: string, hours: readonly Date[]): Promise<void> {
  if (hours.length === 0) return;
  const hoursJson = JSON.stringify(hours.map((h) => h.toISOString()));
  await tx.execute(sql`
    INSERT INTO analytics_late_hours (agent_id, hour_start, marked_at)
    SELECT i.id, h.hour_start::timestamptz, clock_timestamp()
    FROM conversations c
    JOIN instances i ON i.slug = c.instance_id
    CROSS JOIN jsonb_array_elements_text(${hoursJson}::jsonb) AS h(hour_start)
    WHERE c.conversation_id = ${conversationId}
    ON CONFLICT (agent_id, hour_start) DO UPDATE SET marked_at = clock_timestamp()
  `);
}
