// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The scheduler's claims, against a real Postgres. The `SchedulerService`s here share
 * nothing but the database, as the old and the new engine do while a deploy overlaps them.
 * The pipeline a task runs is replaced by a stub that records which task it ran.
 *
 * The suite's tasks are due since the year 2000, so the oldest-first claim reaches them
 * before any due task another suite may have left on the shared database.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { scheduledTasks, scheduledTaskRuns } from "./schema.js";
import * as store from "./store.js";
import * as runLog from "./run-log.store.js";
import { schedulerService } from "./scheduler.service.js";
import { channelManager } from "../channels/channel-manager.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-sched-claims";
const SLUG = `${MARKER}-agent`;

type Scheduler = typeof schedulerService;
/** A second scheduler, sharing only the database. */
const newScheduler = () => new (schedulerService.constructor as new () => Scheduler)();

/** The task ids the stub pipeline ran, in order. */
const ran: string[] = [];
const handler: Parameters<Scheduler["initialize"]>[0] = async (msg) => {
  ran.push(String(msg.metadata?.scheduledTaskId));
  return { outcome: { kind: "answered" }, text: "" };
};

const created: string[] = [];

/** Tasks due since minute `i` of the year 2000, created in reverse order of due time. */
async function overdueTasks(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const task = await store.create({
      instanceId: asInstanceSlug(SLUG),
      name: `${MARKER}-${i}`,
      prompt: "noop",
      schedule: { type: "interval", everyMs: 3_600_000 },
    });
    await db
      .update(scheduledTasks)
      .set({ nextRunAt: new Date(Date.UTC(2000, 0, 1, 0, i)) })
      .where(eq(scheduledTasks.id, task.id));
    ids[i] = task.id;
    created.push(task.id);
  }
  return ids;
}

async function rows(ids: string[]) {
  const found = await db.select().from(scheduledTasks).where(inArray(scheduledTasks.id, ids));
  return ids.map((id) => found.find((r) => r.id === id)!);
}

