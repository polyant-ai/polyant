// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Scheduled runs across replicas, against a real Postgres. Each
 * `SchedulerService` here stands for one engine process: they share nothing but
 * the database, which is the situation of two replicas, or of the old and the new
 * process during a rolling deploy. The pipeline a task runs is a stub that saves
 * its turn the way the pipeline does (`appendMessages` fenced by the run's
 * authority) and admits effects through it.
 *
 * A comment names, where it is not obvious, the mechanism whose removal makes a
 * test fail.
 *
 * The suite's due tasks are due since the year 2000, so the oldest-first claim
 * reaches them before any due task another suite may have left on the database.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { resolveDatabaseAvailability, waitForTestResource } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { asInstanceSlug, type InstanceSlug } from "../instances/identifiers.js";
import { conversationStore } from "../conversations/index.js";
import { conversationMessages } from "../conversations/schema.js";
import { allTenantsScope } from "../authz/scope-filter.js";
import { deleteInstance } from "../instances/store.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";
import { AuthorityLostError, type TurnAuthority } from "../channels/turn-authority.js";
import type { IncomingMessage, OutgoingMessage } from "../channels/types.js";
import { deleteOldScheduledTaskRuns } from "../analytics/cleanup.js";
import { scheduledDeliveries, scheduledTaskRuns, scheduledTasks, type NewScheduledTask } from "./schema.js";
import * as store from "./store.js";
import * as claims from "./claims.store.js";
import { ScheduledRunAuthority } from "./run-authority.js";
import { schedulerService } from "./scheduler.service.js";
import { onRacePoint } from "./race-points.js";
import { OperatorSafeError } from "../utils/operator-safe-error.js";
import * as runLog from "./run-log.store.js";
import { scheduledRunSource } from "../monitor/sources/scheduled-run.source.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-sched-replicas";
const SLUG = asInstanceSlug(`${MARKER}-agent`);
const OPTS: claims.ClaimOptions = { leaseTtlMs: 60_000, defaultMaxRunMs: 600_000 };

type Handler = (msg: IncomingMessage, signal?: AbortSignal) => Promise<OutgoingMessage>;
type Scheduler = typeof schedulerService;

/** The task ids the stub pipelines ran, in order. */
const ran: string[] = [];
const stub: Handler = async (msg) => {
  ran.push(String(msg.metadata?.scheduledTaskId));
  return { text: "" };
};

/** One engine process: a scheduler of its own, sharing only the database. */
const newReplica = (handler: Handler = stub) => {
  const replica = new (schedulerService.constructor as new () => Scheduler)();
  replica.initialize(handler);
  return replica;
};

/** Save a turn the way the pipeline does: the run's authority fences the save and records its checkpoint. */
async function saveTurn(authority: TurnAuthority, conversationId: string, reply: string, slug: InstanceSlug = SLUG) {
  await conversationStore.ensureConversation(conversationId, slug, { channel: "scheduled", source: "scheduled_task" });
  await conversationStore.appendMessages(
    conversationId,
    [{ role: "user", content: "go" }, { role: "assistant", content: reply }],
    { authority, reply },
  );
}

/** A pipeline stub that saves its turn under the run's authority and answers `reply`. */
const saving = (reply: string, extra?: (msg: IncomingMessage) => Promise<Partial<OutgoingMessage>>): Handler =>
  async (msg) => {
    ran.push(String(msg.metadata?.scheduledTaskId));
    const conversationId = `${msg.instanceId}:scheduled:${msg.channelId}`;
    await saveTurn(msg.authority!, conversationId, reply, msg.instanceId);
    return { text: reply, outcome: "saved", ...(extra ? await extra(msg) : {}) };
  };

async function setupAgent(slug: string): Promise<void> {
  const [{ id: orgId }] = await queryClient<{ id: string }[]>`
    INSERT INTO organizations (slug, name, is_default) VALUES (${slug}, 's', false)
    ON CONFLICT (slug) DO UPDATE SET name = 's' RETURNING id`;
  let [ws] = await queryClient<{ id: string }[]>`SELECT id FROM workspaces WHERE organization_id = ${orgId} AND slug = ${slug}`;
  ws ??= (await queryClient<{ id: string }[]>`
    INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${slug}, 's', false) RETURNING id`)[0];
  await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, 's', ${ws.id}) ON CONFLICT DO NOTHING`;
}

async function removeRows(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM scheduled_task_runs WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
}

async function teardown(): Promise<void> {
  await removeRows();
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

/** A task due since minute `i` of the year 2000. */
async function overdueTask(values: Partial<NewScheduledTask> = {}, i = 0, slug: InstanceSlug = SLUG): Promise<string> {
  const task = await store.create({
    instanceId: slug,
    name: `${MARKER}-${i}`,
    prompt: "noop",
    schedule: { type: "interval", everyMs: 3_600_000 },
  });
  await db
    .update(scheduledTasks)
    .set({ nextRunAt: new Date(Date.UTC(2000, 0, 1, 0, i)), ...values })
    .where(eq(scheduledTasks.id, task.id));
  return task.id;
}

const taskRow = async (id: string) => (await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)))[0];
const runRow = async (id: string) => (await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, id)))[0];
const deliveriesOf = (taskId: string) => db.select().from(scheduledDeliveries).where(eq(scheduledDeliveries.taskId, taskId));
const deliveryOfRun = async (runId: string) =>
  (await db.select().from(scheduledDeliveries).where(eq(scheduledDeliveries.runId, runId)))[0];
const messagesOf = (conversationId: string) =>
  db.select().from(conversationMessages).where(eq(conversationMessages.conversationId, conversationId));

/** The run's process died: its lease is past expiry. */
const expireLease = (taskId: string) =>
  db.update(scheduledTasks).set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` }).where(eq(scheduledTasks.id, taskId));

