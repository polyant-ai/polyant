// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A cancel of an A2A task, through the handler registry and the real task
 * store: a cancel received for a task whose turn runs here stops the turn and
 * reads canceled at once; a cancel answered for a task whose turn does not run
 * here goes to the registered relay, and nowhere without one.
 *
 * Self-skips when no migrated database is reachable.
 */

import { describe, it, expect, vi, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { like } from "drizzle-orm";
import { Role, TaskState, type Part } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { db } from "../../database/client.js";
import { lockTestResource, resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { A2aHandlerRegistry } from "./a2a-handler.registry.js";
import { PostgresTaskStore } from "./postgres-task.store.js";

// The handler only reads the agent for its card; the tasks are what is under test.
vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(async (slug: string) => ({ id: "u1", slug, name: "Agent", description: "d", authEnabled: false })),
}));
vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug(`itest-a2a-cancel-${randomUUID().slice(0, 8)}`);
const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };

const releaseTasksLock = await lockTestResource("itest:a2a-tasks-table", "exclusive");

/** A registry whose turns stream until they are aborted. */
function registryWithTurns(turnSignals: AbortSignal[], onChunk?: () => void) {
  const registry = new A2aHandlerRegistry();
  registry.setStreamMessageHandler((async (_msg: unknown, signal: AbortSignal) => {
    turnSignals.push(signal);
    return {
      textStream: (async function* () {})(),
      fullStream: (async function* () {
        yield { type: "text-delta", text: "partial" };
        onChunk?.();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      })(),
      completed: new Promise(() => {}),
    };
  }) as never);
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
  void (async () => {
    for await (const _ of events) void _;
  })();
  return taskId;
}

const stateOf = async (registry: A2aHandlerRegistry, taskId: string) =>
  (await (await registry.getHandler(SLUG)).getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).status?.state;

afterAll(async () => {
  if (DB_AVAILABLE) await db.delete(a2aTasks).where(like(a2aTasks.slug, `${SLUG}%`));
  await releaseTasksLock();
});

describe.skipIf(!DB_AVAILABLE)("A2A cancel through the registry (integration)", () => {
  it("aborts a remotely canceled turn even when the SDK processes the next artifact", async () => {
    const turns: AbortSignal[] = [];
    let chunkReady!: () => void;
    const chunk = new Promise<void>((resolve) => { chunkReady = resolve; });
    const registry = registryWithTurns(turns, chunkReady);
    const handler = await registry.getHandler(SLUG);
    const events = handler.sendMessageStream({
      tenant: "", message: { messageId: randomUUID(), contextId: "", taskId: "", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
      configuration: undefined, metadata: undefined,
    }, context);
    const opening = await events.next();
    const payload = (opening.value as { payload: { value: { id?: string; taskId?: string } } }).payload;
    const taskId = payload.value.id ?? payload.value.taskId ?? "";
    await chunk;
    const remote = new PostgresTaskStore().viewFor(SLUG);
    const recorded = await remote.load(taskId, context);
    expect(recorded).toBeDefined();
    await remote.save({ ...recorded!, status: { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: new Date().toISOString() } }, context);
    const seen: string[] = [];
    const draining = (async () => { for await (const event of events) seen.push(event.payload?.$case ?? ""); })();
    try {
      await vi.waitFor(() => expect(turns[0]?.aborted).toBe(true));
    } finally {
      registry.receiveCancel(taskId);
      await draining;
    }
    expect(seen).toContain("artifactUpdate");
  });
  it("stops a turn running here when its cancel is received, and reads the task canceled at once", async () => {
    const turns: AbortSignal[] = [];
    const registry = registryWithTurns(turns);
    const taskId = await startTask(registry);
    await vi.waitFor(async () => expect(await stateOf(registry, taskId)).toBe(TaskState.TASK_STATE_WORKING));
    expect(registry.runningTasks()).toContainEqual({ slug: SLUG, taskId });

    // The cancel was recorded in the table by another handler of the same database.
    const elsewhere = new PostgresTaskStore();
    elsewhere.setLiveness({ abandonedAfterMs: () => Number.POSITIVE_INFINITY });
    const recorded = await elsewhere.viewFor(SLUG).load(taskId, context);
    await elsewhere.viewFor(SLUG).save({ ...recorded!, status: { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: new Date().toISOString() } }, context);
    registry.receiveCancel(taskId);

    expect(await stateOf(registry, taskId)).toBe(TaskState.TASK_STATE_CANCELED);
    await vi.waitFor(() => expect(turns[0]?.aborted).toBe(true));
    expect(registry.runningTasks()).not.toContainEqual({ slug: SLUG, taskId });
  });

  it("hands the cancel of a task whose turn does not run here to the relay, and keeps one running here to itself", async () => {
    const announced: string[] = [];
    const turns: AbortSignal[] = [];
    const registry = registryWithTurns(turns);
    registry.setCancelRelay({ announce: async (taskId) => void announced.push(taskId) });
    registry.setTaskLiveness({ abandonedAfterMs: () => Number.POSITIVE_INFINITY });

    const elsewhereId = randomUUID();
    await new PostgresTaskStore().viewFor(SLUG).save(
      { id: elsewhereId, contextId: "c", status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [], metadata: undefined },
      context,
    );
    const handler = await registry.getHandler(SLUG);
    expect((await handler.cancelTask({ tenant: "", id: elsewhereId, metadata: undefined }, context)).status?.state).toBe(TaskState.TASK_STATE_CANCELED);

    const hereId = await startTask(registry);
    await vi.waitFor(async () => expect(await stateOf(registry, hereId)).toBe(TaskState.TASK_STATE_WORKING));
    await handler.cancelTask({ tenant: "", id: hereId, metadata: undefined }, context);
    await vi.waitFor(() => expect(turns[0]?.aborted).toBe(true));

    expect(announced).toEqual([elsewhereId]);
  });
});