/** The suite's tasks and their run leases. */
async function removeTasks(): Promise<void> {
  await queryClient`DELETE FROM work_leases WHERE key IN (
    SELECT 'scheduled-task:' || id::text FROM scheduled_tasks WHERE instance_id = ${SLUG})`;
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id = ${SLUG}`;
}

/** The run lease of task `id`, or undefined when it has none. */
async function runLease(id: string) {
  const [lease] = await queryClient<{ owner: string | null; live: boolean }[]>`
    SELECT owner, expires_at > now() AS live FROM work_leases WHERE key = ${"scheduled-task:" + id}`;
  return lease;
}

async function teardown(): Promise<void> {
  await removeTasks();
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("scheduled tasks across schedulers (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 's', false) RETURNING id`;
    const [{ id: wsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 's', false) RETURNING id`;
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${SLUG}, 's', ${wsId})`;
  });

  afterAll(teardown);

  beforeEach(async () => {
    await removeTasks();
    created.length = 0;
    ran.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("two schedulers claiming together share the due tasks and never take the same one", async () => {
    const ids = await overdueTasks(6);
    const now = new Date();

    const [a, b] = await Promise.all([
      store.claimDueTasks(now, 3, { leaseTtlMs: 60_000, skip: [] }),
      store.claimDueTasks(now, 3, { leaseTtlMs: 60_000, skip: [] }),
    ]);

    const claimed = [...a, ...b].map((t) => t.id);
    expect(new Set(claimed).size).toBe(6);
    expect(claimed.sort()).toEqual([...ids].sort());
  });

  it("claims the longest overdue tasks first", async () => {
    const ids = await overdueTasks(4);

    const claimed = await store.claimDueTasks(new Date(), 2, { leaseTtlMs: 60_000, skip: [] });

    expect(claimed.map((t) => t.id).sort()).toEqual([ids[0], ids[1]].sort());
  });

  it("claims no more than the limit when the planner rescans the due set", async () => {
    // Due in the order of their ids, so a scan of the table by primary key meets the
    // longest overdue first.
    const ids = (await overdueTasks(4)).sort();
    for (const [i, id] of ids.entries()) {
      await db.update(scheduledTasks).set({ nextRunAt: new Date(Date.UTC(2000, 0, 1, 0, i)) }).where(eq(scheduledTasks.id, id));
    }
    // These settings make Postgres run the selection of the due tasks as the inner
    // side of a nested loop over the table, scanned by primary key, and rerun it for
    // each row: the plan it picks on its own once the statistics say the table is
    // small. A claim whose due set can be rerun that way loses its limit: each rerun
    // skips the rows the update already took and returns the next ones, and this
    // claim took all four tasks.
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation((run, config) =>
      transaction(async (tx) => {
        for (const setting of [
          "enable_hashjoin", "enable_mergejoin", "enable_material", "enable_hashagg", "enable_sort",
          "enable_seqscan", "enable_bitmapscan",
        ]) {
          await tx.execute(sql.raw(`SET LOCAL ${setting} = off`));
        }
        return run(tx);
      }, config),
    );

    const claimed = await store.claimDueTasks(new Date(), 2, { leaseTtlMs: 60_000, skip: [] });

    expect(claimed.map((t) => t.id).sort()).toEqual([ids[0], ids[1]]);
    expect((await rows(ids)).map((r) => r.lastRunStatus)).toEqual(["running", "running", null, null]);
  });

  it("does not claim a task another scheduler has run since the tick read the clock", async () => {
    const [id] = await overdueTasks(1);
    const tickTime = new Date();
    const [first] = await store.claimDueTasks(tickTime, 1, { leaseTtlMs: 60_000, skip: [] });
    expect(first.id).toBe(id);
    await store.markCompleted(id, "conversation-1", tickTime, first.schedule as Parameters<typeof store.markCompleted>[3]);

    expect((await store.claimDueTasks(tickTime, 1, { leaseTtlMs: 60_000, skip: [] })).map((t) => t.id)).not.toContain(id);
  });

  it("a booting scheduler runs nothing and pushes no task forward", async () => {
    const ids = await overdueTasks(7);
    const before = (await rows(ids)).map((r) => r.nextRunAt?.getTime());
    const booted = newScheduler();
    booted.initialize(handler);

    await booted.start();
    // Anything the boot started in the background has had time to act.
    await new Promise((resolve) => setTimeout(resolve, 300));
    booted.shutdown();

    expect(ran).toEqual([]);
    expect((await rows(ids)).map((r) => r.nextRunAt?.getTime())).toEqual(before);
  });

  it.each([
    { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
    { type: "interval", everyMs: 3_600_000 },
  ] as const)("keeps a refused $type task and records the failed run without delivery", async (schedule) => {
    const [id] = await overdueTasks(1);
    await db.update(scheduledTasks).set({
      schedule, deleteAfterRun: true, maxRetries: 0, outboundChannel: "slack", outboundTarget: "C1",
    }).where(eq(scheduledTasks.id, id));
    const send = vi.spyOn(channelManager, "sendOutbound").mockResolvedValue(undefined);
    const scheduler = newScheduler();
    scheduler.initialize(async () => ({ text: "warning", outcome: { kind: "refused", reason: "content_filter" } }));

    await scheduler.tick();

    const [task] = await rows([id]);
    expect(task).toMatchObject({ schedule, lastRunStatus: "error", lastError: "content_filter", consecutiveErrors: 1 });
    if (schedule.type === "interval") {
      expect(task.enabled).toBe(true);
      expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    }
    expect(send).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      const runs = await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.taskId, id));
      expect(runs).toMatchObject([{ status: "error", error: "content_filter", output: null }]);
    });
  });

  it("the tick serves the overdue tasks oldest first, as many as it has slots", async () => {
    const ids = await overdueTasks(5);
    const later = newScheduler();
    later.initialize(handler);

    await later.tick();

    expect([...ran].sort()).toEqual([ids[0], ids[1], ids[2]].sort());
  });

  it("two started schedulers work through a backlog larger than their slots in one tick, each task once", async () => {
    const ids = await overdueTasks(10);
    const schedulers = [newScheduler(), newScheduler()];
    for (const scheduler of schedulers) {
      scheduler.initialize(handler);
      await scheduler.start();
    }

    try {
      await Promise.all(schedulers.map((scheduler) => scheduler.tick()));
      await vi.waitFor(async () => {
        expect((await rows(ids)).map((r) => r.lastRunStatus)).toEqual(ids.map(() => "success"));
      }, { timeout: 10_000 });
    } finally {
      for (const scheduler of schedulers) scheduler.shutdown();
    }

    expect([...ran].sort()).toEqual([...ids].sort());
  });

  it("a run whose engine stopped is recovered by another scheduler's tick without counting a failure", async () => {
    const [id] = await overdueTasks(1);
    // The scheduler that claimed it started the run, then stopped: its lease is past expiry.
    const claim = new Date();
    await store.claimDueTasks(claim, 1, { leaseTtlMs: 60_000, skip: [] });
    const deadRun = await runLog.createRun(id, asInstanceSlug(SLUG), "scheduled");
    await db.update(scheduledTasks).set({ leaseExpiresAt: sql`now() - interval '1 second'` }).where(eq(scheduledTasks.id, id));
    await queryClient`UPDATE work_leases SET expires_at = now() - interval '1 second' WHERE key = ${"scheduled-task:" + id}`;

    const survivor = newScheduler();
    survivor.initialize(handler);
    await survivor.tick();

    expect(ran).toEqual([id]);
    const [row] = await rows([id]);
    expect(row.lastRunStatus).toBe("success");
    expect(row.consecutiveErrors).toBe(0);
    const [dead] = await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, deadRun!));
    expect(dead.status).toBe("error");
    expect(dead.error).toContain("interrupted");
    // The survivor's own run ended and gave its lease back.
    expect(await runLease(id)).toBeUndefined();
  });

  it("a claim takes the task's run lease, owned by the claim, in the work leases", async () => {
    const [id] = await overdueTasks(1);
    const claim = new Date();

    await store.claimDueTasks(claim, 1, { leaseTtlMs: 60_000, skip: [] });

    expect(await runLease(id)).toEqual({ owner: claim.toISOString(), live: true });
  });

  it("a run of the previous release, renewing only its column lease, is left to its scheduler", async () => {
    const [id] = await overdueTasks(1);
    const claim = new Date();
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: claim, leaseExpiresAt: sql`now() + interval '1 minute'`, updatedAt: claim })
      .where(eq(scheduledTasks.id, id));

    const other = newScheduler();
    other.initialize(handler);
    await other.tick();

    expect(ran).not.toContain(id);
    expect((await rows([id]))[0].lastRunStatus).toBe("running");
  });

  it("a run renewing only its work lease, as the next release will, is left to its scheduler", async () => {
    const [id] = await overdueTasks(1);
    const claim = new Date();
    await store.claimDueTasks(claim, 1, { leaseTtlMs: 60_000, skip: [] });
    // No column lease and a start past the orphan grace (within its deadline, so the
    // reaper leaves it): without the work lease this is an orphan.
    await db.update(scheduledTasks)
      .set({ leaseExpiresAt: null, updatedAt: sql`now() - interval '20 minutes'`, maxRunMs: 3_600_000 })
      .where(eq(scheduledTasks.id, id));

    const other = newScheduler();
    other.initialize(handler);
    await other.tick();

    expect(ran).not.toContain(id);
    expect((await rows([id]))[0].lastRunStatus).toBe("running");
  });

  it("a run a release without leases left running is recovered after the orphan grace without counting a failure", async () => {
    const [id, young] = await overdueTasks(2);
    // The previous release claimed both and was stopped by the deploy: no
    // lease, started long ago for one, a moment ago for the other. Its deadline has
    // passed, so only the recovery stands between the stale run and a counted failure.
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: null, leaseExpiresAt: null, maxRunMs: 1_000, updatedAt: sql`now() - interval '1 day'` })
      .where(eq(scheduledTasks.id, id));
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: null, leaseExpiresAt: null, updatedAt: sql`now()` })
      .where(eq(scheduledTasks.id, young));

    const survivor = newScheduler();
    survivor.initialize(handler);
    await survivor.tick();

    expect(ran).toEqual([id]);
    const [row, youngRow] = await rows([id, young]);
    expect(row.lastRunStatus).toBe("success");
    expect(row.consecutiveErrors).toBe(0);
    expect(youngRow.lastRunStatus).toBe("running");
  });

  it("a run whose lease is live is left to its scheduler", async () => {
    const [id] = await overdueTasks(1);
    const claim = new Date();
    await store.claimDueTasks(claim, 1, { leaseTtlMs: 60_000, skip: [] });

    const other = newScheduler();
    other.initialize(handler);
    await other.tick();

    expect(ran).not.toContain(id);
    const [row] = await rows([id]);
    expect(row.lastRunStatus).toBe("running");
    expect(row.lastRunAt?.getTime()).toBe(claim.getTime());
  });

  it("a run whose claim is taken before it completes delivers nothing (#822)", async () => {
    const [id] = await overdueTasks(1);
    await db.update(scheduledTasks)
      .set({ outboundChannel: "whatsapp", outboundTarget: "+393331234567" })
      .where(eq(scheduledTasks.id, id));
    const send = vi.spyOn(channelManager, "sendOutbound").mockResolvedValue(undefined);

    const slow = newScheduler();
    slow.initialize(async () => {
      // While this run's turn is still going, the reaper fails it past its deadline
      // and another run claims the task: that run owns the delivery now.
      const [row] = await rows([id]);
      expect(await store.markFailed(id, "orphaned", row.lastRunAt)).toBe(true);
      expect(await store.markRunning(id, { leaseTtlMs: 60_000 })).not.toBeNull();
      return { outcome: { kind: "answered" }, text: "your appointment is tomorrow" };
    });
    await slow.tick();

    expect(send).not.toHaveBeenCalled();
    // The outcome is the new run's to record: the late run left its claim alone.
    expect((await rows([id]))[0].lastRunStatus).toBe("running");
    // Its run-log row says it delivered nothing, never success.
    await vi.waitFor(async () => {
      const [run] = await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.taskId, id));
      expect(run.status).toBe("error");
      expect(run.error).toContain("not delivered");
    });
  });
});
