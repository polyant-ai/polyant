// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The scheduleTask tool on two agents, against a real Postgres: an agent changes,
 * deletes and runs its own scheduled tasks only, and another agent's task gets the
 * answer a missing one gets. `run` starts the run at once, through the scheduler; only
 * the pipeline the run would execute is replaced, by a stub that records it.
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { schedulerService } from "../../scheduled-tasks/scheduler.service.js";
import * as store from "../../scheduled-tasks/store.js";
import { createMockAudit } from "../../test-utils.js";
import { buildTool } from "./registry.js";
import scheduleTaskTool from "./schedule-task.tool.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-schedule-task";
const AGENT = asInstanceSlug(`${MARKER}-agent`);
const OTHER = asInstanceSlug(`${MARKER}-other`);
const MISSING_ID = "00000000-0000-4000-8000-000000000000";

/** Every parameter the tool's strict schema declares, null unless given. */
const NO_PARAMS = {
  name: null, prompt: null, scheduleType: null, cronExpression: null, timezone: null, everyMs: null, runAt: null,
  description: null, deleteAfterRun: null, outboundChannel: null, outboundTarget: null, keepHistory: null,
  taskId: null, enabled: null,
};

const CHAT = `${AGENT}:telegram:1`;
const OTHER_CHAT = `${AGENT}:telegram:2`;

/** The task ids the stub pipeline ran. */
const ran: string[] = [];

/** Call the tool as `agent`'s supervisor builds it, in a conversation. */
function call(agent: string, params: Record<string, unknown>, conversationId: string | undefined = CHAT): Promise<Record<string, unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = buildTool(scheduleTaskTool, { instanceId: agent, audit: createMockAudit(), conversationId } as any) as any;
  return tool.execute({ ...NO_PARAMS, ...params }, { toolCallId: "tc-1", messages: [] });
}

/** A task of AGENT created in CHAT, next due in 2099, that notifies a Slack channel. */
async function plantTask(enabled = true, createdBy = "agent:telegram:1"): Promise<string> {
  const task = await store.create({
    instanceId: AGENT,
    name: "call the courier",
    prompt: "call the courier",
    description: "every order day",
    schedule: { type: "one-shot", runAt: "2099-01-01T09:00:00.000Z" },
    outboundChannel: "slack",
    outboundTarget: "C1",
    keepHistory: true,
    enabled,
    createdBy,
  });
  return task.id;
}

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("scheduleTask tool (integration)", () => {
  beforeAll(async () => {
    await teardown();
    for (const slug of [AGENT, OTHER]) {
      await queryClient`INSERT INTO instances (slug, name, status, workspace_id)
        VALUES (${slug}, ${slug}, 'active', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1))`;
    }
    schedulerService.initialize(async (msg) => {
      ran.push(String(msg.metadata?.scheduledTaskId));
      return { outcome: { kind: "answered" }, text: "" };
    });
  });

  afterAll(teardown);

  beforeEach(() => {
    ran.length = 0;
  });

  it.each([
    ["update", { name: "renamed", enabled: false }],
    ["delete", {}],
    ["run", {}],
  ])("%s on another agent's task changes nothing and answers as for a missing task", async (action, params) => {
    const id = await plantTask();
    const before = await store.getById(id);

    const foreign = await call(OTHER, { action, taskId: id, ...params });
    const missing = await call(OTHER, { action, taskId: MISSING_ID, ...params });

    expect(foreign).toEqual({ error: expect.stringContaining("not found") });
    expect(JSON.stringify(foreign).replace(id, MISSING_ID)).toBe(JSON.stringify(missing));
    expect(await store.getById(id)).toEqual(before);
    expect(ran).toEqual([]);
  });

  it.each([
    ["update", { outboundTarget: "C2" }],
    ["delete", {}],
    ["run", {}],
  ])("%s on a task not created in this conversation changes nothing", async (action, params) => {
    // Created in another chat, from the admin API, and before the conversation was recorded.
    for (const createdBy of ["agent:telegram:1", "api", "agent"]) {
      const id = await plantTask(true, createdBy);
      const before = await store.getById(id);

      expect(await call(AGENT, { action, taskId: id, ...params }, OTHER_CHAT)).toEqual({
        error: expect.stringContaining("not found"),
      });
      expect(await store.getById(id)).toEqual(before);
    }
    expect(ran).toEqual([]);
  });

  it("list gives only the tasks created in this conversation", async () => {
    await queryClient`DELETE FROM scheduled_tasks WHERE instance_id = ${AGENT}`;
    const mine = await plantTask();
    await plantTask(true, "agent:telegram:2");
    await plantTask(true, "api");
    await plantTask(true, "agent");

    const { tasks } = (await call(AGENT, { action: "list" })) as { tasks: Array<{ id: string }> };

    expect(tasks.map((t) => t.id)).toEqual([mine]);
    expect(await call(AGENT, { action: "list" }, "")).toEqual({ tasks: [] });
  });

  it("creates a task of the calling agent", async () => {
    const result = await call(AGENT, {
      action: "create", name: "stock check", prompt: "check the stock", scheduleType: "one-shot", runAt: "2099-01-01T09:00:00.000Z",
    });

    const { id } = result.task as { id: string };
    expect(await store.getById(id)).toMatchObject({ instanceId: AGENT, name: "stock check", createdBy: "agent:telegram:1", enabled: true });
  });

  it("update changes the fields given and keeps the ones left null", async () => {
    const id = await plantTask();
    const before = await store.getById(id);

    expect(await call(AGENT, { action: "update", taskId: id, name: "call the carrier" })).toMatchObject({ success: true });

    expect(await store.getById(id)).toEqual({ ...before, name: "call the carrier", updatedAt: expect.any(Date) });
  });

  it("delete removes the agent's own task", async () => {
    const id = await plantTask();

    expect(await call(AGENT, { action: "delete", taskId: id })).toEqual({ success: true, deleted: id });

    expect(await store.getById(id)).toBeUndefined();
  });

  it("run starts the task now, not at its next occurrence, and leaves a disabled task disabled", async () => {
    const id = await plantTask(false);

    expect(await call(AGENT, { action: "run", taskId: id })).toMatchObject({ success: true });

    await vi.waitFor(async () => {
      expect(await store.getById(id)).toMatchObject({ lastRunStatus: "success", totalRuns: 1, enabled: false });
    });
    expect(ran).toEqual([id]);
  });

  it("run says so when the task is already running", async () => {
    const id = await plantTask();
    await store.markRunning(id, { leaseTtlMs: 60_000 });

    expect(await call(AGENT, { action: "run", taskId: id })).toEqual({ error: expect.stringContaining("already running") });
    expect(ran).toEqual([]);
  });
});