/** Claim the oldest due task (one of this suite's) as a scheduled run, as a replica's tick would. */
async function claimScheduled(): Promise<claims.ClaimedRun> {
  const [claimed] = await claims.claimDueTasks(new Date(), 1, { ...OPTS, skip: [] });
  if (!claimed) throw new Error("expected a claim");
  return claimed;
}

/** The authority a replica gives the run it claimed, without its renewal loop. */
const authorityOf = (claimed: claims.ClaimedRun, conversationId = `${SLUG}:scheduled:${claimed.runId}`) =>
  new ScheduledRunAuthority(claimed.runId, conversationId, OPTS.leaseTtlMs, Date.now(), Date.now() + claimed.maxRunMs);

const settle = () => drainBackgroundTurns(10_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Another session holds the task's row lock for `ms`. Resolves once the lock is taken. */
async function holdTaskLock(id: string, ms: number): Promise<{ released: Promise<unknown> }> {
  const taken = gate();
  const released = queryClient.begin(async (tx) => {
    await tx`SELECT id FROM scheduled_tasks WHERE id = ${id} FOR UPDATE`;
    taken.open();
    await sleep(ms);
  });
  await taken.wait;
  return { released };
}

/** Another session holds the conversation's row lock for `ms`. Resolves once the lock is taken. */
async function holdConversationLock(conversationId: string, ms: number): Promise<{ released: Promise<unknown> }> {
  const taken = gate();
  const released = queryClient.begin(async (tx) => {
    await tx`SELECT id FROM conversations WHERE conversation_id = ${conversationId} FOR UPDATE`;
    taken.open();
    await sleep(ms);
  });
  await taken.wait;
  return { released };
}

/** Whether `promise` is still pending after `ms`. */
async function stillPending(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true), () => (done = true));
  await sleep(ms);
  return !done;
}

/** Admit a tool for the claimed run, as its authority does. */
const admitRunEffectOf = (claimed: claims.ClaimedRun) => claims.admitRunEffect(claimed.runId, true);

/** A promise and the function that resolves it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/**
 * A tick acts on every due task and every pending delivery of the database: no other
 * suite that holds scheduled rows runs meanwhile.
 */
const SCHEDULER_LOCK = "itest:scheduled-tasks";
let release: () => Promise<void> = async () => {};

