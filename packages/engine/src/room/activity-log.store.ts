// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, lte, sql, desc, inArray } from "drizzle-orm";
import { db } from "../database/client.js";
import { roomActivityLog } from "./room.schema.js";
import { asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";

export interface ActivityEntry {
  id: string;
  instanceId: InstanceUuid;
  logDate: string;
  logType: string;
  content: string;
  eventCount: number;
}

export async function appendDailyLog(instanceId: InstanceUuid, content: string, eventCount: number): Promise<void> {
  const today = new Date().toISOString().split("T")[0];

  await db
    .insert(roomActivityLog)
    .values({ instanceId, logDate: today, logType: "daily", content, eventCount })
    .onConflictDoUpdate({
      target: [roomActivityLog.instanceId, roomActivityLog.logDate, roomActivityLog.logType],
      set: {
        content: sql`${roomActivityLog.content} || E'\n\n' || ${content}`,
        eventCount: sql`${roomActivityLog.eventCount} + ${eventCount}`,
      },
    });
}

export async function listActivity(
  instanceId: InstanceUuid,
  opts: { logType?: string; limit?: number; offset?: number },
): Promise<ActivityEntry[]> {
  const conditions = [eq(roomActivityLog.instanceId, instanceId)];
  if (opts.logType) conditions.push(eq(roomActivityLog.logType, opts.logType));

  const rows = await db
    .select()
    .from(roomActivityLog)
    .where(and(...conditions))
    .orderBy(desc(roomActivityLog.logDate))
    .limit(opts.limit ?? 50)
    .offset(opts.offset ?? 0);

  return rows.map((r) => ({ ...r, instanceId: asInstanceUuid(r.instanceId) })) as ActivityEntry[];
}

export async function compactActivityLog(instanceId: InstanceUuid, signal?: AbortSignal): Promise<void> {
  const now = new Date();
  signal?.throwIfAborted();

  const twelveMonthsAgo = new Date(now);
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
  await db
    .delete(roomActivityLog)
    .where(
      and(
        eq(roomActivityLog.instanceId, instanceId),
        eq(roomActivityLog.logType, "monthly"),
        lte(roomActivityLog.logDate, twelveMonthsAgo.toISOString().split("T")[0]),
      ),
    );

  const fourWeeksAgo = new Date(now);
  fourWeeksAgo.setDate(fourWeeksAgo.getDate() - 28);
  signal?.throwIfAborted();
  await compactEntries(instanceId, "weekly", fourWeeksAgo, "monthly", signal);

  const sevenDaysAgo = new Date(now);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  signal?.throwIfAborted();
  await compactEntries(instanceId, "daily", sevenDaysAgo, "weekly", signal);
}

/**
 * Merge the `fromType` entries up to `olderThan` into one `toType` entry. The
 * agent's row and then the entries are locked as they are read, so a second pass
 * over the same Room waits and then finds nothing left to merge, and deleting the
 * agent meanwhile waits for the pass instead of deadlocking with it; an entry of
 * `toType` already on that date takes the merged text after its own. `signal` stops the pass before it writes.
 */
async function compactEntries(
  instanceId: InstanceUuid,
  fromType: string,
  olderThan: Date,
  toType: string,
  signal?: AbortSignal,
): Promise<void> {
  const cutoff = olderThan.toISOString().split("T")[0];

  await db.transaction(async (tx) => {
    // The agent's row first, as deleting the agent takes it before its log rows: in
    // the other order the two wait for each other. An agent already gone has no log.
    const agent = await tx.execute(sql`SELECT id FROM instances WHERE id = ${instanceId} FOR KEY SHARE`);
    if (agent.length === 0) return;
    const oldEntries = await tx
      .select()
      .from(roomActivityLog)
      .where(
        and(
          eq(roomActivityLog.instanceId, instanceId),
          eq(roomActivityLog.logType, fromType),
          lte(roomActivityLog.logDate, cutoff),
        ),
      )
      .orderBy(roomActivityLog.logDate)
      .for("update");

    if (oldEntries.length === 0) return;

    const mergedContent = oldEntries.map((e) => `[${e.logDate}] ${e.content}`).join("\n");
    const totalEvents = oldEntries.reduce((sum, e) => sum + e.eventCount, 0);
    const periodDate = oldEntries[0].logDate;

    signal?.throwIfAborted();
    await tx
      .insert(roomActivityLog)
      .values({
        instanceId,
        logDate: periodDate,
        logType: toType,
        content: mergedContent,
        eventCount: totalEvents,
      })
      .onConflictDoUpdate({
        target: [roomActivityLog.instanceId, roomActivityLog.logDate, roomActivityLog.logType],
        set: {
          content: sql`${roomActivityLog.content} || E'\\n' || excluded.content`,
          eventCount: sql`${roomActivityLog.eventCount} + excluded.event_count`,
        },
      });

    signal?.throwIfAborted();
    const idsToDelete = oldEntries.map((e) => e.id);
    await tx.delete(roomActivityLog).where(inArray(roomActivityLog.id, idsToDelete));
  });
}
