// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The writes that end a scheduled run, against a real Postgres. A task can be
 * claimed again while an earlier run is still alive: the reaper fails an overdue
 * run and a concurrent claim takes the task, or a claimant finishes the run another
 * claimant read as due a moment ago. The `running` guard alone cannot tell the
 * claims apart, so every write that ends a run names the claim it ends, and a
 * scheduled claim re-checks that the task is still due.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import * as store from "./store.js";
import * as runLog from "./run-log.store.js";
import { scheduledTasks } from "./schema.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const created: string[] = [];

async function newTask(schedule: Parameters<typeof store.create>[0]["schedule"] = { type: "interval", everyMs: 60_000 }) {
  const task = await store.create({
    instanceId: asInstanceSlug(`itest-claims-${Date.now()}`),
    name: "claim race",
    prompt: "noop",
    schedule,
    deleteAfterRun: schedule.type === "one-shot",
  });
  created.push(task.id);
  return task.id;
}

async function claim(id: string): Promise<Date> {
  const claimed = await store.markRunning(id, { leaseTtlMs: 60_000 });
  if (!claimed) throw new Error("expected the claim to succeed");
  return claimed;
}

async function complete(id: string, conversationId: string, run: Date) {
  const task = await store.getById(id);
  return store.markCompleted(id, conversationId, run, task!.schedule as Parameters<typeof store.markCompleted>[3]);
}

/** The claim as the reaper reads it back from the running row. */
async function readClaim(id: string): Promise<store.RunClaim> {
  const row = (await store.findStuckRunning(new Date(Date.now() + 60_000))).find((t) => t.id === id);
  if (!row) throw new Error("expected a running row");
  return row.lastRunAt;
}

