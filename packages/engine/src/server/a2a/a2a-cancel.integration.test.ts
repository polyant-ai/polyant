// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A cancel of an A2A task, through the handler registry and the real task
 * store: a cancel received for a task whose turn runs here stops the turn and
 * reads canceled at once. A remote cancel reaches the running turn through
 * the optional relay or at its next lease renewal.
 *
 * Self-skips when no migrated database is reachable.
 */

import { describe, it, expect, vi, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { Role, TaskState, type Part } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { db } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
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
const SLUG = asInstanceSlug(`itest-a2a-cancel-${randomUUID().slice(0, 8)}`);
const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };


/** A registry whose turns stream until they are aborted. */
function registryWithTurns(turnSignals: AbortSignal[]) {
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
  return registry;
}

async function openTask(registry: A2aHandlerRegistry) {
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
  return { taskId, events };
}

/**
 * Streams read in the background. A turn's last status is saved while its stream is read, after
 * the cancel the test waits for, so each test waits for its streams to end: a save still running
 * when the file ends would be cut off with the file's database.
 */
const streams: Promise<unknown>[] = [];

async function startTask(registry: A2aHandlerRegistry) {
  const { taskId, events } = await openTask(registry);
  streams.push((async () => {
    for await (const _ of events) void _;
  })().then(() => null, (err: unknown) => err));
  return taskId;
}

const stateOf = async (registry: A2aHandlerRegistry, taskId: string) =>
  (await (await registry.getHandler(SLUG)).getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).status?.state;

afterEach(async () => {
  const failures = (await Promise.all(streams.splice(0))).filter((err) => err !== null);
  expect(failures).toEqual([]);
});

afterAll(async () => {
  if (DB_AVAILABLE) await db.delete(a2aTasks).where(like(a2aTasks.slug, `${SLUG}%`));
});

describe.skipIf(!DB_AVAILABLE)("A2A cancel through the registry (integration)", () => {
  it("renews the running owner's lease without stream events and stops on remote cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const turns: AbortSignal[] = [];
    const a = registryWithTurns(turns);
    const b = registryWithTurns([]);
    const { taskId, events } = await openTask(a);
    try {
      await events.next(); // WORKING
      await events.next(); // only chunk
      const filter = and(eq(a2aTasks.slug, SLUG), eq(a2aTasks.taskId, taskId));
      const [before] = await db.update(a2aTasks)
        .set({ leaseExpiresAt: sql`now() + interval '10 seconds'` })
        .where(filter).returning({ runner: a2aTasks.runnerId });
      expect(before?.runner).toBeTruthy();
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(async () => {
        const [row] = await db.select({
          runner: a2aTasks.runnerId,
          renewed: sql<boolean>`lease_expires_at > now() + interval '10 seconds'`,
        }).from(a2aTasks).where(filter);
        expect(row).toEqual({ runner: before!.runner, renewed: true });
      });
      expect(await stateOf(b, taskId)).toBe(TaskState.TASK_STATE_WORKING);
      expect(turns[0]?.aborted).toBe(false);
      await (await b.getHandler(SLUG)).cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(turns[0]?.aborted).toBe(true));
      expect(await stateOf(a, taskId)).toBe(TaskState.TASK_STATE_CANCELED);
    } finally {
      a.receiveCancel(taskId);
      await events.return(undefined);
      vi.useRealTimers();
    }
  });

  it("polls a committed remote cancel even after the working snapshot was refused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const turns: AbortSignal[] = [];
    const a = registryWithTurns(turns);
    const b = registryWithTurns([]);
    const { taskId, events } = await openTask(a);
    try {
      expect(await stateOf(b, taskId)).toBe(TaskState.TASK_STATE_SUBMITTED);
      await (await b.getHandler(SLUG)).cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
      await events.next(); // A now tries to persist WORKING over B's committed CANCELED.
      expect(await stateOf(a, taskId)).toBe(TaskState.TASK_STATE_CANCELED);
      expect(a.runningTasks()).toContainEqual({ slug: SLUG, taskId });
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(turns[0]?.aborted).toBe(true));
      for await (const event of events) void event;
      expect(a.runningTasks()).toEqual([]);
      expect(await stateOf(b, taskId)).toBe(TaskState.TASK_STATE_CANCELED);
    } finally {
      a.receiveCancel(taskId);
      await events.return(undefined);
      vi.useRealTimers();
    }
  });

  it("stops a turn running here when its cancel is received, and reads the task canceled at once", async () => {
    const turns: AbortSignal[] = [];
    const registry = registryWithTurns(turns);
    const taskId = await startTask(registry);
    await vi.waitFor(async () => expect(await stateOf(registry, taskId)).toBe(TaskState.TASK_STATE_WORKING));
    expect(registry.runningTasks()).toContainEqual({ slug: SLUG, taskId });

    // The cancel was recorded in the table by another handler of the same database.
    const elsewhere = new PostgresTaskStore();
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
