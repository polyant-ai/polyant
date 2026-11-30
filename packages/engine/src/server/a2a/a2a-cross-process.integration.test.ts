// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two engine processes against one real Postgres: an A2A task started through
 * one is read and canceled through the other. Each "process" is its own
 * registry with its own task store and its own listening connection. Only a
 * real database shows whether the cancel reaches the turn that holds the
 * abort. Self-skips without one.
 */

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { Role, TaskState, type Part, type Task } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { config } from "../../config.js";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../../instances/identifiers.js";

vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(async (slug: string) => ({ id: "u1", slug, name: "A2A", description: "d", authEnabled: false })),
}));
vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

const { A2aHandlerRegistry } = await import("./a2a-handler.registry.js");
const { PostgresTaskStore } = await import("./postgres-task.store.js");

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug(`itest-a2a-${Date.now()}`);
const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };

/** A turn that runs until it is aborted, and records when that happened. */
function hangingTurn() {
  const turn: { signal?: AbortSignal; abortedAt?: number } = {};
  const handler = (async (_msg: unknown, signal: AbortSignal) => {
    turn.signal = signal;
    signal.addEventListener("abort", () => (turn.abortedAt = performance.now()));
    return {
      textStream: (async function* () {})(),
      // eslint-disable-next-line require-yield -- never yields: the turn runs until canceled
      fullStream: (async function* () {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      })(),
      completed: new Promise(() => {}),
    };
  }) as never;
  return { turn, handler };
}

const openConnections: postgres.Sql[] = [];
const registries: InstanceType<typeof A2aHandlerRegistry>[] = [];

/** One engine process: its own registry, task store and listening connection. */
async function engineProcess(streamHandler: never) {
  const sql = postgres(config.postgres.databaseUrl, { max: 2 });
  openConnections.push(sql);
  const registry = new A2aHandlerRegistry();
  registries.push(registry);
  registry.setStreamMessageHandler(streamHandler);
  await registry.shareAcrossProcesses({ taskStore: new PostgresTaskStore(), bus: sql });
  return registry;
}

describe.skipIf(!DB_AVAILABLE)("A2A tasks across engine processes (integration)", () => {
  afterEach(async () => {
    await Promise.all(registries.splice(0).map((r) => r.stop()));
    await queryClient`DELETE FROM a2a_tasks WHERE agent_slug = ${SLUG}`;
  });
  afterAll(async () => {
    await Promise.all(openConnections.map((sql) => sql.end()));
  });

  it("finds a task started on another process and cancels it there, answering after the turn stopped", async () => {
    const running = hangingTurn();
    const holder = await engineProcess(running.handler);
    const other = await engineProcess(hangingTurn().handler);

    const events = (await holder.getHandler(SLUG)).sendMessageStream(
      {
        tenant: "",
        message: { messageId: "m1", contextId: "", taskId: "", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
        configuration: undefined,
        metadata: undefined,
      },
      context,
    );
    const opening = await events.next();
    const payload = (opening.value as { payload: { value: { id?: string; taskId?: string } } }).payload;
    const taskId = payload.value.id ?? payload.value.taskId ?? "";
    expect(taskId).not.toBe("");
    // The holder's handler saves each event while its caller reads the stream.
    const drained = (async () => {
      // Read to the end, as the HTTP response does.
      while (!(await events.next()).done) { /* next event */ }
    })();
    await vi.waitFor(() => expect(running.turn.signal).toBeDefined());

    const otherHandler = await other.getHandler(SLUG);
    await vi.waitFor(async () => {
      const seen = await otherHandler.getTask({ tenant: "", id: taskId, historyLength: undefined }, context);
      expect(seen.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    });

    const canceled: Task = await otherHandler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
    const answeredAt = performance.now();

    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(running.turn.signal?.aborted).toBe(true);
    expect(running.turn.abortedAt).toBeLessThanOrEqual(answeredAt);
    await drained;
  });

  it("marks canceled a running task that no process holds any more", async () => {
    const store = new PostgresTaskStore();
    await store.save(
      { id: "orphan-task", contextId: "c1", status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [], metadata: undefined },
      context,
      SLUG,
    );
    const other = await engineProcess(hangingTurn().handler);

    const canceled = await (await other.getHandler(SLUG)).cancelTask({ tenant: "", id: "orphan-task", metadata: undefined }, context);

    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it("keeps one agent's tasks out of another's, and forgets a task once it expires", async () => {
    const store = new PostgresTaskStore(500, 200);
    const task: Task = { id: "t-scope", contextId: "c1", status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [], metadata: undefined };
    await store.save(task, context, SLUG);

    expect((await store.load("t-scope", context, SLUG))?.contextId).toBe("c1");
    expect(await store.load("t-scope", context, `${SLUG}-other`)).toBeUndefined();
    expect((await store.list({ tenant: "", contextId: "", status: 0, pageSize: undefined, pageToken: "", historyLength: undefined, statusTimestampAfter: undefined, includeArtifacts: false }, context, SLUG)).tasks).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await store.load("t-scope", context, SLUG)).toBeUndefined();
  });

  it("writes a state change at once, and folds content-only saves into one later write", async () => {
    const writer = new PostgresTaskStore(500, 60_000, undefined, 100);
    const reader = new PostgresTaskStore();
    const at = (state: TaskState, chunks: number): Task => ({
      id: "t-stream",
      contextId: "c1",
      status: { state, message: undefined, timestamp: new Date().toISOString() },
      artifacts: chunks ? [{ artifactId: "response", name: "response", description: "", parts: Array.from({ length: chunks }, () => textPart), metadata: undefined, extensions: [] }] : [],
      history: [],
      metadata: undefined,
    });
    const chunksSeenBy = async (store: InstanceType<typeof PostgresTaskStore>) =>
      (await store.load("t-stream", context, SLUG))?.artifacts[0]?.parts.length ?? 0;

    await writer.save(at(TaskState.TASK_STATE_WORKING, 0), context, SLUG);
    for (let n = 1; n <= 20; n++) await writer.save(at(TaskState.TASK_STATE_WORKING, n), context, SLUG);

    expect(await chunksSeenBy(writer)).toBe(20);
    expect(await chunksSeenBy(reader)).toBe(0);
    await vi.waitFor(async () => expect(await chunksSeenBy(reader)).toBe(20), { timeout: 2_000 });

    await writer.save(at(TaskState.TASK_STATE_COMPLETED, 20), context, SLUG);
    expect((await reader.load("t-stream", context, SLUG))?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });
});
