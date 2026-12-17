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
import { TaskState, type ListTasksRequest, type Task } from "@a2a-js/sdk";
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

async function expireLease(taskId: string) {
  await db.update(a2aTasks)
    .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
    .where(and(eq(a2aTasks.slug, slug), eq(a2aTasks.taskId, taskId)));
}

async function storedRow(taskId: string) {
  const [row] = await db
    .select({ state: a2aTasks.state, task: a2aTasks.task, version: sql<string>`xmin::text` })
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

  it("continues a filtered listing on another replica without skipping tied or sub-millisecond rows", async () => {
    const a = store().viewFor(slug);
    const b = store().viewFor(slug);
    for (const id of ["b", "a", "c", "d", "e"]) await a.save(task(id), ctx());
    await a.save(task("other", "c2"), ctx());
    await db.update(a2aTasks)
      .set({ createdAt: sql`'2026-01-01 00:00:00.000001+00'::timestamptz +
        case when task_id in ('a', 'b') then interval '0' else interval '1 microsecond' end` })
      .where(eq(a2aTasks.slug, slug));

    let pageToken = "";
    const ids: string[] = [];
    for (const view of [a, b, a]) {
      const page = await view.list(listParams({ pageSize: 2, pageToken, contextId: "c1" }), ctx());
      expect(page.totalSize).toBe(5);
      ids.push(...page.tasks.map((t) => t.id));
      pageToken = page.nextPageToken;
      expect(Boolean(pageToken)).toBe(ids.length < 5);
    }
    expect(ids).toEqual(["a", "b", "c", "d", "e"]);
    await expect(b.list(listParams({ pageToken: "invalid" }), ctx())).rejects.toMatchObject({ name: "RequestMalformedError" });
  });

  it("lets a live owner complete after another replica starts and reads its task", async () => {
    const a = store().viewFor(slug);
    await a.save(task("live", "c1", TaskState.TASK_STATE_WORKING), ctx());
    const b = store().viewFor(slug);
    expect((await b.load("live", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect((await b.list(listParams(), ctx())).tasks[0]?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    await a.save(task("live"), ctx());
    expect((await b.load("live", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });

  it("filters before abandonment and closes an expired lease once across competing readers", async () => {
    const a = store().viewFor(slug);
    const b = store().viewFor(slug);
    const c = store().viewFor(slug);
    await a.save(task("dead", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await expireLease("dead");
    expect((await b.list(listParams({ status: TaskState.TASK_STATE_COMPLETED }), ctx())).tasks).toEqual([]);
    expect((await storedRow("dead"))?.state).toBe(TaskState.TASK_STATE_WORKING);

    const reads = await Promise.all([b.load("dead", ctx()), c.load("dead", ctx())]);
    expect(reads[0]?.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(reads[1]?.status).toEqual(reads[0]?.status);
    const closed = await storedRow("dead");
    expect(closed?.state).toBe(TaskState.TASK_STATE_FAILED);
    await b.load("dead", ctx());
    await a.save(task("dead"), ctx());
    expect((await storedRow("dead"))?.version).toBe(closed?.version);
  });

  it("writes a running task at each change of state, never at a streamed chunk", async () => {
    const runner = store().viewFor(slug);
    const working = task("s", "c1", TaskState.TASK_STATE_WORKING);
    await runner.save(working, ctx());
    await runner.save(withChunk(working, "partial"), ctx());

    // The running store reads its own latest copy; another reads the last written state.
    expect((await runner.load("s", ctx()))?.artifacts).toHaveLength(1);
    const elsewhere = await store().viewFor(slug).load("s", ctx());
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

  it("drops the copy in memory when the table refuses a write because the task is final, and when told to", async () => {
    const shared = store();
    const runner = shared.viewFor(slug);
    await runner.save(task("r", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await store().viewFor(slug).save(task("r", "c1", TaskState.TASK_STATE_CANCELED), ctx());
    await runner.save(task("r", "c1", TaskState.TASK_STATE_WORKING), ctx());
    expect((await runner.load("r", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);

    await runner.save(task("f", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await store().viewFor(slug).save(task("f", "c1", TaskState.TASK_STATE_CANCELED), ctx());
    expect((await runner.load("f", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
    shared.forgetRunning("f");
    expect((await runner.load("f", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
  });

  it("lists a copy of a running task, so the SDK trimming its history does not change the task the turn goes on to save", async () => {
    const runner = store().viewFor(slug);
    const working = { ...task("h", "c1", TaskState.TASK_STATE_WORKING), history: [{ messageId: "m1" }] } as unknown as Task;
    await runner.save(working, ctx());

    const [listed] = (await runner.list(listParams(), ctx())).tasks;
    listed!.history.length = 0; // what `historyLength: 0` does in the SDK

    expect((await runner.load("h", ctx()))?.history).toHaveLength(1);
  });

  it("refuses a message to a task whose turn runs, through this store or another, and lets it through once the turn ended or stopped", async () => {
    const running = store().viewFor(slug);
    await running.save(task("r", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await running.save(task("s", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await running.save(task("d", "c1", TaskState.TASK_STATE_COMPLETED), ctx());
    await running.save(task("q", "c1", TaskState.TASK_STATE_INPUT_REQUIRED), ctx());
    const elsewhere = store().viewFor(slug);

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
    await expireLease("s");
    await expect(refuseMessageToRunningTask(store().viewFor(slug), "s", ctx())).resolves.toBeUndefined();
    expect((await storedRow("s"))?.state).toBe(TaskState.TASK_STATE_FAILED);
  });

  it("closes as failed a task left working by a turn that stopped, when it is read, and never one running here", async () => {
    const stopped = store().viewFor(slug);
    await stopped.save(task("o", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await stopped.save(task("p", "c1", TaskState.TASK_STATE_SUBMITTED), ctx());
    await stopped.save(task("i", "c1", TaskState.TASK_STATE_INPUT_REQUIRED), ctx());
    await expireLease("o");
    await expireLease("p");
    const restarted = store();
    const view = restarted.viewFor(slug);
    await view.save(task("h", "c1", TaskState.TASK_STATE_WORKING), ctx());

    const working = await view.list(listParams({ status: TaskState.TASK_STATE_WORKING }), ctx());
    expect(working.tasks.map((t) => t.id)).toEqual(["h"]);
    expect((await storedRow("o"))?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect((await storedRow("p"))?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
    const listed = await view.list(listParams(), ctx());
    expect(Object.fromEntries(listed.tasks.map((t) => [t.id, t.status?.state]))).toEqual({
      o: TaskState.TASK_STATE_FAILED,
      p: TaskState.TASK_STATE_FAILED,
      i: TaskState.TASK_STATE_INPUT_REQUIRED,
      h: TaskState.TASK_STATE_WORKING,
    });
    expect((await storedRow("p"))?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect((await storedRow("h"))?.state).toBe(TaskState.TASK_STATE_WORKING);

    // A fresh lease survives a restart of the reader.
    await stopped.save(task("e", "c1", TaskState.TASK_STATE_WORKING), ctx());
    expect((await store().viewFor(slug).load("e", ctx()))?.status?.state).toBe(TaskState.TASK_STATE_WORKING);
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

  it("allows only the running owner to renew or finish a task, and retains it under cap pressure", async () => {
    const owner = store(1);
    const runner = owner.viewFor(slug);
    const other = store(1);
    await runner.save(task("w", "c1", TaskState.TASK_STATE_WORKING), ctx());
    await other.viewFor(slug).save(task("w"), ctx());
    await other.viewFor(slug).save(task("new"), ctx());
    expect((await storedRow("w"))?.state).toBe(TaskState.TASK_STATE_WORKING);
    expect(await other.renew(slug, "w", ctx())).toBe(false);
    expect(await owner.renew(slug, "w", ctx())).toBe(true);
    await runner.save(task("w"), ctx());
    expect(await owner.renew(slug, "w", ctx())).toBe(false);
    expect((await storedRow("w"))?.state).toBe(TaskState.TASK_STATE_COMPLETED);
  });
});
