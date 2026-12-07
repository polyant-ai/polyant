// SPDX-License-Identifier: AGPL-3.0-or-later

import { isDeepStrictEqual } from "node:util";
import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { scheduledTasks } from "../../scheduled-tasks/schema.js";
import { computeNextRun } from "../../scheduled-tasks/schedule-utils.js";
import { importScheduledTasks } from "../scheduled-tasks.import.js";
import { exportScheduledTaskSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed, matchByKey } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportScheduledTaskSchema);
type ScheduledTasks = z.infer<typeof schema>;

const nameOf = (t: { name: string }) => t.name;

/**
 * The agent's scheduled tasks. Natural key: the task's name; two tasks with the
 * same name are paired in order of creation.
 *
 * `scheduled_tasks.instance_id` holds the agent's SLUG, as every other caller
 * reads and writes it. Applying the section keeps a task's run history, its
 * counters and any run in progress; the next run is recomputed only when the
 * schedule or the enabled flag changes.
 */
export const scheduledTasksSection: AgentConfigSection<ScheduledTasks> = {
  name: "scheduledTasks",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.instanceId, agent.slug));
    return rows
      .map((t) => ({
        name: t.name,
        description: t.description ?? null,
        enabled: t.enabled,
        schedule: t.schedule,
        prompt: t.prompt,
        outboundChannel: t.outboundChannel ?? null,
        outboundTarget: t.outboundTarget ?? null,
        keepHistory: t.keepHistory,
        deleteAfterRun: t.deleteAfterRun,
        maxRetries: t.maxRetries,
        maxRunMs: t.maxRunMs,
        createdBy: t.createdBy ?? null,
      }))
      .sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.prompt, b.prompt));
  },

  async apply(agent, data, tx) {
    const current = await tx
      .select({ id: scheduledTasks.id, name: scheduledTasks.name, enabled: scheduledTasks.enabled, schedule: scheduledTasks.schedule })
      .from(scheduledTasks)
      .where(eq(scheduledTasks.instanceId, agent.slug))
      .orderBy(asc(scheduledTasks.createdAt));
    const { pairs, added, removed } = matchByKey(current, data, nameOf, nameOf);

    if (removed.length > 0) await tx.delete(scheduledTasks).where(inArray(scheduledTasks.id, removed.map((t) => t.id)));
    for (const { existing, wanted } of pairs) {
      const reschedule = existing.enabled !== wanted.enabled || !isDeepStrictEqual(existing.schedule, wanted.schedule);
      await tx
        .update(scheduledTasks)
        .set({
          description: wanted.description,
          enabled: wanted.enabled,
          schedule: wanted.schedule,
          prompt: wanted.prompt,
          outboundChannel: wanted.outboundChannel,
          outboundTarget: wanted.outboundTarget,
          keepHistory: wanted.keepHistory,
          deleteAfterRun: wanted.deleteAfterRun,
          maxRetries: wanted.maxRetries,
          maxRunMs: wanted.maxRunMs,
          createdBy: wanted.createdBy,
          ...(reschedule ? { nextRunAt: wanted.enabled ? computeNextRun(wanted.schedule) : null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(scheduledTasks.id, existing.id));
    }
    if (added.length > 0) await importScheduledTasks(tx, agent.slug, added);
    return [];
  },

  diff(before, after) {
    return diffKeyed(before, after, nameOf);
  },
};
