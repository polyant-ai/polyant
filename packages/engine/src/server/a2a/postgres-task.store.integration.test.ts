// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The A2A task store against a real Postgres, with two store instances standing
 * for two independent stores. The breaks it catches: a task saved by one store
 * is not found by another; the store grows past its cap or keeps an expired
 * task; one agent, tenant or owner reads another's task; a streamed chunk costs
 * a write; a turn that ends after another store canceled its task turns it
 * back into completed; a copy in memory hides a final state the table holds;
 * a task left working by a turn that stopped stays working; a message to a
 * task whose turn runs in another store is let through.
 *
 * Self-skips when no migrated database is reachable.
 */

import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { Task, TaskState, type ListTasksRequest } from "@a2a-js/sdk";
import { RequestMalformedError } from "@a2a-js/sdk/errors";
import type { ServerCallContext } from "@a2a-js/sdk/server";

import { db } from "../../database/client.js";
import { lockTestResource, resolveDatabaseAvailability } from "../../database/test-db.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { PostgresTaskStore, deleteExpiredA2aTasks, refuseMessageToRunningTask } from "./postgres-task.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const PREFIX = `itest-a2a-store-${randomUUID().slice(0, 8)}`;
let slug = "";

function ctx(tenant = "t"): ServerCallContext {
  return { tenant } as unknown as ServerCallContext;
}

function task(id: string, contextId = "c1", state = TaskState.TASK_STATE_COMPLETED): Task {
  return {
    id,
    contextId,
    status: { state, message: undefined, timestamp: new Date().toISOString() },
    artifacts: [],
    history: [],
    metadata: undefined,
  };
}

function withChunk(t: Task, text: string): Task {
  return {
    ...t,
    artifacts: [
      {
        artifactId: "response",
        name: "response",
        description: "",
        parts: [{ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" }],
        metadata: undefined,
        extensions: [],
      },
    ],
  };
}

function listParams(over: Partial<ListTasksRequest> = {}): ListTasksRequest {
  return { tenant: "t", contextId: "", status: undefined, pageToken: "", ...over } as unknown as ListTasksRequest;
}

const store = (max?: number, ttl?: number) => new PostgresTaskStore(max, ttl, () => "owner");

/** A store that takes every task it does not run for one still running elsewhere. */
function reader(): PostgresTaskStore {
  const s = store();
  s.setLiveness({ abandonedAfterMs: () => Number.POSITIVE_INFINITY });
  return s;
}

async function storedRow(taskId: string) {
  const [row] = await db
    .select({ state: a2aTasks.state, task: a2aTasks.task })
    .from(a2aTasks)
    .where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, taskId)));
  return row;
}

// The cap is counted across the whole table: no other suite's tasks while it trims.
const releaseTasksLock = await lockTestResource("itest:a2a-tasks-table", "exclusive");

beforeEach(() => {
  slug = `${PREFIX}-${randomUUID().slice(0, 8)}`;
});

afterAll(async () => {
  if (DB_AVAILABLE) await db.delete(a2aTasks).where(like(a2aTasks.slug, `${PREFIX}%`));
  await releaseTasksLock();
});

