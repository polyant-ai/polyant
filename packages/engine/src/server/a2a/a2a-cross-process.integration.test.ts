// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Engine processes sharing A2A tasks through one real Postgres. Each "process"
 * is its own registry with its own task store and its own listening
 * connection. Only a real database shows whether a cancel reaches the turn
 * that holds the abort, whether a write that missed another's is refused, and
 * whether a reused slug reaches the previous agent's tasks. Self-skips without
 * one.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { Role, TaskState, type Part, type Task } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { config } from "../../config.js";
import { db, queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";
import { instances } from "../../instances/schema.js";
import { organizations, workspaces } from "../../organizations/organization.schema.js";
import { sweepExpiredHandoffs } from "../../background/handoff-sweep.js";

vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

const { A2aHandlerRegistry } = await import("./a2a-handler.registry.js");
const { PostgresTaskStore } = await import("./postgres-task.store.js");

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-a2a-${Date.now()}`;
const SLUG = asInstanceSlug(MARKER);
const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };

const taskAt = (id: string, state: TaskState, chunks = 0): Task => ({
  id,
  contextId: "c1",
  status: { state, message: undefined, timestamp: new Date().toISOString() },
  artifacts: chunks ? [{ artifactId: "response", name: "response", description: "", parts: Array.from({ length: chunks }, () => textPart), metadata: undefined, extensions: [] }] : [],
  history: [],
  metadata: undefined,
});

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
const stores: InstanceType<typeof PostgresTaskStore>[] = [];

/** One engine process: its own registry, task store and listening connection. */
async function engineProcess(streamHandler: never = hangingTurn().handler) {
  const sql = postgres(config.postgres.databaseUrl, { max: 2 });
  openConnections.push(sql);
  const registry = new A2aHandlerRegistry();
  registries.push(registry);
  registry.setStreamMessageHandler(streamHandler);
  await registry.shareAcrossProcesses({ taskStore: new PostgresTaskStore(), bus: sql });
  return registry;
}

function store(options: ConstructorParameters<typeof PostgresTaskStore>[0] = {}) {
  const created = new PostgresTaskStore(options);
  stores.push(created);
  return created;
}

async function createAgent(slug: string, workspaceId: string): Promise<string> {
  const [row] = await db.insert(instances).values({ slug, name: "itest a2a", workspaceId }).returning({ id: instances.id });
  return row!.id;
}

async function startTask(registry: InstanceType<typeof A2aHandlerRegistry>, agentId: string) {
  const events = (await registry.getHandler(asInstanceUuid(agentId), SLUG)).sendMessageStream(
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
  // The holder's handler saves each event while its caller reads the stream, as the HTTP response does.
  const drained = (async () => {
    while (!(await events.next()).done) { /* next event */ }
  })();
  return { taskId, drained };
}

describe.skipIf(!DB_AVAILABLE)("A2A tasks across engine processes (integration)", () => {
  let workspaceId = "";
  let otherOrgId = "";
  let otherWorkspaceId = "";
  let agentId = "";

  beforeAll(async () => {
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    workspaceId = ws!.id;
    const [org] = await db.insert(organizations).values({ slug: `${MARKER}-org`, name: "itest other tenant" }).returning({ id: organizations.id });
    otherOrgId = org!.id;
    const [ows] = await db.insert(workspaces).values({ organizationId: otherOrgId, slug: `${MARKER}-ws`, name: "itest other" }).returning({ id: workspaces.id });
    otherWorkspaceId = ows!.id;
    agentId = await createAgent(SLUG, workspaceId);
  });

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((r) => r.stop()));
    for (const s of stores.splice(0)) s.stop();
    await queryClient`DELETE FROM a2a_tasks WHERE instance_id IN (SELECT id FROM instances WHERE slug = ${SLUG})`;
  });

  afterAll(async () => {
    await Promise.all(openConnections.map((sql) => sql.end()));
    if (!DB_AVAILABLE) return;
    await db.delete(instances).where(eq(instances.slug, SLUG));
    if (otherWorkspaceId) await db.delete(workspaces).where(eq(workspaces.id, otherWorkspaceId));
    if (otherOrgId) await db.delete(organizations).where(eq(organizations.id, otherOrgId));
  });

  it("finds a task started on another process and cancels it there, answering after the turn stopped", async () => {
    const running = hangingTurn();
    const holder = await engineProcess(running.handler);
    const other = await engineProcess();
    const { taskId, drained } = await startTask(holder, agentId);
    await vi.waitFor(() => expect(running.turn.signal).toBeDefined());

    const otherHandler = await other.getHandler(asInstanceUuid(agentId), SLUG);
    await vi.waitFor(async () => {
      const seen = await otherHandler.getTask({ tenant: "", id: taskId, historyLength: undefined }, context);
      expect(seen.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    });

    const canceled = await otherHandler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
    const answeredAt = performance.now();

    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(running.turn.signal?.aborted).toBe(true);
    expect(running.turn.abortedAt).toBeLessThanOrEqual(answeredAt);
    await drained;
  });

  it("refuses with a retryable error, and leaves the task running, when the process that claims the turn does not answer", async () => {
    // A claim renewed by a process whose cancel listener is down: it holds the
    // lease but never hears the request.
    const deaf = store();
    deaf.hold(agentId, "deaf-task");
    await deaf.save(taskAt("deaf-task", TaskState.TASK_STATE_WORKING), context, agentId);
    const other = await engineProcess();

    await expect(
      (await other.getHandler(asInstanceUuid(agentId), SLUG)).cancelTask({ tenant: "", id: "deaf-task", metadata: undefined }, context),
    ).rejects.toThrow(/try the cancel again/i);
    expect((await store().load("deaf-task", context, agentId))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  });

  it("marks canceled a running task whose claim lapsed: its process is gone", async () => {
    const gone = store({ leaseMs: 150 });
    gone.hold(agentId, "orphan-task");
    await gone.save(taskAt("orphan-task", TaskState.TASK_STATE_WORKING), context, agentId);
    gone.stop(); // the process died: nobody renews the claim
    await new Promise((resolve) => setTimeout(resolve, 250));
    const other = await engineProcess();

    const canceled = await (await other.getHandler(asInstanceUuid(agentId), SLUG)).cancelTask({ tenant: "", id: "orphan-task", metadata: undefined }, context);

    expect(canceled.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it("keeps a claimed task alive past its time to live while the claim is renewed", async () => {
    const runner = store({ ttlMs: 100, leaseMs: 300 });
    runner.hold(agentId, "long-task");
    await runner.save(taskAt("long-task", TaskState.TASK_STATE_WORKING), context, agentId);
    const [{ first }] = await queryClient<{ first: Date }[]>`
      SELECT lease_expires_at AS first FROM a2a_tasks WHERE task_id = 'long-task'`;

    // Past the claim's first expiry and the task's time to live, by the database
    // clock: only a renewal keeps the claim, and with it the task, alive.
    await vi.waitFor(async () => {
      const [row] = await queryClient<{ renewed: boolean; past: boolean }[]>`
        SELECT lease_expires_at > ${first} AS renewed, clock_timestamp() > ${first} AS past
        FROM a2a_tasks WHERE task_id = 'long-task'`;
      expect(row).toEqual({ renewed: true, past: true });
    }, { timeout: 5_000, interval: 50 });

    expect((await store().load("long-task", context, agentId))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  });

  it("sweeps expired tasks on its own clock, but never one a running turn still claims", async () => {
    const s = store({ ttlMs: 100, leaseMs: 5_000 });
    await s.save(taskAt("done-task", TaskState.TASK_STATE_COMPLETED), context, agentId);
    s.hold(agentId, "claimed-task");
    await s.save(taskAt("claimed-task", TaskState.TASK_STATE_WORKING), context, agentId);
    await new Promise((resolve) => setTimeout(resolve, 200));

    await sweepExpiredHandoffs();

    const left = await queryClient<{ task_id: string }[]>`SELECT task_id FROM a2a_tasks WHERE instance_id = ${agentId} ORDER BY task_id`;
    expect(left.map((r) => r.task_id)).toEqual(["claimed-task"]);
  });

  it("refuses a follow-up for a task whose turn another process runs", async () => {
    const runner = store();
    runner.hold(agentId, "busy-task");
    await runner.save(taskAt("busy-task", TaskState.TASK_STATE_WORKING), context, agentId);
    const other = await engineProcess();

    await expect(
      (await other.getHandler(asInstanceUuid(agentId), SLUG)).sendMessage(
        {
          tenant: "",
          message: { messageId: "m2", contextId: "c1", taskId: "busy-task", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
          configuration: undefined,
          metadata: undefined,
        },
        context,
      ),
    ).rejects.toThrow(/still running/);
  });

  it("starts only one of two follow-ups sent to two processes at once", async () => {
    await store().save(taskAt("waiting-task", TaskState.TASK_STATE_INPUT_REQUIRED), context, agentId);
    const one = hangingTurn();
    const two = hangingTurn();
    const followUp = async (registry: InstanceType<typeof A2aHandlerRegistry>, messageId: string) =>
      (await registry.getHandler(asInstanceUuid(agentId), SLUG)).sendMessageStream(
        {
          tenant: "",
          message: { messageId, contextId: "c1", taskId: "waiting-task", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
          configuration: undefined,
          metadata: undefined,
        },
        context,
      );
    const streams = [await followUp(await engineProcess(one.handler), "f1"), await followUp(await engineProcess(two.handler), "f2")];

    const outcomes = await Promise.allSettled(streams.map((events) => events.next()));

    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
    expect(String((outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/still running/);
    const won = outcomes[0]!.status === "fulfilled" ? 0 : 1;
    await vi.waitFor(() => expect([one, two][won]!.turn.signal).toBeDefined());
    // Stop the turn that started, through its own process, and read its stream to the end.
    const draining = (async () => {
      while (!(await streams[won]!.next()).done) { /* next event */ }
    })();
    await (await registries[won]!.getHandler(asInstanceUuid(agentId), SLUG)).cancelTask({ tenant: "", id: "waiting-task", metadata: undefined }, context);
    await draining;
  });

  it("does not claim an expired task for a follow-up: the task is gone", async () => {
    await store({ ttlMs: 100 }).save(taskAt("stale-task", TaskState.TASK_STATE_INPUT_REQUIRED), context, agentId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const other = await engineProcess();

    await expect(
      (await other.getHandler(asInstanceUuid(agentId), SLUG)).sendMessage(
        {
          tenant: "",
          message: { messageId: "m3", contextId: "c1", taskId: "stale-task", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
          configuration: undefined,
          metadata: undefined,
        },
        context,
      ),
    ).rejects.toThrow(/not found/i);
    const [row] = await queryClient<{ holder: string | null }[]>`SELECT holder FROM a2a_tasks WHERE task_id = 'stale-task'`;
    expect(row?.holder ?? null).toBeNull();
  });

  it("keeps the claim of a follow-up whose turn started, even when saving its progress fails", async () => {
    await store().save(taskAt("flaky-task", TaskState.TASK_STATE_INPUT_REQUIRED), context, agentId);
    const running = hangingTurn();
    // A process whose task store refuses the running state's save once the turn has started.
    const sql = postgres(config.postgres.databaseUrl, { max: 2 });
    openConnections.push(sql);
    const real = store();
    const failing = {
      viewFor: (instanceId: string) => {
        const view = real.viewFor(instanceId);
        return {
          ...view,
          save: async (task: Task, ctx: typeof context) => {
            if (task.status?.state === TaskState.TASK_STATE_WORKING) throw new Error("save failed");
            return view.save(task, ctx);
          },
        };
      },
      hold: real.hold.bind(real),
      release: real.release.bind(real),
      claim: real.claim.bind(real),
      abandonClaim: real.abandonClaim.bind(real),
      stop: real.stop.bind(real),
    };
    const flaky = new A2aHandlerRegistry();
    registries.push(flaky);
    flaky.setStreamMessageHandler(running.handler);
    await flaky.shareAcrossProcesses({ taskStore: failing, bus: sql });
    const followUp = (registry: InstanceType<typeof A2aHandlerRegistry>, messageId: string) =>
      registry.getHandler(asInstanceUuid(agentId), SLUG).then((h) =>
        h.sendMessage(
          {
            tenant: "",
            message: { messageId, contextId: "c1", taskId: "flaky-task", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
            configuration: undefined,
            metadata: undefined,
          },
          context,
        ),
      );

    await expect(followUp(flaky, "f1")).rejects.toThrow();
    expect(running.turn.signal?.aborted).toBe(false);
    // Past the release grace a released claim would be cleared; this one must stay.
    await new Promise((resolve) => setTimeout(resolve, 2_300));

    await expect(followUp(await engineProcess(), "f2")).rejects.toThrow(/still running/);
  });

  it("stops a turn at its local deadline even while its renewal query hangs", async () => {
    const runner = store({ leaseMs: 300 });
    const lost = vi.fn();
    runner.hold(agentId, "hung-task", lost);
    await runner.save(taskAt("hung-task", TaskState.TASK_STATE_WORKING), context, agentId);
    const locker = await queryClient.reserve();
    try {
      // Every renewal now waits on this row lock and never answers.
      await locker`BEGIN`;
      await locker`SELECT 1 FROM a2a_tasks WHERE task_id = 'hung-task' FOR UPDATE`;

      await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), { timeout: 1_000, interval: 10 });
    } finally {
      await locker`ROLLBACK`;
      locker.release();
    }
  });

  it("refuses a finished state from a process that does not hold the running turn", async () => {
    const runner = store();
    runner.hold(agentId, "held-task");
    await runner.save(taskAt("held-task", TaskState.TASK_STATE_WORKING), context, agentId);
    const outsider = store();
    await outsider.load("held-task", context, agentId);

    await expect(outsider.save(taskAt("held-task", TaskState.TASK_STATE_COMPLETED), context, agentId)).rejects.toThrow(/another engine process/);

    expect((await store().load("held-task", context, agentId))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  });

  it("stops a running turn whose claim another process took", async () => {
    const runner = store({ leaseMs: 150 });
    const lost = vi.fn();
    runner.hold(agentId, "taken-task", lost);
    await runner.save(taskAt("taken-task", TaskState.TASK_STATE_WORKING), context, agentId);

    await queryClient`UPDATE a2a_tasks SET holder = 'another-process' WHERE task_id = 'taken-task'`;

    await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), { timeout: 2_000 });
  });

  it("never puts a finished task back to running, and refuses a write that missed another's", async () => {
    const late = store();
    const finisher = store();
    await finisher.save(taskAt("race-task", TaskState.TASK_STATE_WORKING), context, agentId);
    expect((await late.load("race-task", context, agentId))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(await finisher.load("race-task", context, agentId)).toBeDefined();

    await finisher.save(taskAt("race-task", TaskState.TASK_STATE_COMPLETED, 3), context, agentId);
    await expect(late.save(taskAt("race-task", TaskState.TASK_STATE_WORKING, 1), context, agentId)).rejects.toThrow(/another engine process/);

    const stored = await store().load("race-task", context, agentId);
    expect(stored?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(stored?.artifacts[0]?.parts).toHaveLength(3);
  });

  it("serves a running task's state from this process only once the database accepted it", async () => {
    const doomed = await createAgent(`${MARKER}-doomed`, workspaceId);
    const runner = store();
    runner.hold(doomed, "confirm-task");
    await runner.save(taskAt("confirm-task", TaskState.TASK_STATE_WORKING), context, doomed);
    // The agent is deleted meanwhile: the next write fails in the database.
    await db.delete(instances).where(eq(instances.id, doomed));

    await expect(runner.save(taskAt("confirm-task", TaskState.TASK_STATE_INPUT_REQUIRED), context, doomed)).rejects.toThrow(/SQLSTATE/);

    expect((await runner.load("confirm-task", context, doomed))?.status?.state).not.toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
  });

  it("writes a state change at once, and folds content-only saves into one later write", async () => {
    const writer = store({ contentWriteDelayMs: 100 });
    const reader = store();
    writer.hold(agentId, "t-stream");
    const chunksSeenBy = async (s: InstanceType<typeof PostgresTaskStore>) =>
      (await s.load("t-stream", context, agentId))?.artifacts[0]?.parts.length ?? 0;

    await writer.save(taskAt("t-stream", TaskState.TASK_STATE_WORKING), context, agentId);
    for (let n = 1; n <= 20; n++) await writer.save(taskAt("t-stream", TaskState.TASK_STATE_WORKING, n), context, agentId);

    expect(await chunksSeenBy(writer)).toBe(20);
    expect(await chunksSeenBy(reader)).toBe(0);
    await vi.waitFor(async () => expect(await chunksSeenBy(reader)).toBe(20), { timeout: 2_000 });

    await writer.save(taskAt("t-stream", TaskState.TASK_STATE_COMPLETED, 20), context, agentId);
    expect((await reader.load("t-stream", context, agentId))?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("forgets a task once it expires, and keeps one partition per agent whatever tenant a caller sends", async () => {
    const s = store({ ttlMs: 200 });
    await s.save(taskAt("t-scope", TaskState.TASK_STATE_COMPLETED), { ...context, tenant: "caller-picked" } as typeof context, agentId);

    expect((await s.load("t-scope", { ...context, tenant: "another" } as typeof context, agentId))?.contextId).toBe("c1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await s.load("t-scope", context, agentId)).toBeUndefined();
  });

  it("reports a failed write with its SQLSTATE only, never the task it carried", async () => {
    const s = store();
    const secret = { ...taskAt("t-redact", TaskState.TASK_STATE_WORKING), history: [{ messageId: "m", contextId: "c1", taskId: "t-redact", role: Role.ROLE_USER, parts: [{ ...textPart, content: { $case: "text" as const, value: "my-private-words" } }], metadata: undefined, extensions: [], referenceTaskIds: [] }] };

    // An agent id that does not exist: the foreign key refuses the row.
    const failure = await s.save(secret, context, "00000000-0000-4000-8000-000000000000").catch((err: unknown) => err as Error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("A2A task store save failed (SQLSTATE 23503)");
    expect(JSON.stringify(failure)).not.toContain("my-private-words");
    expect(String((failure as Error).cause ?? "")).not.toContain("my-private-words");
  });

  it("gives a slug reused by an agent of another organization none of the previous agent's tasks", async () => {
    const before = await engineProcess();
    const { taskId, drained } = await startTask(before, agentId);
    await vi.waitFor(async () => expect((await store().load(taskId, context, agentId))?.id).toBe(taskId));
    await (await before.getHandler(asInstanceUuid(agentId), SLUG)).cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
    await drained;

    await db.delete(instances).where(eq(instances.id, agentId));
    expect((await queryClient`SELECT 1 FROM a2a_tasks WHERE task_id = ${taskId}`).length).toBe(0);
    agentId = await createAgent(SLUG, otherWorkspaceId);

    const reused = await before.getHandler(asInstanceUuid(agentId), SLUG);
    await expect(reused.getTask({ tenant: "", id: taskId, historyLength: undefined }, context)).rejects.toThrow(/not found/i);
    const listed = await reused.listTasks({ tenant: "", contextId: "", status: 0, pageSize: undefined, pageToken: "", historyLength: undefined, statusTimestampAfter: undefined, includeArtifacts: false }, context);
    expect(listed.tasks).toHaveLength(0);

    // Without the delete, a row of the previous agent's id is not this agent's either.
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${`${MARKER}-ghost`}, 'ghost', ${workspaceId})`;
    const [ghost] = await queryClient<{ id: string }[]>`SELECT id FROM instances WHERE slug = ${`${MARKER}-ghost`}`;
    await store().save(taskAt("ghost-task", TaskState.TASK_STATE_COMPLETED), context, ghost!.id);
    await expect(reused.getTask({ tenant: "", id: "ghost-task", historyLength: undefined }, context)).rejects.toThrow(/not found/i);
    await queryClient`DELETE FROM instances WHERE id = ${ghost!.id}`;
  });
});
