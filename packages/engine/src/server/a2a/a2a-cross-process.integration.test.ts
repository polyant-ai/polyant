// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two handler registries on one Postgres, standing for two engine processes
 * behind a load balancer. The breaks it catches: `tasks/get`, `tasks/list` or
 * `tasks/cancel` answered by the process that does not run the task find no
 * task; a cancel answered there marks the task canceled while the turn keeps
 * running in the other process.
 *
 * Self-skips when no migrated database is reachable.
 */

import { describe, it, expect, vi, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { Role, TaskState, type Part } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { db, queryClient } from "../../database/client.js";
import { lockTestResource, resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { A2aHandlerRegistry } from "./a2a-handler.registry.js";
import { PostgresTaskStore } from "./postgres-task.store.js";

// The handler only reads the agent for its card; the tasks are what is under test.
vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(async (slug: string) => ({ id: "u1", slug, name: "Agent", description: "d", authEnabled: false })),
}));
// The card's `authEnabled` is a setting, read under the configuration serving the
// agent; the stand-in agent above has no row to read it from.
vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: async () => ({ authEnabled: false }),
}));
vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug(`itest-a2a-xproc-${randomUUID().slice(0, 8)}`);
const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };

const releaseTasksLock = await lockTestResource("itest:a2a-tasks-table", "exclusive");
const registries: A2aHandlerRegistry[] = [];

/** A process whose turns stream until they are aborted. */
async function engineProcess(turnSignals: AbortSignal[]) {
  const registry = new A2aHandlerRegistry();
  registry.setStreamMessageHandler((async (_msg: unknown, signal: AbortSignal) => {
    turnSignals.push(signal);
    return {
      textStream: (async function* () {})(),
      fullStream: (async function* () {
        yield { type: "text-delta", text: "partial" };
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      })(),
      completed: new Promise(() => {}),
    };
  }) as never);
  await registry.listenForCancels(queryClient);
  registries.push(registry);
  return registry;
}

async function startTask(registry: A2aHandlerRegistry) {
  const handler = await registry.getHandler(SLUG);
  const events = handler.sendMessageStream(
    {
      tenant: "",
      message: { messageId: randomUUID(), contextId: "", taskId: "", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
      configuration: undefined,
      metadata: undefined,
    },
    context,
  );
  const opening = await events.next();
  const payload = (opening.value as { payload: { value: { id?: string; taskId?: string } } }).payload;
  const taskId = payload.value.id ?? payload.value.taskId ?? "";
  expect(taskId).not.toBe("");
  // Drain the stream in the background, as the HTTP response would.
  void (async () => {
    for await (const _ of events) void _;
  })();
  return taskId;
}

afterAll(async () => {
  for (const registry of registries) await registry.stopListeningForCancels();
  if (DB_AVAILABLE) await db.delete(a2aTasks).where(like(a2aTasks.slug, `${SLUG}%`));
  await releaseTasksLock();
});

describe.skipIf(!DB_AVAILABLE)("A2A tasks across two processes (integration)", () => {
  it("finds, lists and cancels in one process a task whose turn runs in the other, and stops that turn", async () => {
    const runnerTurns: AbortSignal[] = [];
    const runner = await engineProcess(runnerTurns);
    const other = await engineProcess([]);

    const taskId = await startTask(runner);
    await vi.waitFor(() => expect(runnerTurns).toHaveLength(1));

    const handler = await other.getHandler(SLUG);
    expect((await handler.getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).status?.state).toBe(
      TaskState.TASK_STATE_WORKING,
    );
    const listed = await handler.listTasks(
      { tenant: "", contextId: "", status: undefined, pageSize: undefined, pageToken: "", historyLength: undefined, statusTimestampAfter: undefined, includeArtifacts: undefined } as never,
      context,
    );
    expect(listed.tasks.map((t) => t.id)).toContain(taskId);

    const canceled = await handler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);

    await vi.waitFor(() => expect(runnerTurns[0]?.aborted).toBe(true));
    // The runner's own end of the turn leaves the task canceled for everyone.
    await vi.waitFor(async () =>
      expect((await (await runner.getHandler(SLUG)).getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).status?.state).toBe(
        TaskState.TASK_STATE_CANCELED,
      ),
    );
  });

  it("answers a cancel for a task no process runs any more by marking it canceled", async () => {
    const other = await engineProcess([]);
    // A task a process that has since died left working.
    const orphan = new PostgresTaskStore().viewFor(SLUG);
    const taskId = randomUUID();
    await orphan.save(
      { id: taskId, contextId: "c", status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [], metadata: undefined },
      context,
    );

    const handler = await other.getHandler(SLUG);
    const canceled = await handler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect((await handler.getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).status?.state).toBe(
      TaskState.TASK_STATE_CANCELED,
    );
  });
});
