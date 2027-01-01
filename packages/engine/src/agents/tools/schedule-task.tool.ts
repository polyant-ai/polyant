// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { auditPreview } from "../../audit/audit-logger.js";
import {
  assertChatTask,
  chatCreatedBy,
  createAgentTask,
  deleteAgentTask,
  runAgentTaskNow,
  updateAgentTask,
} from "../../scheduled-tasks/agent-tasks.js";
import * as scheduledTaskStore from "../../scheduled-tasks/store.js";
import { parseRelativeDuration, parseSchedule, formatScheduleHuman, MIN_INTERVAL_MS } from "../../scheduled-tasks/schedule-utils.js";
import type { ScheduleConfig } from "../../scheduled-tasks/schema.js";
import { errMsg } from "../../utils/error.js";

/**
 * Build a ScheduleConfig from tool params, returning either the config or an error string.
 *
 * A cron with no zone is stored as UTC, as the parameter description tells the
 * model. Left unset it would run in the process zone, so the same expression
 * would fire at a different hour on a container with `TZ` set.
 */
export function buildScheduleConfig(params: {
  scheduleType: "cron" | "interval" | "one-shot";
  cronExpression?: string | null;
  timezone?: string | null;
  everyMs?: number | null;
  runAt?: string | null;
}): ScheduleConfig | { error: string } {
  switch (params.scheduleType) {
    case "cron": {
      if (!params.cronExpression) return { error: "Field 'cronExpression' is required for type cron." };
      return {
        type: "cron",
        expression: params.cronExpression,
        timezone: params.timezone ?? "UTC",
      };
    }
    case "interval": {
      if (params.everyMs == null) return { error: "Field 'everyMs' is required for type interval." };
      const parsed = parseSchedule({ type: "interval", everyMs: params.everyMs });
      return "error" in parsed ? { error: `Field 'everyMs' must be an integer of at least ${MIN_INTERVAL_MS} ms.` } : parsed.schedule;
    }
    case "one-shot": {
      if (!params.runAt) return { error: "Field 'runAt' is required for type one-shot." };
      const runAt = params.runAt.startsWith("+")
        ? parseRelativeDuration(params.runAt).toISOString()
        : params.runAt;
      return { type: "one-shot", runAt };
    }
  }
}

