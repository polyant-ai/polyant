// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and, desc, count } from "drizzle-orm";
import { db } from "../database/client.js";
import {
  scheduledTaskRuns,
  scheduledTasks,
  type RunStatus,
  type ScheduledTaskRun,
} from "./schema.js";
import { type InstanceSlug } from "../instances/identifiers.js";

export interface RunWithTaskName extends ScheduledTaskRun {
  taskName: string;
}

/** List runs for an instance, with optional filters. Returns paginated results + total count. */
export async function listRuns(
  instanceId: InstanceSlug,
  opts: {
    taskId?: string;
    status?: RunStatus;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ runs: RunWithTaskName[]; total: number }> {
  const limit = opts.limit ?? 50;
  const offset = opts.offset ?? 0;

  const conditions = [eq(scheduledTaskRuns.instanceId, instanceId)];
  if (opts.taskId) {
    conditions.push(eq(scheduledTaskRuns.taskId, opts.taskId));
  }
  if (opts.status) {
    conditions.push(eq(scheduledTaskRuns.status, opts.status));
  }

  const where = and(...conditions);

  const [rows, countRows] = await Promise.all([
    db
      .select({
        id: scheduledTaskRuns.id,
        taskId: scheduledTaskRuns.taskId,
        instanceId: scheduledTaskRuns.instanceId,
        status: scheduledTaskRuns.status,
        triggerType: scheduledTaskRuns.triggerType,
        startedAt: scheduledTaskRuns.startedAt,
        completedAt: scheduledTaskRuns.completedAt,
        durationMs: scheduledTaskRuns.durationMs,
        output: scheduledTaskRuns.output,
        error: scheduledTaskRuns.error,
        toolCalls: scheduledTaskRuns.toolCalls,
        tokenUsage: scheduledTaskRuns.tokenUsage,
        conversationId: scheduledTaskRuns.conversationId,
        outcomeNote: scheduledTaskRuns.outcomeNote,
        deliveryState: scheduledTaskRuns.deliveryState,
        deliveryNote: scheduledTaskRuns.deliveryNote,
        taskName: scheduledTasks.name,
      })
      .from(scheduledTaskRuns)
      .leftJoin(scheduledTasks, eq(scheduledTaskRuns.taskId, scheduledTasks.id))
      .where(where)
      .orderBy(desc(scheduledTaskRuns.startedAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: count() })
      .from(scheduledTaskRuns)
      .where(where),
  ]);

  return {
    runs: rows.map((r) => ({
      ...r,
      taskName: r.taskName ?? "(deleted)",
    })) as RunWithTaskName[],
    total: countRows[0]?.total ?? 0,
  };
}