/** Put a task where a test needs it, bypassing the writers' validation. */
async function setRow(id: string, values: Partial<typeof scheduledTasks.$inferInsert>) {
  await db.update(scheduledTasks).set(values).where(eq(scheduledTasks.id, id));
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe.skipIf(!DB_AVAILABLE)("scheduled task run claims (integration)", () => {
  afterAll(async () => {
    for (const id of created) {
      await queryClient`DELETE FROM work_leases WHERE key = ${"scheduled-task:" + id}`;
      await store.remove(id).catch(() => {});
    }
  });

  it("refuses a second claim while the first run holds the task", async () => {
    const id = await newTask();
    await claim(id);

    expect(await store.markRunning(id, { leaseTtlMs: 60_000 })).toBeNull();
  });

  it("the reaper does not fail a claim made after the one it read", async () => {
    const id = await newTask();
    const runA = await claim(id);
    const seen = await readClaim(id);

    // Meanwhile: the run finishes and a concurrent claim takes the task again.
    await complete(id, "conversation-1", runA);
    await tick();
    await claim(id);

    expect(await store.markFailed(id, "orphaned", seen)).toBe(false);

    const row = await store.getById(id);
    expect(row?.lastRunStatus).toBe("running");
    expect(row?.consecutiveErrors).toBe(0);
  });

  it("the reaper fails the claim it read", async () => {
    const id = await newTask();
    await claim(id);
    const seen = await readClaim(id);

    expect(await store.markFailed(id, "orphaned", seen)).toBe(true);

    const row = await store.getById(id);
    expect(row?.lastRunStatus).toBe("error");
    expect(row?.consecutiveErrors).toBe(1);
  });

  it("a late completion of a reaped run leaves the newer claim running", async () => {
    const id = await newTask();
    const runA = await claim(id);
    expect(await store.markFailed(id, "orphaned", await readClaim(id))).toBe(true);
    await tick();
    await claim(id); // run B, from a concurrent claim

    expect(await complete(id, "conversation-a", runA)).toBeNull();

    const row = await store.getById(id);
    expect(row?.lastRunStatus).toBe("running");
    expect(row?.lastConversationId).toBeNull();
  });

  it("does not complete a run whose lease expired before the reaper sees it", async () => {
    const id = await newTask();
    const run = await claim(id);
    await setRow(id, { leaseExpiresAt: new Date(0) });
    expect(await complete(id, "conversation-1", run)).toBeNull();
    expect((await store.getById(id))?.lastRunStatus).toBe("running");
  });

  it("does not complete when the work lease expires or belongs to another run", async () => {
    const id = await newTask();
    const run = await claim(id);
    await queryClient`UPDATE work_leases SET expires_at = now() - interval '1 second' WHERE key = ${"scheduled-task:" + id}`;
    expect(await complete(id, "conversation", run)).toBeNull();
    await queryClient`UPDATE work_leases SET owner = 'another', expires_at = now() + interval '1 minute' WHERE key = ${"scheduled-task:" + id}`;
    expect(await complete(id, "conversation", run)).toBeNull();
  });

  it("does not renew an expired legacy lease even when the work lease is live", async () => {
    const id = await newTask();
    const run = await claim(id);
    await setRow(id, { leaseExpiresAt: new Date(0) });
    expect(await store.renewRunLease(id, run, 60_000)).toBe(false);
    expect((await store.getById(id))?.leaseExpiresAt?.getTime()).toBe(0);
  });

  it("does not complete while an in-flight work lease renewal is blocked after expiry", async () => {
    const id = await newTask();
    const run = await claim(id);
    await queryClient`UPDATE work_leases SET expires_at = now() - interval '1 second' WHERE key = ${"scheduled-task:" + id}`;
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const writer = queryClient.begin(async (tx) => {
      await tx`SELECT key FROM work_leases WHERE key = ${"scheduled-task:" + id} FOR UPDATE`;
      ready();
      await gate;
    });
    await locked;
    const renewal = store.renewRunLease(id, run, 120_000);
    try {
      await vi.waitFor(async () => {
        const row = await store.getById(id);
        expect(row!.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 90_000);
      });
      expect(await complete(id, "conversation", run)).toBeNull();
    } finally {
      release();
      await Promise.allSettled([writer, renewal]);
    }
    expect(await renewal).toBe(false);
  });

  it("preserves a reschedule committed while completion waits on its row", async () => {
    const schedule = { type: "one-shot" as const, runAt: "2020-01-01T00:00:00.000Z" };
    const id = await newTask(schedule);
    const run = await claim(id);
    let release!: () => void;
    let ready!: () => void;
    let writerPid = 0;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const locked = new Promise<void>((resolve) => { ready = resolve; });
    const writer = queryClient.begin(async (tx) => {
      const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      writerPid = row!.pid;
      await tx`UPDATE scheduled_tasks SET schedule = ${JSON.stringify({ type: "one-shot", runAt: "2099-01-01T00:00:00.000Z" })}::jsonb, next_run_at = '2099-01-01T00:00:00Z' WHERE id = ${id}`;
      ready();
      await gate;
    });
    await locked;
    const completion = store.markCompleted(id, "conversation", run, schedule);
    try {
      await vi.waitFor(async () => {
        const rows = await queryClient`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%scheduled_tasks%' AND ${writerPid} = ANY(pg_blocking_pids(pid))`;
        expect(rows.length).toBeGreaterThan(0);
      });
    } finally {
      release();
      await writer;
    }
    expect(await completion).toBeInstanceOf(Date);
    expect((await store.getById(id))?.nextRunAt?.toISOString()).toBe("2099-01-01T00:00:00.000Z");
  });

  it("a late failure of a reaped run leaves the newer claim running", async () => {
    const id = await newTask();
    const runA = await claim(id);
    expect(await store.markFailed(id, "orphaned", await readClaim(id))).toBe(true);
    await tick();
    await claim(id);

    expect(await store.markFailed(id, "boom", runA)).toBe(false);
    expect((await store.getById(id))?.lastRunStatus).toBe("running");
  });

  it("an edit while the run is live does not cost the run its completion", async () => {
    const id = await newTask();
    const run = await claim(id);
    await tick();
    await store.update(id, { description: "edited mid-run" });

    expect(await complete(id, "conversation-1", run)).toBeInstanceOf(Date);
    expect((await store.getById(id))?.lastRunStatus).toBe("success");
  });

  it("enabling the task while a run is live does not cost the run its completion", async () => {
    const id = await newTask();
    const run = await claim(id);
    await tick();
    await store.update(id, { enabled: true });
    expect((await store.getById(id))?.lastRunStatus).toBe("running");

    expect(await complete(id, "conversation-1", run)).toBeInstanceOf(Date);
    expect((await store.getById(id))?.lastRunStatus).toBe("success");
  });

  it("enabling a task that is not running clears its last error status", async () => {
    const id = await newTask();
    await setRow(id, { lastRunStatus: "error", enabled: false, consecutiveErrors: 5 });
    await store.update(id, { enabled: true });
    const row = await store.getById(id);
    expect(row?.lastRunStatus).toBeNull();
    expect(row?.consecutiveErrors).toBe(0);
  });

  it("deletes a one-shot task only after the completion that still holds it", async () => {
    const schedule = { type: "one-shot" as const, runAt: new Date(Date.now() - 1_000).toISOString() };
    const id = await newTask(schedule);
    const completedA = await complete(id, "conversation-a", await claim(id));
    expect(completedA).toBeInstanceOf(Date);
    await tick();
    await claim(id); // claimed again before run A got to delete it

    expect(await store.removeAfterRun(id, completedA!, schedule)).toBe(false);
    expect(await store.getById(id)).toBeDefined();
  });

  it("deletes a one-shot task after its own completion", async () => {
    const schedule = { type: "one-shot" as const, runAt: new Date(Date.now() - 1_000).toISOString() };
    const id = await newTask(schedule);
    const completed = await complete(id, "conversation-1", await claim(id));

    expect(await store.removeAfterRun(id, completed!, schedule)).toBe(true);
    expect(await store.getById(id)).toBeUndefined();
  });

  it.each([
    { deleteAfterRun: false },
    { schedule: { type: "interval" as const, everyMs: 60_000 } },
    { schedule: { type: "one-shot" as const, runAt: "2099-01-01T00:00:00.000Z" } },
  ])("keeps a one-shot task edited during its run: %j", async (edit) => {
    const schedule = { type: "one-shot" as const, runAt: "2020-01-01T00:00:00.000Z" };
    const id = await newTask(schedule);
    const run = await claim(id);
    await store.update(id, edit);
    const completed = await complete(id, "conversation-1", run);

    expect(await store.removeAfterRun(id, completed!, schedule)).toBe(false);
    const saved = await store.getById(id);
    expect(saved).toBeDefined();
    if (edit.schedule?.type === "one-shot") expect(saved?.nextRunAt?.toISOString()).toBe(edit.schedule.runAt);
  });

  it("recovery does not clear a claim made after the one it read", async () => {
    const id = await newTask();
    const runA = await claim(id);
    const seen = await readClaim(id);

    // Meanwhile run A is closed and a new run B claims the task.
    await complete(id, "conversation-1", runA);
    await tick();
    await claim(id);

    expect(await store.clearRunningMarker([{ id, claim: seen }])).toEqual([]);
    expect((await store.getById(id))?.lastRunStatus).toBe("running");
  });

  it("recovery clears the claim it read", async () => {
    const id = await newTask();
    await claim(id);
    const seen = await readClaim(id);

    expect(await store.clearRunningMarker([{ id, claim: seen }])).toEqual([id]);
    expect((await store.getById(id))?.lastRunStatus).toBeNull();
  });

  it("closes only the dangling runs it observed, never a run started afterwards", async () => {
    const id = await newTask();
    const task = await store.getById(id);
    const runA = await runLog.createRun(id, asInstanceSlug(task!.instanceId), "scheduled");
    const observed = await runLog.findDanglingRuns([id]);
    // A new run B is created after the observation.
    const runB = await runLog.createRun(id, asInstanceSlug(task!.instanceId), "scheduled");

    expect(observed).toEqual([{ id: runA, taskId: id }]);
    expect(await runLog.failDanglingRuns(observed.map((r) => r.id), "orphaned")).toBe(1);
    const { runs } = await runLog.listRuns(asInstanceSlug(task!.instanceId), { taskId: id });
    expect(runs.find((r) => r.id === runA)?.status).toBe("error");
    expect(runs.find((r) => r.id === runB)?.status).toBe("running");
  });

  it("a run the reaper closed keeps its error when the run returns late", async () => {
    const id = await newTask();
    const task = await store.getById(id);
    const slug = asInstanceSlug(task!.instanceId);
    const run = await runLog.createRun(id, slug, "scheduled");
    expect(await runLog.failDanglingRuns([run], "orphaned: run exceeded 1000 ms")).toBe(1);

    expect(await runLog.completeRun(run, { output: "late answer" })).toBe(false);
    expect(await runLog.failRun(run, "completed after losing its claim: output not delivered")).toBe(false);
    const row = (await runLog.listRuns(slug, { taskId: id })).runs.find((r) => r.id === run);
    expect(row?.status).toBe("error");
    expect(row?.error).toBe("orphaned: run exceeded 1000 ms");
    expect(row?.output).toBeNull();
  });

  it("creates a task enabled unless the caller asks for a disabled one", async () => {
    const enabled = await store.getById(await newTask());
    const disabled = await store.create({
      instanceId: asInstanceSlug(`itest-claims-${Date.now()}`),
      name: "reviewed first",
      prompt: "noop",
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: false,
    });
    created.push(disabled.id);

    expect(enabled?.enabled).toBe(true);
    expect(disabled.enabled).toBe(false);
  });

  it("the claim of a manual run owns the run lease", async () => {
    const id = await newTask();
    const run = await claim(id);

    expect(await store.renewRunLease(id, run, 60_000)).toBe(true);
    expect(await store.renewRunLease(id, new Date(run.getTime() - 1_000), 60_000)).toBe(false);
  });

  it("a failure counts the error, keeps the message and retries after the first backoff step", async () => {
    const id = await newTask();
    const run = await claim(id);
    const before = Date.now();

    expect(await store.markFailed(id, "boom", run)).toBe(true);

    const row = await store.getById(id);
    expect(row).toMatchObject({ lastRunStatus: "error", lastError: "boom", consecutiveErrors: 1, enabled: true });
    // First retry: 30 s after the failure.
    const delay = row!.nextRunAt!.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(30_000 - 1_000);
    expect(delay).toBeLessThan(30_000 + 5_000);
  });

  it("past its retries a failing task goes back to its normal schedule", async () => {
    const id = await newTask({ type: "interval", everyMs: 3_600_000 });
    await setRow(id, { consecutiveErrors: 3, maxRetries: 2 });
    const before = Date.now();

    expect(await store.markFailed(id, "still failing", await claim(id))).toBe(true);

    const row = await store.getById(id);
    expect(row).toMatchObject({ consecutiveErrors: 4, enabled: true });
    // The hourly interval, not a backoff step (the longest is five minutes).
    expect(row!.nextRunAt!.getTime() - before).toBeGreaterThan(30 * 60_000);
  });

  it("the fifth consecutive failure disables the task", async () => {
    const id = await newTask();
    await setRow(id, { consecutiveErrors: 4 });

    expect(await store.markFailed(id, "give up", await claim(id))).toBe(true);

    expect(await store.getById(id)).toMatchObject({
      consecutiveErrors: 5,
      enabled: false,
      nextRunAt: null,
      lastError: "give up",
    });
  });

  it("a stored schedule with no next run disables the task on its first failure", async () => {
    const id = await newTask();
    await setRow(id, { schedule: { type: "interval", everyMs: 0 } });

    expect(await store.markFailed(id, "invalid everyMs", await claim(id))).toBe(true);

    expect(await store.getById(id)).toMatchObject({ consecutiveErrors: 1, enabled: false, nextRunAt: null });
  });

  it("failing a task that no longer exists writes nothing", async () => {
    expect(await store.markFailed("00000000-0000-0000-0000-000000000000", "ghost", null)).toBe(false);
  });

  it("recovery leaves the retry accounting and the next run untouched", async () => {
    const id = await newTask();
    await setRow(id, { consecutiveErrors: 2 });
    const before = await store.getById(id);
    await claim(id);

    expect(await store.clearRunningMarker([{ id, claim: await readClaim(id) }])).toEqual([id]);

    const row = await store.getById(id);
    expect(row).toMatchObject({ lastRunStatus: null, consecutiveErrors: 2, enabled: true });
    expect(row?.nextRunAt).toEqual(before?.nextRunAt);
  });

  it("recovery of nothing clears nothing", async () => {
    expect(await store.clearRunningMarker([])).toEqual([]);
  });

  it("lists an agent's tasks oldest first, a page at a time, and only the enabled ones when asked", async () => {
    const slug = asInstanceSlug(`itest-list-${Date.now()}`);
    const ids: string[] = [];
    for (const name of ["a", "b", "c"]) {
      const task = await store.create({ instanceId: slug, name, prompt: "noop", schedule: { type: "interval", everyMs: 60_000 } });
      created.push(task.id);
      ids.push(task.id);
      await tick();
    }
    await store.update(ids[1]!, { enabled: false });

    expect((await store.listByInstance(slug)).map((t) => t.name)).toEqual(["a", "b", "c"]);
    expect((await store.listByInstance(slug, { limit: 2 })).map((t) => t.name)).toEqual(["a", "b"]);
    expect((await store.listByInstance(slug, { limit: 2, offset: 2 })).map((t) => t.name)).toEqual(["c"]);
    expect((await store.listByInstance(slug, { offset: 1 })).map((t) => t.name)).toEqual(["b", "c"]);
    expect((await store.listByInstance(slug, { enabledOnly: true })).map((t) => t.name)).toEqual(["a", "c"]);
  });

  it("caps an unbounded listing at the default page size", async () => {
    const slug = asInstanceSlug(`itest-cap-${Date.now()}`);
    const tasks = await Promise.all(
      Array.from({ length: store.LIST_BY_INSTANCE_DEFAULT_LIMIT + 1 }, (_, i) =>
        store.create({ instanceId: slug, name: `t${i}`, prompt: "noop", schedule: { type: "interval", everyMs: 60_000 } }),
      ),
    );
    created.push(...tasks.map((t) => t.id));

    expect(await store.listByInstance(slug)).toHaveLength(100);
  });
});
