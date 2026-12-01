// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The task store and the failure accounting of a run's outcome, against a real
 * Postgres. The claims and their races are in scheduler-replicas.integration.test.ts.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability, waitForTestResource } from "../database/test-db.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import * as store from "./store.js";
import * as claims from "./claims.store.js";
import { scheduledTaskRuns, scheduledTasks } from "./schema.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-task-store";
const SLUG = asInstanceSlug(`${MARKER}-agent`);
const OPTS: claims.ClaimOptions = { leaseTtlMs: 60_000, defaultMaxRunMs: 600_000 };
const created: string[] = [];

async function newTask(schedule: Parameters<typeof store.create>[0]["schedule"] = { type: "interval", everyMs: 60_000 }) {
  const task = await store.create({
    instanceId: SLUG,
    name: "accounting",
    prompt: "noop",
    schedule,
    // Not due: only a manual claim runs it, so no tick of another suite takes it.
  });
  await setRow(task.id, { nextRunAt: new Date(Date.now() + 86_400_000) });
  created.push(task.id);
  return task.id;
}

/** Put a task where a test needs it, bypassing the writers' validation. */
async function setRow(id: string, values: Partial<typeof scheduledTasks.$inferInsert>) {
  await db.update(scheduledTasks).set(values).where(eq(scheduledTasks.id, id));
}

/** Claim the task for a run and fail it with `error`. */
async function failRun(id: string, error: string): Promise<void> {
  const claim = await claims.claimManualRun(id, OPTS);
  if (claim.status !== "claimed") throw new Error(`expected a claim, got ${claim.status}`);
  await claims.settleRun(claim.claimed.runId, { kind: "failed", error, conversationId: "c" });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"} OR instance_id LIKE 'itest-list-%' OR instance_id LIKE 'itest-cap-%'`;
  await queryClient`DELETE FROM scheduled_task_runs WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

/**
 * Runs alongside suites that hold scheduled rows, never alongside one that ticks.
 */
const SCHEDULER_LOCK = "itest:scheduled-tasks";
let release: () => Promise<void> = async () => {};

describe.skipIf(!DB_AVAILABLE)("scheduled task store (integration)", () => {
  beforeAll(async () => {
    release = await waitForTestResource(SCHEDULER_LOCK, "shared");
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 's', false) RETURNING id`;
    const [{ id: wsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 's', false) RETURNING id`;
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${SLUG}, 's', ${wsId})`;
  }, 150_000);

  afterAll(async () => {
    await teardown();
    await release();
  });

  it("creates a task enabled unless the caller asks for a disabled one", async () => {
    const enabled = await store.getById(await newTask());
    const disabled = await store.create({
      instanceId: SLUG,
      name: "reviewed first",
      prompt: "noop",
      schedule: { type: "interval", everyMs: 60_000 },
      enabled: false,
    });
    created.push(disabled.id);

    expect(enabled?.enabled).toBe(true);
    expect(disabled.enabled).toBe(false);
  });

  it("refuses a manual run of a disabled task, which would end without its message, and claims nothing", async () => {
    const id = await newTask();
    await setRow(id, { enabled: false });

    expect((await claims.claimManualRun(id, OPTS)).status).toBe("disabled");
    expect(await store.getById(id)).toMatchObject({ lastRunStatus: null });
  });

  it("refuses a manual run while another run holds the task", async () => {
    const id = await newTask();
    expect((await claims.claimManualRun(id, OPTS)).status).toBe("claimed");
    expect((await claims.claimManualRun(id, OPTS)).status).toBe("running");
    expect((await claims.claimManualRun("00000000-0000-0000-0000-000000000000", OPTS)).status).toBe("not_found");
  });

  it("a failure counts the error, keeps the message and retries after the first backoff step", async () => {
    const id = await newTask();
    const before = Date.now();

    await failRun(id, "boom");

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

    await failRun(id, "still failing");

    const row = await store.getById(id);
    expect(row).toMatchObject({ consecutiveErrors: 4, enabled: true });
    // The hourly interval, not a backoff step (the longest is five minutes).
    expect(row!.nextRunAt!.getTime() - before).toBeGreaterThan(30 * 60_000);
  });

  it("the fifth consecutive failure disables the task", async () => {
    const id = await newTask();
    await setRow(id, { consecutiveErrors: 4 });

    await failRun(id, "give up");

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

    await failRun(id, "invalid everyMs");

    expect(await store.getById(id)).toMatchObject({ consecutiveErrors: 1, enabled: false, nextRunAt: null });
  });

  it("deleting a task deletes its runs with it, as the previous release does", async () => {
    const id = await newTask();
    await setRow(id, { outboundChannel: "telegram", outboundTarget: "1" });
    const claim = await claims.claimManualRun(id, OPTS);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    await claims.settleRun(claim.claimed.runId, { kind: "completed", result: { text: "hi", conversationId: "c" } });

    await store.remove(id);

    expect(await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, claim.claimed.runId))).toHaveLength(0);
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
    await store.disableTask(ids[1]!);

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