export default defineTool({
  name: "scheduleTask",
  description:
    "Manage scheduled tasks: create, list, update, delete, or run a task immediately.\n" +
    "Use for recurring automations, reminders, and scheduled jobs. Tasks run as new conversations.\n" +
    "Supports cron (e.g. '0 9 * * 1-5'), interval (e.g. every 2h), and one-shot (e.g. '+20m').\n" +
    "Do NOT use for immediate actions — execute them directly with other tools.\n" +
    "Returns task ID, human-readable schedule, and next scheduled run.\n" +
    "list, update, delete and run reach only the tasks created in the current conversation.\n" +
    "Caveat: action 'run' requires `taskId`. Required fields depend on the action (`create` requires name+prompt+scheduleType; `update`/`delete`/`run` require `taskId`).",
  summary: {
    "en-US": "Creates, lists, changes and runs scheduled tasks.",
    "it-IT": "Crea, elenca, modifica ed esegue le attività pianificate.",
  },
  category: "agent",
  inputExamples: [
    {
      label: "Create a recurring cron task Mon–Fri at 9am",
      input: { action: "create", name: "Daily standup", prompt: "Check status of open tasks", scheduleType: "cron", cronExpression: "0 9 * * 1-5" },
    },
    {
      label: "Create a one-shot reminder in 20 minutes",
      input: { action: "create", name: "Follow-up call", prompt: "Remind to call back", scheduleType: "one-shot", runAt: "+20m", deleteAfterRun: true },
    },
    {
      label: "List active tasks",
      input: { action: "list" },
    },
  ],
  parameters: z.object({
    action: z
      .enum(["create", "list", "update", "delete", "run"])
      .describe("Action to perform"),

      // --- create fields ---
      name: z.string().nullable().describe("Task name"),
      prompt: z
        .string()
        .nullable()
        .describe("Message/prompt to execute when the task fires"),
      scheduleType: z
        .enum(["cron", "interval", "one-shot"])
        .nullable()
        .describe("Schedule type"),
      cronExpression: z
        .string()
        .nullable()
        .describe("Cron expression (e.g. '0 9 * * 1-5' = Mon–Fri at 9am)"),
      timezone: z
        .string()
        .nullable()
        .describe("IANA timezone (e.g. 'Europe/London', 'America/New_York'). Default: UTC"),
      everyMs: z
        .number()
        .nullable()
        .describe("Interval in milliseconds, at least 60000 (for type 'interval')"),
      runAt: z
        .string()
        .nullable()
        .describe("ISO timestamp or relative duration '+20m', '+1h', '+2d' (for type 'one-shot')"),
      description: z.string().nullable().describe("Task description"),
      deleteAfterRun: z
        .boolean()
        .nullable()
        .describe("If true, delete the task after its first execution (useful for one-shot)"),

      // --- outbound notification ---
      outboundChannel: z
        .enum(["telegram", "slack", "whatsapp"])
        .nullable()
        .describe("Channel to send the task output to (telegram, slack, whatsapp). Null means no notification."),
      outboundTarget: z
        .string()
        .nullable()
        .describe("Recipient ID on the channel (e.g. Telegram chat ID, Slack channel ID). Required when `outboundChannel` is set."),
      keepHistory: z
        .boolean()
        .nullable()
        .describe("If true, preserve conversation history across runs and allow continuing the conversation from the channel. Default: false (each run starts fresh)."),

      // --- update/delete/run fields ---
      taskId: z
        .string()
        .nullable()
        .describe("Task ID (required for update, delete, run)"),
      enabled: z
        .boolean()
        .nullable()
        .describe("Enable or disable the task (for update)"),
    }),
    execute: async (params: {
      action: "create" | "list" | "update" | "delete" | "run";
      name: string | null;
      prompt: string | null;
      scheduleType: "cron" | "interval" | "one-shot" | null;
      cronExpression: string | null;
      timezone: string | null;
      everyMs: number | null;
      runAt: string | null;
      description: string | null;
      deleteAfterRun: boolean | null;
      outboundChannel: "telegram" | "slack" | "whatsapp" | null;
      outboundTarget: string | null;
      keepHistory: boolean | null;
      taskId: string | null;
      enabled: boolean | null;
    }, ctx) => {
      // What this conversation created is all it can read, change, delete or run.
      const origin = chatCreatedBy(ctx.instanceId, ctx.conversationId);
      try {
        switch (params.action) {
          case "create": {
            if (!params.name) return { error: "Field 'name' is required." };
            if (!params.prompt) return { error: "Field 'prompt' is required." };
            if (!params.scheduleType) return { error: "Field 'scheduleType' is required." };

            const scheduleOrError = buildScheduleConfig(params as Parameters<typeof buildScheduleConfig>[0]);
            if ("error" in scheduleOrError) return scheduleOrError;
            const schedule = scheduleOrError;

            const task = await createAgentTask(ctx.instanceId, {
              name: params.name,
              prompt: params.prompt,
              schedule,
              description: params.description ?? undefined,
              deleteAfterRun: params.deleteAfterRun ?? false,
              createdBy: origin ?? "agent",
              outboundChannel: params.outboundChannel ?? null,
              outboundTarget: params.outboundTarget ?? null,
              keepHistory: params.keepHistory ?? false,
            });

            ctx.audit.log({
              action: "task.schedule",
              details: { subAction: "create", taskId: task.id, label: auditPreview(task.name) },
              success: true,
            });

            return {
              success: true,
              task: {
                id: task.id,
                name: task.name,
                schedule: formatScheduleHuman(schedule),
                nextRunAt: task.nextRunAt?.toISOString() ?? null,
                enabled: task.enabled,
              },
            };
          }

          case "list": {
            // Cap the LLM-facing list at 50 to keep tool-result tokens bounded.
            // Instances with more than 50 active tasks are exceptional; if the
            // model needs to inspect more, it must paginate via a future
            // `offset` argument. The admin API exposes the full list via
            // explicit pagination.
            const tasks = origin
              ? await scheduledTaskStore.listByInstance(ctx.instanceId, { limit: 50, createdBy: origin })
              : [];
            ctx.audit.log({
              action: "task.schedule",
              details: { subAction: "list", resultCount: tasks.length },
              success: true,
            });
            return {
              tasks: tasks.map((t) => ({
                id: t.id,
                name: t.name,
                description: t.description,
                schedule: formatScheduleHuman(t.schedule as ScheduleConfig),
                enabled: t.enabled,
                nextRunAt: t.nextRunAt?.toISOString() ?? null,
                lastRunAt: t.lastRunAt?.toISOString() ?? null,
                lastRunStatus: t.lastRunStatus,
                consecutiveErrors: t.consecutiveErrors,
                totalRuns: t.totalRuns,
              })),
            };
          }

          case "update": {
            if (!params.taskId) return { error: "Field 'taskId' is required for action 'update'." };

            const updateData: scheduledTaskStore.UpdateTaskInput = {};
            if (params.name) updateData.name = params.name;
            if (params.prompt) updateData.prompt = params.prompt;
            if (params.description != null) updateData.description = params.description;
            if (params.enabled != null) updateData.enabled = params.enabled;
            if (params.deleteAfterRun != null) {
              updateData.deleteAfterRun = params.deleteAfterRun;
            }
            if (params.outboundChannel != null) updateData.outboundChannel = params.outboundChannel;
            if (params.outboundTarget != null) updateData.outboundTarget = params.outboundTarget;
            if (params.keepHistory != null) updateData.keepHistory = params.keepHistory;

            // Rebuild schedule if any schedule field is provided. A new time sent
            // without `scheduleType` is refused, not dropped: dropping it answered
            // success and kept the old schedule, and the type cannot be guessed (a
            // lone runAt may move a one-shot or turn a cron into one). A `timezone`
            // alone is still ignored: models echo its documented default on updates
            // that change nothing else.
            if (!params.scheduleType && (params.runAt || params.cronExpression || params.everyMs)) {
              return {
                error:
                  "Nothing was changed. Field 'scheduleType' is required to change the schedule: send it with runAt " +
                  "(one-shot), cronExpression and timezone (cron) or everyMs (interval). To keep the schedule, leave " +
                  "runAt, cronExpression and everyMs null.",
              };
            }
            if (params.scheduleType) {
              const scheduleOrError = buildScheduleConfig(params as Parameters<typeof buildScheduleConfig>[0]);
              if ("error" in scheduleOrError) return scheduleOrError;
              updateData.schedule = scheduleOrError;
            }

            await assertChatTask(ctx.instanceId, params.taskId, origin);
            const updated = await updateAgentTask(ctx.instanceId, params.taskId, updateData);

            ctx.audit.log({
              action: "task.schedule",
              details: { subAction: "update", taskId: params.taskId, label: auditPreview(updated.name) },
              success: true,
            });

            return {
              success: true,
              task: {
                id: updated.id,
                name: updated.name,
                enabled: updated.enabled,
                nextRunAt: updated.nextRunAt?.toISOString() ?? null,
              },
            };
          }

          case "delete": {
            if (!params.taskId) return { error: "Field 'taskId' is required for action 'delete'." };

            await assertChatTask(ctx.instanceId, params.taskId, origin);
            await deleteAgentTask(ctx.instanceId, params.taskId);

            ctx.audit.log({
              action: "task.schedule",
              details: { subAction: "delete", taskId: params.taskId },
              success: true,
            });

            return { success: true, deleted: params.taskId };
          }

          case "run": {
            if (!params.taskId) return { error: "Field 'taskId' is required for action 'run'." };

            await assertChatTask(ctx.instanceId, params.taskId, origin);
            const task = await runAgentTaskNow(ctx.instanceId, params.taskId);

            ctx.audit.log({
              action: "task.schedule",
              details: { subAction: "run", taskId: params.taskId, label: auditPreview(task.name) },
              success: true,
            });

            return {
              success: true,
              message: `Task '${task.name}' started. It runs in the background, in its own conversation.`,
            };
          }
        }
      } catch (err) {
        ctx.audit.log({
          action: "task.schedule",
          success: false,
          error: errMsg(err),
        });
        return { error: `Error: ${errMsg(err)}` };
      }
    },
});