describe.skipIf(!DB_AVAILABLE)("scheduled runs across replicas: one claim per run (integration)", () => {
  beforeAll(async () => {
    release = await waitForTestResource(SCHEDULER_LOCK, "exclusive");
    await teardown();
    await setupAgent(SLUG);
  }, 150_000);

  afterAll(async () => {
    await settle();
    await teardown();
    await release();
  });

  beforeEach(async () => {
    await settle();
    await removeRows();
    ran.length = 0;
  });

  // Mechanism: the claim's row lock with SKIP LOCKED and the `running` re-check.
  it("two replicas ticking together run each due occurrence once", async () => {
    const ids = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => overdueTask({}, i)));
    const [a, b] = [newReplica(), newReplica()];

    await Promise.all([a.tick(), b.tick()]);
    await Promise.all([a.tick(), b.tick()]);

    const mine = ran.filter((id) => ids.includes(id));
    expect(mine.sort()).toEqual([...ids].sort());
    const runs = await db.select().from(scheduledTaskRuns).where(inArray(scheduledTaskRuns.taskId, ids));
    expect(runs).toHaveLength(6);
    expect(runs.every((r) => r.status === "success")).toBe(true);
  });

  // Mechanism: the save's fence (`taskFence` in `appendMessages`' transaction).
  it("a reaped run's late save rolls back, and only the recovering replica's run counts", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    const conversationId = `${SLUG}:scheduled:late-save`;
    await expireLease(id);

    await newReplica().tick();
    expect(ran).toEqual([id]);

    await expect(saveTurn(authorityOf(a, conversationId), conversationId, "late")).rejects.toBeInstanceOf(AuthorityLostError);
    expect(await messagesOf(conversationId)).toHaveLength(0);
    const runA = await runRow(a.runId);
    expect(runA.status).toBe("interrupted");
    expect(runA.savedAt).toBeNull();
    expect(await deliveryOfRun(a.runId)).toBeUndefined();
  });

  // Mechanism: the recovery reading `saved_at` (the checkpoint) before running again.
  it("a run that crashed after its save is finalized from it, never run again", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "123" });
    const a = await claimScheduled();
    const conversationId = `${SLUG}:scheduled:saved-then-crash`;
    await saveTurn(authorityOf(a, conversationId), conversationId, "the report");
    await expireLease(id);

    await newReplica().tick();
    await settle();

    expect(ran).not.toContain(id);
    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("success");
    expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    const run = await runRow(a.runId);
    expect(run.status).toBe("success");
    expect(run.error).toBeNull();
    expect(run.outcomeNote).toContain("finalized from its saved turn");
    expect((await deliveryOfRun(a.runId))?.text).toBe("the report");
    expect(await messagesOf(conversationId)).toHaveLength(2);
    // The note reaches the run log and the Monitor's detail.
    const { runs } = await runLog.listRuns(SLUG, { taskId: id });
    expect(runs.find((r) => r.id === a.runId)?.outcomeNote).toContain("finalized from its saved turn");
    const detail = await scheduledRunSource.detail(a.runId, allTenantsScope("test"), "workspace");
    expect(detail?.sections.find((s) => s.key === "note")?.value).toContain("finalized from its saved turn");
  });

  // Mechanism: `point_of_no_return`, written and read under the task's lock.
  it("a run that admitted a tool and then crashed is consumed, not run again", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    expect(await authorityOf(a).admit("tool")).toBe(true);
    await expireLease(id);

    await newReplica().tick();

    expect(ran).not.toContain(id);
    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("interrupted");
    expect(task.consecutiveErrors).toBe(0);
    expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await runRow(a.runId)).error).toContain("not run again");
    const { runs } = await runLog.listRuns(SLUG, { status: "interrupted" });
    expect(runs.map((r) => r.id)).toContain(a.runId);
  });

  it("a run interrupted before any effect is run again, once", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    expect(await authorityOf(a).admit("open")).toBe(true);
    await expireLease(id);

    const b = newReplica();
    await b.tick();
    await b.tick();

    expect(ran).toEqual([id]);
    expect((await runRow(a.runId)).status).toBe("interrupted");
    expect((await taskRow(id)).lastRunStatus).toBe("success");
  });

  it("a throw after a tool is an error that is not retried; before any, today's backoff", async () => {
    const consumed = await overdueTask({}, 0);
    const retried = await overdueTask({}, 1);
    const handler: Handler = async (msg) => {
      if (msg.metadata?.scheduledTaskId === consumed) await msg.authority!.admit("tool");
      throw new Error("boom");
    };
    await newReplica(handler).tick();

    const [c, r] = [await taskRow(consumed), await taskRow(retried)];
    expect(c.lastRunStatus).toBe("error");
    expect(c.lastError).toContain("not retried");
    expect(c.nextRunAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect(r.lastRunStatus).toBe("error");
    expect(r.nextRunAt!.getTime()).toBeLessThan(Date.now() + 5 * 60_000);
    expect(c.consecutiveErrors).toBe(1);
    expect(r.consecutiveErrors).toBe(1);
  });

  // Mechanism: the lease check in the completion's fence.
  it("a completion after the lease expired, before any recovery, owes no message and runs again", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "123" });
    const a = await claimScheduled();
    await expireLease(id);

    const outcome = await claims.settleRun(a.runId, {
      kind: "completed",
      result: { text: "unsaved", conversationId: "c" },
    });

    expect(outcome).toEqual({ status: "settled", runStatus: "interrupted" });
    expect(await deliveriesOf(id)).toHaveLength(0);
    expect((await taskRow(id)).nextRunAt!.getTime()).toBeLessThan(Date.now());
  });

  // Mechanism: the renewal's fence read after the lock, on the database clock.
  it("a renewal after expiry does not bring the claim back", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    await expireLease(id);

    expect(await claims.renewRunLease(a.runId, 60_000)).toBe(false);
    const [{ live }] = await queryClient<{ live: boolean }[]>`
      SELECT lease_expires_at > clock_timestamp() AS live FROM scheduled_tasks WHERE id = ${id}`;
    expect(live).toBe(false);
  });

  it("the deadline is fixed at the claim: a shorter max_run_ms set during the run does not end it", async () => {
    const id = await overdueTask({ maxRunMs: 600_000 });
    const a = await claimScheduled();
    await db.update(scheduledTasks).set({ maxRunMs: 1_000, updatedAt: sql`now() - interval '1 hour'` }).where(eq(scheduledTasks.id, id));
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    expect(await authorityOf(a).admit("tool")).toBe(true);
    await newReplica(async () => ({ text: "" })).tick();
    expect((await runRow(a.runId)).status).toBe("running");
  });

  // Mechanism: a local abort taken as an interruption; only the checkpoint is delivered.
  it("a run whose authority ended locally is an interruption: its returned text is never delivered", async () => {
    const unsaved = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" }, 0);
    const a = await claimScheduled();
    expect(await claims.settleRun(a.runId, { kind: "interrupted", cause: "aborted", conversationId: "c" }))
      .toEqual({ status: "settled", runStatus: "interrupted" });
    expect(await deliveriesOf(unsaved)).toHaveLength(0);

    const saved = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" }, 1);
    await db.update(scheduledTasks).set({ nextRunAt: new Date(Date.now() + 3_600_000) }).where(eq(scheduledTasks.id, unsaved));
    const b = await claimScheduled();
    expect(b.task.id).toBe(saved);
    await saveTurn(authorityOf(b, `${SLUG}:scheduled:abort-saved`), `${SLUG}:scheduled:abort-saved`, "governed reply");
    await claims.settleRun(b.runId, { kind: "interrupted", cause: "aborted", conversationId: "c" });
    expect((await deliveryOfRun(b.runId))?.text).toBe("governed reply");
  });

  it("the message goes to the target the task had at the claim, and a task disabled meanwhile owes none", async () => {
    const edited = await overdueTask({ outboundChannel: "telegram", outboundTarget: "alice" }, 0);
    const a = await claimScheduled();
    await store.update(edited, { outboundTarget: "bob" });
    await claims.settleRun(a.runId, { kind: "completed", result: { text: "hi", conversationId: "c" } });
    expect((await deliveryOfRun(a.runId))?.target).toBe("alice");

    const disabled = await overdueTask({ outboundChannel: "telegram", outboundTarget: "alice" }, 1);
    const b = await claimScheduled();
    await store.update(disabled, { enabled: false });
    await claims.settleRun(b.runId, { kind: "completed", result: { text: "hi", conversationId: "c" } });
    expect(await deliveryOfRun(b.runId)).toBeUndefined();
    expect((await runRow(b.runId)).deliveryNote).toBe("skipped: task disabled");
  });

  it("a task re-enabled while it runs keeps its claim, and no second run starts", async () => {
    const id = await overdueTask();
    await claimScheduled();
    await store.update(id, { enabled: true });

    expect((await taskRow(id)).lastRunStatus).toBe("running");
    const again = await claims.claimDueTasks(new Date(), 5, { ...OPTS, skip: [] });
    expect(again.map((r) => r.task.id)).not.toContain(id);
  });

  it("a one-shot that owes no message is deleted by its completion, its runs with it", async () => {
    const id = await overdueTask({ schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" }, deleteAfterRun: true });
    const a = await claimScheduled();
    expect(await claims.settleRun(a.runId, { kind: "completed", result: { text: "done", conversationId: "c" } }))
      .toEqual({ status: "settled", runStatus: "success" });

    expect(await taskRow(id)).toBeUndefined();
    expect(await runRow(a.runId)).toBeUndefined();
  });

  // Mechanism: the recovery checks the pointer is the effective claim (`last_run_at` = the run's start).
  it("a claim of the previous release over a stale pointer is closed as interrupted, never run again", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    // An old reaper freed A and an old claimer took the task for B: `last_run_at`
    // moved, `current_run_id` still names A. B's process died.
    await db.update(scheduledTasks)
      .set({ lastRunAt: new Date(Date.now() - 1_000), leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(scheduledTasks.id, id));

    await newReplica().tick();

    expect(ran).not.toContain(id);
    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("interrupted");
    expect(task.lastError).toContain("interrupted (unknown)");
    expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await runRow(a.runId)).status).toBe("interrupted");
  });

  it("a claim of a release without leases is closed after the grace, a young one left to its process", async () => {
    const old = await overdueTask({}, 0);
    const young = await overdueTask({}, 1);
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: null, leaseExpiresAt: null, updatedAt: sql`now() - interval '1 day'` })
      .where(eq(scheduledTasks.id, old));
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: null, leaseExpiresAt: null, updatedAt: sql`now()` })
      .where(eq(scheduledTasks.id, young));

    await newReplica().tick();

    expect(ran).not.toContain(old);
    expect(ran).not.toContain(young);
    const [o, y] = [await taskRow(old), await taskRow(young)];
    expect(o.lastRunStatus).toBe("interrupted");
    expect(o.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(y.lastRunStatus).toBe("running");
  });

  it("a claim of the previous release with a live lease is left to its process", async () => {
    const id = await overdueTask();
    const claim = new Date();
    await db.update(scheduledTasks)
      .set({ lastRunStatus: "running", lastRunAt: claim, leaseExpiresAt: sql`now() + interval '1 minute'`, updatedAt: claim })
      .where(eq(scheduledTasks.id, id));

    await newReplica().tick();

    expect(ran).not.toContain(id);
    expect((await taskRow(id)).lastRunStatus).toBe("running");
  });

  it("a manual run interrupted before any effect is closed, not run again", async () => {
    const id = await overdueTask({ nextRunAt: new Date(Date.now() + 3_600_000) });
    const claim = await claims.claimManualRun(id, OPTS);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    await expireLease(id);

    await newReplica().tick();

    expect(ran).not.toContain(id);
    const run = await runRow(claim.claimed.runId);
    expect(run.status).toBe("interrupted");
    expect(run.error).toContain("manual run is not run again");
    expect((await taskRow(id)).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("Run Now answers once its claim is committed, and is refused while the task runs", async () => {
    const id = await overdueTask({ nextRunAt: new Date(Date.now() + 3_600_000) });
    const held = gate();
    const replica = newReplica(async () => {
      await held.wait;
      return { text: "" };
    });
    const task = await taskRow(id);

    expect(await replica.runNow(task)).toBe("started");
    expect((await taskRow(id)).lastRunStatus).toBe("running");
    expect(await newReplica().runNow(task)).toBe("running");
    held.open();
    await settle();
    expect((await taskRow(id)).lastRunStatus).toBe("success");
  });

  // Mechanism: the claim phase tracked from Run Now's first instant.
  it("shutdown during Run Now's claim phase: the drain waits for the claim and the run it starts", async () => {
    const id = await overdueTask({ nextRunAt: new Date(Date.now() + 3_600_000) });
    const replica = newReplica();
    const task = await taskRow(id);

    let answer: string | undefined;
    const asked = replica.runNow(task).then((status) => (answer = status));
    replica.shutdown();
    const { pending } = await drainBackgroundTurns(10_000);

    // The drain ended with Run Now answered, and the answer is what the database says:
    // refused before its claim (nothing claimed), or claimed and its run finished.
    expect(pending).toBe(0);
    expect(answer).toBeDefined();
    const status = (await taskRow(id)).lastRunStatus;
    if (answer === "started") expect(status).toBe("success");
    else expect([answer, status]).toEqual(["stopping", null]);
    expect(await claims.openRuns([id])).toHaveLength(0);
    await asked;
    expect(await replica.runNow(task)).toBe("stopping");
  });

  // Mechanism: the tick tracked from its first instant, and no claim once stopping.
  it("shutdown during a tick: the drain waits for the tick, which claims nothing once shutdown began", async () => {
    const id = await overdueTask();
    const replica = newReplica();

    // The tick reads its settings and recovers before it claims: shutdown lands
    // before the claim, which then is not made, and the drain still waits for the tick.
    let ticked = false;
    const tick = (replica as unknown as { trackedTick(): Promise<void> }).trackedTick().then(() => (ticked = true));
    replica.shutdown();
    await drainBackgroundTurns(10_000);

    expect(ticked).toBe(true);
    expect(ran).not.toContain(id);
    expect((await taskRow(id)).lastRunStatus).toBeNull();
    await tick;
    await replica.tick();
    expect(ran).not.toContain(id);
  });

  // Mechanism: the run ends only after its follow-up, and its checkpoint does not live in the conversation.
  it("a conversation deleted during the run's follow-up: the run still finalizes from its save", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "9", keepHistory: true });
    const followUp = gate();
    const reachedFollowUp = gate();
    const replica = newReplica(saving("weekly", async () => {
      reachedFollowUp.open();
      return { followUp: followUp.wait };
    }));

    const tick = replica.tick();
    await reachedFollowUp.wait;
    expect((await taskRow(id)).lastRunStatus).toBe("running");
    await conversationStore.deleteConversation(`${SLUG}:scheduled:scheduled-task:${id}`, allTenantsScope("test"));
    followUp.open();
    await tick;
    await settle();

    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("success");
    const [delivery] = await deliveriesOf(id);
    expect(delivery.text).toBe("weekly");
    // The deleted conversation is linked from neither the task nor the run.
    expect(task.lastConversationId).toBeNull();
    const { runs } = await runLog.listRuns(SLUG, { taskId: id });
    expect(runs[0]).toMatchObject({ status: "success", conversationId: null, output: "weekly" });
  });

  // Mechanism: an agent's deletion locks its tasks before its conversations (the save's order).
  it("an agent deleted while one of its runs saves waits for the save instead of deadlocking", async () => {
    const slug = asInstanceSlug(`${MARKER}-deleted`);
    await setupAgent(slug);
    const id = await overdueTask({}, 0, slug);
    const a = await claimScheduled();
    expect(a.task.id).toBe(id);
    const conversationId = `${slug}:scheduled:deadlock`;
    await conversationStore.ensureConversation(conversationId, slug, { channel: "scheduled", source: "scheduled_task" });

    const insideSave = gate();
    const resume = gate();
    const save = conversationStore.appendMessages(
      conversationId,
      [{ role: "assistant", content: "x" }],
      {
        authority: authorityOf(a, conversationId),
        reply: "x",
        inTransaction: async () => {
          insideSave.open();
          await resume.wait;
        },
      },
    );
    await insideSave.wait;
    const deletion = deleteInstance(slug);
    await new Promise((resolve) => setTimeout(resolve, 300));
    resume.open();

    await expect(save).resolves.toBeUndefined();
    await expect(deletion).resolves.toBe(true);
    expect(await taskRow(id)).toBeUndefined();
    expect(await runRow(a.runId)).toBeUndefined();
    expect(await claims.settleRun(a.runId, { kind: "completed", result: { text: "x", conversationId } }))
      .toEqual({ status: "lost" });
  });

  it("an agent deleted during the run's follow-up ends the run cleanly, with nothing left to send", async () => {
    const slug = asInstanceSlug(`${MARKER}-gone`);
    await setupAgent(slug);
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "9" }, 0, slug);
    const followUp = gate();
    const reachedFollowUp = gate();
    const replica = newReplica(saving("bye", async () => {
      reachedFollowUp.open();
      return { followUp: followUp.wait };
    }));

    const tick = replica.tick();
    await reachedFollowUp.wait;
    expect(await deleteInstance(slug)).toBe(true);
    followUp.open();
    await tick;

    expect(await taskRow(id)).toBeUndefined();
    expect(await deliveriesOf(id)).toHaveLength(0);
    expect(await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.instanceId, slug))).toHaveLength(0);
  });

  it("the age cleanup keeps a running run, whatever its age", async () => {
    await overdueTask({}, 0);
    const a = await claimScheduled();
    await overdueTask({}, 1);
    const b = await claimScheduled();
    await claims.settleRun(b.runId, { kind: "completed", result: { text: "", conversationId: "c" } });
    await db.update(scheduledTaskRuns).set({ startedAt: new Date(Date.UTC(1999, 0, 1)) })
      .where(inArray(scheduledTaskRuns.id, [a.runId, b.runId]));

    await deleteOldScheduledTaskRuns(new Date(Date.UTC(2000, 0, 1)));

    expect((await runRow(a.runId))?.status).toBe("running");
    expect(await runRow(b.runId)).toBeUndefined();
  });

  // --- Forced interleavings (race points inside the store's transactions) ---

  // Mechanism: SKIP LOCKED: a replica claiming while another holds due rows takes others, without waiting.
  it("a replica claiming while another holds its due rows takes the others at once", async () => {
    const ids = await Promise.all([0, 1, 2, 3].map((i) => overdueTask({}, i)));
    let lockedByA: string[] = [];
    let claimedByB: claims.ClaimedRun[] = [];
    let bWaited: boolean | undefined;
    const off = onRacePoint("claim-due.locked", async (info) => {
      off();
      lockedByA = info as string[];
      const b = claims.claimDueTasks(new Date(), 2, { ...OPTS, skip: [] });
      bWaited = await stillPending(b, 1_000);
      claimedByB = await b;
    });
    let claimedByA: claims.ClaimedRun[];
    try {
      claimedByA = await claims.claimDueTasks(new Date(), 2, { ...OPTS, skip: [] });
    } finally {
      off();
    }

    // The race point was reached, and B claimed while A held its rows, without waiting.
    expect(bWaited).toBe(false);
    const a = claimedByA.map((r) => r.task.id);
    const b = claimedByB.map((r) => r.task.id);
    expect(a.sort()).toEqual([...lockedByA].sort());
    expect(b.filter((id) => a.includes(id))).toEqual([]);
    expect([...a, ...b].sort()).toEqual([...ids].sort());
  });

  // Mechanism: the admission writes the point of no return under the task's lock, which the recovery waits for.
  it("a tool admitted while the lease runs out: the recovery waits for it and consumes the run", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    await db.update(scheduledTasks).set({ leaseExpiresAt: sql`clock_timestamp() + interval '400 milliseconds'` }).where(eq(scheduledTasks.id, id));
    let recovery: Promise<unknown> | undefined;
    let recoveryWaited: boolean | undefined;
    const off = onRacePoint("admit.fenced", async () => {
      off();
      await sleep(600);
      // Expired now; the recovery must wait for this admission's commit.
      recovery = claims.recoverExpiredRuns();
      recoveryWaited = await stillPending(recovery, 300);
    });
    try {
      expect(await authorityOf(a).admit("tool")).toBe(true);
    } finally {
      off();
    }
    await recovery;

    expect(recoveryWaited).toBe(true);
    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("interrupted");
    expect(task.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await runRow(a.runId)).pointOfNoReturn).toBe(true);
  });

  // Mechanism: the admission's fence, read after the task's lock that the recovery holds.
  it("a tool asked for while the recovery decides is refused, and the run is run again", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    await expireLease(id);
    let admission: Promise<boolean> | undefined;
    let admissionWaited: boolean | undefined;
    // Assertions stay out of the hook: the recovery catches what its rows throw.
    const off = onRacePoint("recover.locked", async () => {
      off();
      admission = admitRunEffectOf(a);
      admissionWaited = await stillPending(admission, 300);
    });
    let recovered: Awaited<ReturnType<typeof claims.recoverExpiredRuns>>;
    try {
      recovered = await claims.recoverExpiredRuns();
    } finally {
      off();
    }

    expect(admission).toBeDefined();
    expect(admissionWaited).toBe(true);
    expect(recovered.map((r) => r.runId)).toContain(a.runId);
    expect(await admission).toBe(false);
    expect((await runRow(a.runId)).pointOfNoReturn).toBe(false);
    expect((await taskRow(id)).nextRunAt!.getTime()).toBeLessThan(Date.now());
  });

  // Mechanism: the renewal reads lease and deadline after taking the task's lock.
  it("a renewal that waits for the task's lock past the lease's expiry does not bring it back", async () => {
    const id = await overdueTask();
    const a = await claimScheduled();
    await db.update(scheduledTasks).set({ leaseExpiresAt: sql`clock_timestamp() + interval '300 milliseconds'` }).where(eq(scheduledTasks.id, id));
    const { released } = await holdTaskLock(id, 700);

    const renewed = await claims.renewRunLease(a.runId, 60_000);
    await released;

    expect(renewed).toBe(false);
  });

  // Mechanism: the claim phase tracked from Run Now's first instant: shutdown lands while the claim is in flight.
  it("shutdown while Run Now's claim is in flight: the drain waits for the claim and its run", async () => {
    const id = await overdueTask({ nextRunAt: new Date(Date.now() + 3_600_000) });
    const replica = newReplica();
    let drain: Promise<unknown> | undefined;
    let taskAtDrainEnd: string | null | undefined;
    const off = onRacePoint("claim-manual.locked", async () => {
      off();
      replica.shutdown();
      drain = drainBackgroundTurns(10_000).then(async () => {
        taskAtDrainEnd = (await taskRow(id)).lastRunStatus;
      });
    });
    let answer: string;
    try {
      answer = await replica.runNow(await taskRow(id));
    } finally {
      off();
    }
    await drain;

    expect(answer).toBe("started");
    expect(taskAtDrainEnd).toBe("success");
  });

  // Mechanism: the run's local budget starts when its claim commits, as the database's deadline does.
  it("Run Now that waits for the task's lock longer than the run's deadline still runs in full", async () => {
    const id = await overdueTask({ nextRunAt: new Date(Date.now() + 3_600_000), maxRunMs: 1_000 });
    const replica = newReplica(async (msg) => {
      ran.push(String(msg.metadata?.scheduledTaskId));
      await sleep(100);
      return { text: "" };
    });
    const { released } = await holdTaskLock(id, 1_200);

    expect(await replica.runNow(await taskRow(id))).toBe("started");
    await released;
    await settle();

    expect(ran).toEqual([id]);
    expect((await taskRow(id)).lastRunStatus).toBe("success");
  });

  // Mechanism: a re-enable leaves a running task's next run alone.
  it("a task re-enabled while it runs keeps its occurrence: interrupted before any effect, it runs again", async () => {
    const id = await overdueTask();
    await claimScheduled();
    await store.update(id, { enabled: true });
    await expireLease(id);

    await newReplica().tick();

    expect(ran).toEqual([id]);
  });

  // Mechanism: a capped duration, and each legacy row closed on its own.
  it("legacy claims are closed one by one: a run a month old closes, a row that fails does not stop the others", async () => {
    const old = await overdueTask({}, 0);
    const failing = await overdueTask({}, 1);
    for (const id of [old, failing]) {
      await db.update(scheduledTasks)
        .set({ lastRunStatus: "running", lastRunAt: null, leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(scheduledTasks.id, id));
      await queryClient`INSERT INTO scheduled_task_runs (task_id, instance_id, status, trigger_type, started_at)
        VALUES (${id}, ${SLUG}, 'running', 'scheduled', now() - interval '30 days')`;
    }
    const off = onRacePoint("legacy.row", async (taskId) => {
      if (taskId === failing) throw new Error("this row cannot be closed now");
    });
    let closed: string[];
    try {
      closed = await claims.closeLegacyClaims(60_000);
    } finally {
      off();
    }

    expect(closed).toEqual([old]);
    expect((await taskRow(old)).lastRunStatus).toBe("interrupted");
    expect((await claims.openRuns([old]))).toHaveLength(0);
    expect((await taskRow(failing)).lastRunStatus).toBe("running");
  });

  // Mechanism: the save's fence checked again after its writes (the conversation's lock).
  it("a save that waits for the conversation's lock past the deadline rolls back, checkpoint included", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" });
    const a = await claimScheduled();
    const conversationId = `${SLUG}:scheduled:late-lock`;
    await conversationStore.ensureConversation(conversationId, SLUG, { channel: "scheduled", source: "scheduled_task" });
    await db.update(scheduledTaskRuns)
      .set({ deadlineAt: sql`clock_timestamp() + interval '600 milliseconds'` })
      .where(eq(scheduledTaskRuns.id, a.runId));
    let firstFencePassed = false;
    const off = onRacePoint("save.fenced", async () => {
      firstFencePassed = true;
    });
    const { released } = await holdConversationLock(conversationId, 1_000);

    const save = conversationStore.appendMessages(
      conversationId,
      [{ role: "user", content: "go" }, { role: "assistant", content: "too late" }],
      { authority: authorityOf(a, conversationId), reply: "too late" },
    );
    const waited = await stillPending(save, 300);
    await released;
    off();

    // The first fence passed in time; the save then waited for the conversation's
    // lock past the deadline, and only the check after the writes refused it.
    expect(firstFencePassed).toBe(true);
    expect(waited).toBe(true);
    await expect(save).rejects.toBeInstanceOf(AuthorityLostError);
    expect(await messagesOf(conversationId)).toHaveLength(0);
    expect((await runRow(a.runId)).savedAt).toBeNull();
    await claims.recoverExpiredRuns();
    expect(await deliveriesOf(id)).toHaveLength(0);
  });

  // Mechanism: a one-shot is deleted only with the schedule its run was claimed with.
  it("a one-shot moved to another time during its run is not deleted when the run ends", async () => {
    const id = await overdueTask({ schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" }, deleteAfterRun: true });
    const a = await claimScheduled();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await store.update(id, { schedule: { type: "one-shot", runAt: tomorrow } });

    await claims.settleRun(a.runId, { kind: "completed", result: { text: "done", conversationId: "c" } });

    expect((await taskRow(id))?.schedule).toEqual({ type: "one-shot", runAt: tomorrow });
  });

  // Mechanism: an outcome leaves alone the next run an edit set during the run.
  it("a one-shot moved during its run to a time that comes due before the run ends runs at that time", async () => {
    const id = await overdueTask({ schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" }, deleteAfterRun: true });
    const a = await claimScheduled();
    const soon = new Date(Date.now() + 500).toISOString();
    await store.update(id, { schedule: { type: "one-shot", runAt: soon } });
    await sleep(700);

    await claims.settleRun(a.runId, { kind: "completed", result: { text: "done", conversationId: "c" } });

    const task = await taskRow(id);
    expect(task?.nextRunAt?.toISOString()).toBe(soon);
    const again = await claims.claimDueTasks(new Date(), 5, { ...OPTS, skip: [] });
    expect(again.map((r) => r.task.id)).toContain(id);
  });

  it("a provider's error text never reaches a run's or a task's error: its class, code and status do", async () => {
    const id = await overdueTask();
    await newReplica(async () => {
      throw Object.assign(new Error("The 'To' number +393331234567 is not a valid phone number."), {
        name: "RestException",
        code: 21211,
        status: 400,
      });
    }).tick();

    const task = await taskRow(id);
    expect(task.lastError).toBe("RestException 21211 (HTTP 400)");
    const { runs } = await runLog.listRuns(SLUG, { taskId: id });
    expect(runs[0]?.error).toBe("RestException 21211 (HTTP 400)");
  });

  it("an error the engine worded itself keeps its text on the run and the task", async () => {
    const id = await overdueTask();
    await newReplica(async () => {
      throw new OperatorSafeError("hook crm-sync timed out after 5000ms");
    }).tick();

    expect((await taskRow(id)).lastError).toBe("OperatorSafeError: hook crm-sync timed out after 5000ms");
    const { runs } = await runLog.listRuns(SLUG, { taskId: id });
    expect(runs[0]?.error).toBe("OperatorSafeError: hook crm-sync timed out after 5000ms");
  });

  // Mechanism: a refused turn ends the run as an error, never finalized from the refusal it saved.
  it("a turn refused instead of answered is an error, and its text is sent to no one", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" });
    await newReplica(async (msg) => {
      // The refusal's text is saved as the turn's reply, as the pipeline does.
      const conversationId = `${msg.instanceId}:scheduled:${msg.channelId}`;
      await saveTurn(msg.authority!, conversationId, "This assistant is not available right now.");
      return { text: "This assistant is not available right now.", failure: "missing_provider_key", outcome: "saved" };
    }).tick();

    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("error");
    expect(task.lastError).toBe("missing_provider_key");
    expect(await deliveriesOf(id)).toHaveLength(0);
  });

  // Mechanism: the checkpoint records that the saved turn is a refusal (`FenceOptions.refusal`).
  it("a run that crashed after saving a refusal is recovered as an error, its text sent to no one", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" });
    const a = await claimScheduled();
    const conversationId = `${SLUG}:scheduled:refused-then-crash`;
    await conversationStore.ensureConversation(conversationId, SLUG, { channel: "scheduled", source: "scheduled_task" });
    await conversationStore.appendMessages(
      conversationId,
      [{ role: "user", content: "go" }, { role: "assistant", content: "This assistant is not available right now." }],
      { authority: authorityOf(a, conversationId), reply: "This assistant is not available right now.", refusal: "missing_provider_key" },
    );
    expect((await runRow(a.runId)).savedRefusal).toBe("missing_provider_key");
    await expireLease(id);

    await newReplica().tick();
    await settle();

    expect(ran).not.toContain(id);
    const task = await taskRow(id);
    expect(task.lastRunStatus).toBe("error");
    expect(task.lastError).toBe("missing_provider_key");
    expect((await runRow(a.runId)).status).toBe("error");
    expect(await deliveriesOf(id)).toHaveLength(0);
  });

  it("a saved refusal stays the run's outcome when its process reports a completion", async () => {
    const id = await overdueTask({ outboundChannel: "telegram", outboundTarget: "1" });
    const a = await claimScheduled();
    const conversationId = `${SLUG}:scheduled:refused-completed`;
    await conversationStore.ensureConversation(conversationId, SLUG, { channel: "scheduled", source: "scheduled_task" });
    await conversationStore.appendMessages(
      conversationId,
      [{ role: "assistant", content: "unavailable" }],
      { authority: authorityOf(a, conversationId), reply: "unavailable", refusal: "missing_provider_key" },
    );

    await claims.settleRun(a.runId, { kind: "completed", result: { text: "unavailable", conversationId } });

    expect((await taskRow(id)).lastError).toBe("missing_provider_key");
    expect(await deliveriesOf(id)).toHaveLength(0);
  });
});