describe.skipIf(!DB_AVAILABLE)("PostgresTaskStore (integration)", () => {
  it.each(["not-base64!", Buffer.from(JSON.stringify(["2026-02-30T00:00:00.000000Z", "a"])).toString("base64url")])(
    "rejects malformed page tokens as malformed requests", async (pageToken) => {
      await expect(store().viewFor(slug).list(listParams({ pageToken }), ctx())).rejects.toBeInstanceOf(RequestMalformedError);
    },
  );
  it("finds a task another store saved", async () => {
    await store().viewFor(slug).save(task("a"), ctx());
    expect((await store().viewFor(slug).load("a", ctx()))?.id).toBe("a");
  });

  it("drops the task written longest ago when over the cap", async () => {
    const view = store(2).viewFor(slug);
    await view.save(task(`a-${slug}`), ctx());
    await view.save(task(`b-${slug}`), ctx());
    await view.save(task(`c-${slug}`), ctx());

    expect(await view.load(`a-${slug}`, ctx())).toBeUndefined();
    expect(await view.load(`b-${slug}`, ctx())).toBeDefined();
    expect(await view.load(`c-${slug}`, ctx())).toBeDefined();
  });

  it("does not return an expired task, and the housekeeping drops it", async () => {
    const view = store(100, -1).viewFor(slug);
    await view.save(task("a"), ctx());
    expect(await view.load("a", ctx())).toBeUndefined();
    expect((await view.list(listParams(), ctx())).tasks).toEqual([]);
    await deleteExpiredA2aTasks();
    expect(await storedRow("a")).toBeUndefined();
  });

  it("keeps tenants and agents apart", async () => {
    const shared = store();
    await shared.viewFor(slug).save(task("a"), ctx("tenant-1"));
    expect(await shared.viewFor(slug).load("a", ctx("tenant-2"))).toBeUndefined();
    expect(await shared.viewFor(`${slug}-other`).load("a", ctx("tenant-1"))).toBeUndefined();
    expect(await shared.viewFor(slug).load("a", ctx("tenant-1"))).toBeDefined();
  });

  it("lists only the caller's tasks, filtered, in the order they were created, with the page size clamped", async () => {
    const view = store().viewFor(slug);
    await view.save(task("a", "c1"), ctx("t1"));
    await view.save(task("b", "c2"), ctx("t1"));
    await view.save(task("w", "c1", TaskState.TASK_STATE_WORKING), ctx("t1"));
    await view.save(task("z", "c1"), ctx("t2"));
    await store().viewFor(`${slug}-other`).save(task("o", "c1"), ctx("t1"));

    const byContext = await view.list(listParams({ contextId: "c1" }), ctx("t1"));
    expect(byContext.tasks.map((t) => t.id)).toEqual(["a", "w"]);
    expect(byContext.totalSize).toBe(2);
    expect(byContext.nextPageToken).toBe("");

    const working = await view.list(listParams({ status: TaskState.TASK_STATE_WORKING }), ctx("t1"));
    expect(working.tasks.map((t) => t.id)).toEqual(["w"]);

    const firstPage = await view.list(listParams({ pageSize: 1 }), ctx("t1"));
    expect(firstPage.tasks.map((t) => t.id)).toEqual(["a"]);
    expect(firstPage.totalSize).toBe(3);
    expect((await view.list(listParams({ pageSize: 9999 }), ctx("t1"))).pageSize).toBe(100);
  });

  it("paginates through all matching tasks", async () => {
    const view = reader().viewFor(slug);
    for (const id of ["a", "b", "c"]) await view.save(task(id), ctx());
    const first = await view.list(listParams({ pageSize: 1 }), ctx());
    expect(first.tasks.map((t) => t.id)).toEqual(["a"]);
    expect(first.nextPageToken).not.toBe("");
    const second = await view.list(listParams({ pageSize: 1, pageToken: first.nextPageToken }), ctx());
    expect(second.tasks.map((t) => t.id)).toEqual(["b"]);
    const third = await view.list(listParams({ pageSize: 1, pageToken: second.nextPageToken }), ctx());
    expect(third.tasks.map((t) => t.id)).toEqual(["c"]);
    expect(third.nextPageToken).toBe("");
    expect(third.totalSize).toBe(3);
  });

  it("deserializes only the requested page of retained tasks", async () => {
    const view = store().viewFor(slug);
    for (const id of ["a", "b", "c"]) await view.save(task(id), ctx());
    const deserialize = vi.spyOn(Task, "fromJSON");
    try {
      expect((await view.list(listParams({ pageSize: 1 }), ctx())).tasks).toHaveLength(1);
      expect(deserialize).toHaveBeenCalledTimes(1);
    } finally {
      deserialize.mockRestore();
    }
  });

  it("does not deserialize locally running tasks while checking abandonment", async () => {
    const shared = store();
    shared.setLiveness({ abandonedAfterMs: () => -1 });
    const view = shared.viewFor(slug);
    for (const id of ["a", "b", "c"]) await view.save(task(id, "c1", TaskState.TASK_STATE_WORKING), ctx());
    const deserialize = vi.spyOn(Task, "fromJSON");
    try {
      expect((await view.list(listParams({ pageSize: 1 }), ctx())).tasks).toHaveLength(1);
      expect(deserialize).not.toHaveBeenCalled();
    } finally {
      deserialize.mockRestore();
    }
  });

  it("does not abandon a task running on an older engine when listing completed tasks", async () => {
    const runner = store().viewFor(slug);
    await runner.save(task("remote", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await db.update(a2aTasks).set({ expiresAt: sql`now() + interval '590 seconds'` }).where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, "remote")));
    const other = store().viewFor(slug);
    expect((await other.list(listParams({ status: TaskState.TASK_STATE_COMPLETED }), ctx())).tasks).toEqual([]);
    await runner.save(task("remote"), ctx());
    expect((await other.load("remote", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("keeps a live remote task through simultaneous listings on two engines", async () => {
    const runner = store().viewFor(slug);
    await runner.save(task("remote", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await db.update(a2aTasks).set({ expiresAt: sql`now() + interval '590 seconds'` }).where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, "remote")));
    const readers = [store().viewFor(slug), store().viewFor(slug)];
    const pages = await Promise.all(readers.map((view) => view.list(listParams({ status: TaskState.TASK_STATE_WORKING }), ctx())));
    expect(pages.map((page) => page.tasks.map((t) => t.id))).toEqual([["remote"], ["remote"]]);
    await runner.save(task("remote"), ctx());
    expect((await readers[0]!.load("remote", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("closes abandoned tasks before filtering and paging by status", async () => {
    await store().viewFor(slug).save(task("abandoned", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await db.update(a2aTasks).set({ expiresAt: sql`now() + interval '590 seconds'` }).where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, "abandoned")));
    const local = store();
    local.setLiveness({ abandonedAfterMs: () => 1000 });
    const view = local.viewFor(slug);
    await view.save(task("live", "c1", TaskState.TASK_STATE_WORKING), ctx());
    const working = await view.list(listParams({ status: TaskState.TASK_STATE_WORKING, pageSize: 1 }), ctx());
    expect(working.tasks.map((t) => t.id)).toEqual(["live"]);
    expect(working.totalSize).toBe(1);
    const failed = await view.list(listParams({ status: TaskState.TASK_STATE_FAILED }), ctx());
    expect(failed.tasks.map((t) => t.id)).toEqual(["abandoned"]);
  });

  it("writes a running task at each change of state, never at a streamed chunk", async () => {
    const runner = store().viewFor(slug);
    const working = task("s", "c1", TaskState.TASK_STATE_WORKING);
    await runner.save(working, ctx());
    await runner.save(withChunk(working, "partial"), ctx());

    // The running store reads its own latest copy; another reads the last written state.
    expect((await runner.load("s", ctx()))?.artifacts).toHaveLength(1);
    const elsewhere = await reader().viewFor(slug).load("s", ctx());
    expect(elsewhere?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(elsewhere?.artifacts).toEqual([]);

    const done = withChunk(task("s", "c1", TaskState.TASK_STATE_COMPLETED), "partial and final");
    await runner.save(done, ctx());
    const written = await store().viewFor(slug).load("s", ctx());
    expect(written?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
    expect(written?.artifacts[0]?.parts[0]?.content).toEqual({ $case: "text", value: "partial and final" });
  });

  it("leaves a task another store finished in its final state", async () => {
    const runner = store().viewFor(slug);
    await runner.save(task("x", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await store().viewFor(slug).save(task("x", "c1", TaskState.TASK_STATE_CANCELED), ctx());

    await runner.save(task("x", "c1", TaskState.TASK_STATE_COMPLETED), ctx());
    expect((await storedRow("x"))?.state).toBe(TaskState.TASK_STATE_CANCELED);

    // The same final state is still written: the runner's copy of a cancel it carried out.
    await runner.save(withChunk(task("x", "c1", TaskState.TASK_STATE_CANCELED), "partial"), ctx());
    expect((await store().viewFor(slug).load("x", ctx()))?.artifacts).toHaveLength(1);
  });

  it("lists the table's final state over the copy in memory of a task canceled elsewhere", async () => {
    const runner = store().viewFor(slug);
    await runner.save(withChunk(task("l", "c1", TaskState.TASK_STATE_WORKING), "partial"), ctx());
    await store().viewFor(slug).save(task("l", "c1", TaskState.TASK_STATE_CANCELED), ctx());

    const listed = await runner.list(listParams(), ctx());
    expect(listed.tasks.map((t) => t.status?.state)).toEqual([TaskState.TASK_STATE_CANCELED]);
    const canceledOnly = await runner.list(listParams({ status: TaskState.TASK_STATE_CANCELED }), ctx());
    expect(canceledOnly.tasks.map((t) => t.status?.state)).toEqual([TaskState.TASK_STATE_CANCELED]);
  });

  it("keeps a rejected running task in the cancellation poll while reading its final state", async () => {
    const shared = store();
    const runner = shared.viewFor(slug);
    await runner.save(task("r", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await store().viewFor(slug).save(task("r", "c1", TaskState.TASK_STATE_CANCELED), ctx());
    await runner.save(task("r", "c1", TaskState.TASK_STATE_WORKING), ctx());
    expect((await runner.load("r", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(shared.runningTasks()).toContainEqual({ slug, taskId: "r" });

    await runner.save(task("f", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await store().viewFor(slug).save(task("f", "c1", TaskState.TASK_STATE_CANCELED), ctx());
    expect((await runner.load("f", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(shared.runningTasks()).toContainEqual({ slug, taskId: "f" });
    shared.forgetRunning("f");
    expect((await runner.load("f", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(shared.runningTasks()).not.toContainEqual({ slug, taskId: "f" });
  });

  it("refuses a message to a task whose turn runs, through this store or another, and lets it through once the turn ended or stopped", async () => {
    const running = store().viewFor(slug);
    await running.save(task("r", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await running.save(task("s", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await running.save(task("d", "c1", TaskState.TASK_STATE_COMPLETED), ctx());
    await running.save(task("q", "c1", TaskState.TASK_STATE_INPUT_REQUIRED), ctx());
    const elsewhere = reader().viewFor(slug);

    for (const view of [running, elsewhere]) {
      await expect(refuseMessageToRunningTask(view, "r", ctx())).rejects.toMatchObject({ name: "UnsupportedOperationError" });
      await expect(refuseMessageToRunningTask(view, "s", ctx())).rejects.toMatchObject({ name: "UnsupportedOperationError" });
      // A final task is refused by the SDK itself, a task waiting for input takes the message, an unknown one is not found there.
      await expect(refuseMessageToRunningTask(view, "d", ctx())).resolves.toBeUndefined();
      await expect(refuseMessageToRunningTask(view, "q", ctx())).resolves.toBeUndefined();
      await expect(refuseMessageToRunningTask(view, "missing", ctx())).resolves.toBeUndefined();
      await expect(refuseMessageToRunningTask(view, undefined, ctx())).resolves.toBeUndefined();
    }

    // The turn ended: the message reaches the SDK, which answers for the final state.
    await running.save(task("r", "c1", TaskState.TASK_STATE_COMPLETED), ctx());
    await expect(refuseMessageToRunningTask(elsewhere, "r", ctx())).resolves.toBeUndefined();
    // A turn left working by an engine that stopped is closed as failed when read, and refuses nothing.
    const confirmedStopped = store();
    confirmedStopped.setLiveness({ abandonedAfterMs: () => -1 });
    await expect(refuseMessageToRunningTask(confirmedStopped.viewFor(slug), "s", ctx())).resolves.toBeUndefined();
    expect((await storedRow("s"))?.state).toBe(TaskState.TASK_STATE_FAILED);
  });

  it("closes as failed a task left working by a turn that stopped, when it is read, and never one running here", async () => {
    // Saved before the reading store was created: the engine that ran it stopped.
    const stopped = store().viewFor(slug);
    await stopped.save(task("o", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await stopped.save(task("p", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await stopped.save(task("i", "c1", TaskState.TASK_STATE_INPUT_REQUIRED), ctx());
    const restarted = store();
    restarted.setLiveness({ abandonedAfterMs: () => -1 });
    const view = restarted.viewFor(slug);
    await view.save(task("h", "c1", TaskState.TASK_STATE_WORKING), ctx());

    expect((await view.load("o", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect((await storedRow("o"))?.state).toBe(TaskState.TASK_STATE_FAILED);
    const listed = await view.list(listParams(), ctx());
    expect(Object.fromEntries(listed.tasks.map((t) => [t.id, t.status?.state]))).toEqual({
      o: TaskState.TASK_STATE_FAILED,
      p: TaskState.TASK_STATE_FAILED,
      i: TaskState.TASK_STATE_INPUT_REQUIRED,
      h: TaskState.TASK_STATE_WORKING,
    });
    expect((await storedRow("p"))?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect((await storedRow("h"))?.state).toBe(TaskState.TASK_STATE_WORKING);

    // A store told the task is alive elsewhere leaves it working.
    await stopped.save(task("e", "c1", TaskState.TASK_STATE_WORKING), ctx());
    expect((await reader().viewFor(slug).load("e", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
  });

  it("answers a database failure with a fixed message, never the SQL", async () => {
    const sqlError = new Error('Failed query: select "task" from "a2a_tasks" where "slug" = $1 params: secret-slug');
    const view = store().viewFor(slug);
    const failures = [
      vi.spyOn(db, "insert").mockImplementation(() => {
        throw sqlError;
      }),
      vi.spyOn(db, "select").mockImplementation(() => {
        throw sqlError;
      }),
    ];
    try {
      const calls = [
        () => view.save(task("x"), ctx()),
        () => view.load("x", ctx()),
        () => view.list(listParams(), ctx()),
      ];
      for (const call of calls) {
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe("Task store unavailable");
      }
    } finally {
      for (const spy of failures) spy.mockRestore();
    }
  });

  it("never closes a task written between the read and the close", async () => {
    await store().viewFor(slug).save(task("w", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await db
      .update(a2aTasks)
      .set({ expiresAt: sql`now() + interval '598 seconds'` })
      .where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, "w")));

    const closer = store();
    closer.setLiveness({ abandonedAfterMs: () => 500 });
    const original = db.transaction.bind(db);
    // The owner writes after the reader has the old row and before it closes.
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (...args: Parameters<typeof db.transaction>) => {
      await store().viewFor(slug).save(task("w", "c1", TaskState.TASK_STATE_WORKING), ctx());
      return original(...args);
    });
    const loaded = await closer.viewFor(slug).load("w", ctx());
    spy.mockRestore();

    expect(loaded?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect((await storedRow("w"))?.state).toBe(TaskState.TASK_STATE_WORKING);
  });
});
