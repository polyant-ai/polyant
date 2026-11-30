// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The delivery of a scheduled run's message, against a real Postgres, through
 * the real channel manager with fake adapters: one that admits each chunk
 * (`whatsapp`, as Twilio's client calls `attempt` before each message) and one
 * that does not (`slack`). A comment names, where it is not obvious, the
 * mechanism whose removal makes a test fail.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { resolveDatabaseAvailability, waitForTestResource } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { asInstanceSlug, asInstanceUuid } from "../instances/identifiers.js";
import { channelManager } from "../channels/channel-manager.js";
import type { ChannelAdapter, OutgoingMessage, SendOptions } from "../channels/types.js";
import { conversationMessages } from "../conversations/schema.js";
import { forgetOptoutStatuses, setOptoutStatus } from "../optout/contact-optouts.store.js";
import { deleteInstance } from "../instances/store.js";
import { scheduledDeliveries, scheduledTaskRuns, scheduledTasks, type NewScheduledTask } from "./schema.js";
import * as store from "./store.js";
import * as claims from "./claims.store.js";
import * as deliveries from "./deliveries.store.js";
import { processDelivery, recordedMessageId } from "./delivery.js";
import { onRacePoint } from "./race-points.js";
import { allTenantsScope } from "../authz/scope-filter.js";
import { conversationStore } from "../conversations/index.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-sched-dlv";
const SLUG = asInstanceSlug(`${MARKER}-agent`);
const OPTS: claims.ClaimOptions = { leaseTtlMs: 60_000, defaultMaxRunMs: 600_000 };

/** What a fake channel does with each chunk: send it, or throw (after its attempt). */
type ChunkPlan = "ok" | "throw" | "expire-lease-before";

/** A fake adapter; `sent` holds what left. `admitsChunks`: calls `attempt` before each chunk. */
function fakeAdapter(name: string, admitsChunks: boolean) {
  const adapter = {
    name,
    sent: [] as string[],
    calls: 0,
    plan: [] as ChunkPlan[],
    /** Called for `expire-lease-before`, between chunks. */
    beforeChunk: async (): Promise<void> => undefined,
    /** Telegram's plain-text fallback: the chunk is attempted twice. */
    attemptTwice: false,
    /** What a `throw` chunk throws; a generic error when unset. */
    error: undefined as Error | undefined,
    async initialize() {},
    async shutdown() {},
    async sendMessage(channelId: string, msg: OutgoingMessage, opts?: SendOptions) {
      adapter.calls++;
      const chunks = msg.text.split("|");
      for (const [index, text] of chunks.entries()) {
        const plan = adapter.plan[index] ?? "ok";
        if (plan === "expire-lease-before") await adapter.beforeChunk();
        if (admitsChunks) {
          await opts?.attempt?.({ index, text });
          if (adapter.attemptTwice) await opts?.attempt?.({ index, text });
        }
        if (plan === "throw") throw adapter.error ?? new Error(`provider refused chunk ${index}`);
        adapter.sent.push(text);
      }
      return { channelId: `dm-${channelId}` };
    },
  };
  return adapter;
}

const whatsapp = fakeAdapter("whatsapp", true);
const slack = fakeAdapter("slack", false);

function installAdapters(): void {
  const registry = (channelManager as unknown as { adapters: Map<string, Map<string, ChannelAdapter>> }).adapters;
  registry.set(SLUG, new Map<string, ChannelAdapter>([
    ["whatsapp", whatsapp as unknown as ChannelAdapter],
    ["slack", slack as unknown as ChannelAdapter],
  ]));
}

async function setupAgent(slug: string): Promise<string> {
  const [{ id: orgId }] = await queryClient<{ id: string }[]>`
    INSERT INTO organizations (slug, name, is_default) VALUES (${slug}, 's', false)
    ON CONFLICT (slug) DO UPDATE SET name = 's' RETURNING id`;
  let [ws] = await queryClient<{ id: string }[]>`SELECT id FROM workspaces WHERE organization_id = ${orgId} AND slug = ${slug}`;
  ws ??= (await queryClient<{ id: string }[]>`
    INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${slug}, 's', false) RETURNING id`)[0];
  await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, 's', ${ws.id}) ON CONFLICT DO NOTHING`;
  const [{ id }] = await queryClient<{ id: string }[]>`SELECT id FROM instances WHERE slug = ${slug}`;
  return id;
}

async function removeRows(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM scheduled_task_runs WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM contact_optouts WHERE instance_id IN (SELECT id FROM instances WHERE slug LIKE ${MARKER + "%"})`;
}

async function teardown(): Promise<void> {
  await removeRows();
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

/** A task not due (only a manual run runs it) whose run completed and owes `text` to `channel:target`. */
async function owedDelivery(
  channel: string,
  text: string,
  values: Partial<NewScheduledTask> = {},
  slug = SLUG,
): Promise<{ taskId: string; runId: string; deliveryId: string }> {
  const task = await store.create({
    instanceId: slug,
    name: `${MARKER}-task`,
    prompt: "noop",
    schedule: { type: "interval", everyMs: 3_600_000 },
    outboundChannel: channel,
    outboundTarget: "+390000",
  });
  await db.update(scheduledTasks).set({ nextRunAt: new Date(Date.now() + 86_400_000), ...values }).where(eq(scheduledTasks.id, task.id));
  const claim = await claims.claimManualRun(task.id, OPTS);
  if (claim.status !== "claimed") throw new Error(`expected a claim, got ${claim.status}`);
  const outcome = await claims.settleRun(claim.claimed.runId, { kind: "completed", result: { text, conversationId: "c" } });
  if (outcome.status !== "settled" || !outcome.deliveryId) throw new Error("expected a delivery");
  return { taskId: task.id, runId: claim.claimed.runId, deliveryId: outcome.deliveryId };
}

/** Take the delivery's lease, as the completing process or a tick does. */
async function hold(id: string): Promise<deliveries.HeldDelivery> {
  const [held] = await deliveries.claimDeliveries({ limit: 1, ids: [id] });
  if (!held) throw new Error("expected to hold the delivery");
  return held;
}

const deliver = async (id: string) => {
  const held = await hold(id);
  await processDelivery(held.delivery, held.token);
};

const deliveryRow = async (id: string) => (await deliveries.getDelivery(id))!;
const runRow = async (id: string) => (await db.select().from(scheduledTaskRuns).where(eq(scheduledTaskRuns.id, id)))[0];
const taskRow = async (id: string) => (await db.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)))[0];
const expireDeliveryLease = (id: string) =>
  db.update(scheduledDeliveries).set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` }).where(eq(scheduledDeliveries.id, id));
const contactMessages = (channel: string, contactId: string) =>
  db.select().from(conversationMessages).where(eq(conversationMessages.conversationId, `${SLUG}:${channel}:${contactId}`));

let agentUuid: string;

/**
 * A tick of another suite would take this suite's pending deliveries up: none runs meanwhile.
 */
const SCHEDULER_LOCK = "itest:scheduled-tasks";
let release: () => Promise<void> = async () => {};

describe.skipIf(!DB_AVAILABLE)("scheduled deliveries: one per run, sent at most once (integration)", () => {
  beforeAll(async () => {
    release = await waitForTestResource(SCHEDULER_LOCK, "exclusive");
    await teardown();
    agentUuid = await setupAgent(SLUG);
    installAdapters();
  }, 150_000);

  afterAll(async () => {
    await teardown();
    await release();
  });

  beforeEach(async () => {
    await removeRows();
    forgetOptoutStatuses();
    for (const adapter of [whatsapp, slack]) {
      adapter.sent = [];
      adapter.calls = 0;
      adapter.plan = [];
      adapter.attemptTwice = false;
      adapter.error = undefined;
      adapter.beforeChunk = async () => undefined;
    }
  });

  it("a delivery is sent once and recorded once in the contact's conversation", async () => {
    const { deliveryId, runId } = await owedDelivery("slack", "hello");

    await deliver(deliveryId);

    expect(slack.sent).toEqual(["hello"]);
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "recorded", adapterChannelId: "dm-+390000" });
    expect((await runRow(runId)).deliveryState).toBe("recorded");
    const recorded = await contactMessages("slack", "dm-+390000");
    expect(recorded.map((m) => m.id)).toEqual([recordedMessageId(deliveryId)]);
    expect(await deliveries.claimDeliveries({ limit: 10, ids: [deliveryId] })).toHaveLength(0);
  });

  // Mechanism: a throw after an admission ends `unknown`, never a retry of the whole message.
  it("chunk 1 sent, chunk 2 fails: unknown, two admissions counted, chunk 1 never sent again", async () => {
    const { deliveryId } = await owedDelivery("whatsapp", "one|two");
    whatsapp.plan = ["ok", "throw"];

    await deliver(deliveryId);
    await deliveries.expireAttempts();

    expect(whatsapp.sent).toEqual(["one"]);
    const row = await deliveryRow(deliveryId);
    expect(row.state).toBe("unknown");
    // Admissions, not chunks delivered: chunk 2 was admitted, then refused by the provider.
    expect(row.chunksAttempted).toBe(2);
    expect(await deliveries.claimDeliveries({ limit: 10, ids: [deliveryId] })).toHaveLength(0);
  });

  it("chunks_attempted counts every admission, a chunk attempted again included", async () => {
    const { deliveryId } = await owedDelivery("whatsapp", "only");
    whatsapp.attemptTwice = true;

    await deliver(deliveryId);

    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "recorded", chunksAttempted: 2 });
  });

  // Mechanism: each chunk's admission checks the lease under the lock, on the database clock.
  it("a lease lost between chunks lets no further chunk leave", async () => {
    const { deliveryId } = await owedDelivery("whatsapp", "one|two");
    whatsapp.plan = ["ok", "expire-lease-before"];
    whatsapp.beforeChunk = async () => {
      await expireDeliveryLease(deliveryId);
    };

    await deliver(deliveryId);
    expect(whatsapp.sent).toEqual(["one"]);
    expect((await deliveryRow(deliveryId)).state).toBe("attempting");

    await deliveries.expireAttempts();
    expect((await deliveryRow(deliveryId)).state).toBe("unknown");
  });

  // Mechanism: a channel without chunk admission is admitted once, before its adapter is called.
  // The engine's promise is one adapter call: a request Slack's own client retries
  // inside that call (after a lost response) is not seen here, a documented limit.
  it("a channel that does not admit chunks: a throw once the call started is unknown, never retried", async () => {
    const { deliveryId } = await owedDelivery("slack", "one|two");
    slack.plan = ["ok", "throw"];

    await deliver(deliveryId);

    expect(slack.calls).toBe(1);
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "unknown", attempts: 0 });
    expect(await deliveries.claimDeliveries({ limit: 10, ids: [deliveryId] })).toHaveLength(0);
  });

  it("a throw before anything was admitted is retried, then failed", async () => {
    // No adapter runs this channel: the channel manager throws before the admission.
    const { deliveryId, runId } = await owedDelivery("telegram", "hi");

    await deliver(deliveryId);
    const after1 = await deliveryRow(deliveryId);
    expect(after1).toMatchObject({ state: "pending", attempts: 1, leaseToken: null });
    expect(after1.runAfter.getTime()).toBeGreaterThan(Date.now());

    for (let i = 0; i < 2; i++) {
      await db.update(scheduledDeliveries).set({ runAfter: sql`clock_timestamp() - interval '1 second'` }).where(eq(scheduledDeliveries.id, deliveryId));
      await deliver(deliveryId);
    }
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "failed", attempts: 3 });
    expect((await runRow(runId)).deliveryState).toBe("failed");
  });

  // Mechanism: the record checks state, token and lease in the transaction that appends.
  it("a crash between sent and recorded: recorded once, and the late holder's record is refused", async () => {
    const { deliveryId } = await owedDelivery("slack", "hello");
    const a = await hold(deliveryId);
    expect(await deliveries.admitDelivery(deliveryId, a.token, false)).toBe("admitted");
    expect(await deliveries.markDeliverySent(deliveryId, a.token, "dm-x")).toBe(true);
    // A dies here. Its lease expires; another process takes the delivery up.
    await expireDeliveryLease(deliveryId);

    await deliver(deliveryId);
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "recorded" });
    expect(slack.calls).toBe(0);

    const late = await deliveries.recordDelivery(deliveryId, a.token, async (tx) => {
      await tx.insert(conversationMessages).values({
        id: recordedMessageId(deliveryId),
        conversationId: `${SLUG}:slack:dm-x`,
        role: "assistant",
        content: "hello",
      });
    });
    expect(late).toBe(false);
    expect(await contactMessages("slack", "dm-x")).toHaveLength(1);
  });

  it("a holder whose own lease view aborted admits nothing and records no outcome, though its token is live", async () => {
    const { deliveryId } = await owedDelivery("slack", "hello");
    const a = await hold(deliveryId);
    const lost = new AbortController();
    lost.abort();

    expect(await deliveries.admitDelivery(deliveryId, a.token, false, lost.signal)).toBe("lost");
    expect((await deliveryRow(deliveryId)).state).toBe("pending");
    expect(await deliveries.deliveryThrew(deliveryId, a.token, "boom", false, lost.signal)).toBeNull();
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "pending", attempts: 0 });

    expect(await deliveries.admitDelivery(deliveryId, a.token, false)).toBe("admitted");
    expect(await deliveries.markDeliverySent(deliveryId, a.token, "dm-x", lost.signal)).toBe(false);
    expect((await deliveryRow(deliveryId)).state).toBe("attempting");
  });

  // Mechanism: the sweep's branch for an expired `attempting`.
  it("an admitted send whose holder is gone ends unknown", async () => {
    const { deliveryId } = await owedDelivery("slack", "hello");
    const a = await hold(deliveryId);
    expect(await deliveries.admitDelivery(deliveryId, a.token, false)).toBe("admitted");
    await expireDeliveryLease(deliveryId);

    expect(await deliveries.expireAttempts()).toBeGreaterThanOrEqual(1);
    expect((await deliveryRow(deliveryId)).state).toBe("unknown");
  });

  it("a delivery older than 30 minutes when it could be sent is stale, and nothing leaves", async () => {
    const { deliveryId } = await owedDelivery("slack", "late news");
    await db.update(scheduledDeliveries).set({ createdAt: sql`clock_timestamp() - interval '31 minutes'` }).where(eq(scheduledDeliveries.id, deliveryId));

    await deliver(deliveryId);

    expect(slack.calls).toBe(0);
    expect((await deliveryRow(deliveryId)).state).toBe("stale");
  });

  it("a contact who opted out is skipped, and nothing leaves", async () => {
    const { deliveryId } = await owedDelivery("slack", "promo");
    await setOptoutStatus({
      instanceId: asInstanceUuid(agentUuid),
      instanceSlug: SLUG,
      channelType: "slack",
      channelId: "+390000",
      status: "opted_out",
      source: "admin",
    });

    await deliver(deliveryId);

    expect(slack.calls).toBe(0);
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "skipped", error: "skipped: the contact opted out" });
  });

  // Mechanism: the task check at the admission, under the task's lock.
  it("a task disabled after its run completed sends nothing: skipped at the admission", async () => {
    const { deliveryId, taskId, runId } = await owedDelivery("whatsapp", "hi");
    await store.update(taskId, { enabled: false });

    await deliver(deliveryId);

    expect(whatsapp.sent).toEqual([]);
    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "skipped", error: "skipped: task disabled when it could be sent" });
    expect((await runRow(runId)).deliveryState).toBe("skipped");
  });

  it("a task deleted before its message left sends nothing", async () => {
    const { deliveryId, taskId, runId } = await owedDelivery("slack", "hi");
    await store.remove(taskId);

    expect(await deliveries.getDelivery(deliveryId)).toBeUndefined();
    expect(await deliveries.claimDeliveries({ limit: 10, ids: [deliveryId] })).toHaveLength(0);
    expect(await runRow(runId)).toBeUndefined();
    expect(slack.calls).toBe(0);
  });

  it("an agent deleted with a pending delivery leaves nothing to send", async () => {
    const slug = asInstanceSlug(`${MARKER}-deleted`);
    await setupAgent(slug);
    const { deliveryId } = await owedDelivery("slack", "hi", {}, slug);

    expect(await deleteInstance(slug)).toBe(true);

    expect(await deliveries.getDelivery(deliveryId)).toBeUndefined();
  });

  it("a one-shot is deleted with its delivery's end, in the same transaction", async () => {
    const { deliveryId, taskId, runId } = await owedDelivery("slack", "once", {
      schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
      deleteAfterRun: true,
    });
    expect(await taskRow(taskId)).toBeDefined();

    await deliver(deliveryId);

    expect(await taskRow(taskId)).toBeUndefined();
    expect(await runRow(runId)).toBeUndefined();
    expect(slack.sent).toEqual(["once"]);
  });

  // Mechanism: the one-shot's delete requires no active claim and its last run to be this one.
  it("a one-shot claimed again by a manual run before its delivery ends is not deleted", async () => {
    const { deliveryId, taskId } = await owedDelivery("slack", "once", {
      schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
      deleteAfterRun: true,
    });
    expect((await claims.claimManualRun(taskId, OPTS)).status).toBe("claimed");

    await deliver(deliveryId);

    expect((await deliveryRow(deliveryId)).state).toBe("recorded");
    expect((await taskRow(taskId))?.lastRunStatus).toBe("running");
  });

  it("a one-shot turned recurring before its delivery ends is not deleted", async () => {
    const { deliveryId, taskId } = await owedDelivery("slack", "once", {
      schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
      deleteAfterRun: true,
    });
    await store.update(taskId, { schedule: { type: "interval", everyMs: 3_600_000 } });

    await deliver(deliveryId);

    expect(await taskRow(taskId)).toBeDefined();
    expect((await deliveryRow(deliveryId)).state).toBe("recorded");
  });

  // --- Forced interleavings (race points inside the store's transactions) ---

  // Mechanism: the claim hands back the token its own UPDATE wrote.
  it("a claim taken over before its caller reads it keeps its own token, and is refused", async () => {
    const { deliveryId } = await owedDelivery("whatsapp", "one");
    let b: deliveries.HeldDelivery | undefined;
    const off = onRacePoint("delivery-claim.updated", async () => {
      off();
      // A's claim committed; its lease expires and B takes the delivery over.
      await expireDeliveryLease(deliveryId);
      [b] = await deliveries.claimDeliveries({ limit: 1, ids: [deliveryId] });
    });
    let a: deliveries.HeldDelivery;
    try {
      a = await hold(deliveryId);
    } finally {
      off();
    }

    expect(b).toBeDefined();
    expect(a.token).not.toBe(b!.token);
    expect(await deliveries.admitDelivery(deliveryId, a.token, true)).toBe("lost");
    expect(await deliveries.admitDelivery(deliveryId, b!.token, true)).toBe("admitted");
  });

  // Mechanism: the record's final check, after the write, in the same transaction.
  it("a record whose lease expires while it writes rolls the message back", async () => {
    const { deliveryId } = await owedDelivery("slack", "hello");
    const a = await hold(deliveryId);
    await deliveries.admitDelivery(deliveryId, a.token, false);
    await deliveries.markDeliverySent(deliveryId, a.token, "dm-late");
    // A short lease, and a record that outlasts it while holding the delivery's lock
    // (as when the write waits for the conversation's lock).
    await db.update(scheduledDeliveries)
      .set({ leaseExpiresAt: sql`clock_timestamp() + interval '300 milliseconds'` })
      .where(eq(scheduledDeliveries.id, deliveryId));
    let reached = false;
    const off = onRacePoint("record.written", async () => {
      reached = true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    try {
      await processDelivery({ ...a.delivery, state: "sent" }, a.token);
    } finally {
      off();
    }

    // The record passed its first check and wrote: only the final check refused it.
    expect(reached).toBe(true);
    expect(await contactMessages("slack", "dm-late")).toHaveLength(0);
    expect((await deliveryRow(deliveryId)).state).toBe("sent");
  });

  // Mechanism: every chunk's admission checks the task, not only the first.
  it("a task disabled between two chunks lets no further chunk leave", async () => {
    const { deliveryId, taskId } = await owedDelivery("whatsapp", "one|two");
    whatsapp.plan = ["ok", "expire-lease-before"];
    whatsapp.beforeChunk = async () => {
      await store.update(taskId, { enabled: false });
    };

    await deliver(deliveryId);

    expect(whatsapp.sent).toEqual(["one"]);
    const row = await deliveryRow(deliveryId);
    expect(row.state).toBe("unknown");
    expect(row.error).toContain("task disabled after 1 chunk admission(s)");
  });

  // Mechanism: the one-shot's delete requires the schedule it had at the run, and no next run.
  it("a one-shot moved to another time before its delivery ends is not deleted", async () => {
    const { deliveryId, taskId } = await owedDelivery("slack", "once", {
      schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
      deleteAfterRun: true,
    });
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    await store.update(taskId, { schedule: { type: "one-shot", runAt: tomorrow } });

    await deliver(deliveryId);

    expect((await deliveryRow(deliveryId)).state).toBe("recorded");
    expect((await taskRow(taskId))?.nextRunAt?.toISOString()).toBe(tomorrow);
  });

  // Mechanism: the conversation's deletion locks its row first, so a record holding it is waited for.
  it("a conversation deleted while a delivery is recorded in it leaves no message behind", async () => {
    const { deliveryId } = await owedDelivery("slack", "hello");
    const conversationId = `${SLUG}:slack:dm-+390000`;
    await conversationStore.ensureConversation(conversationId, SLUG, { channel: "slack", source: "user" });
    await conversationStore.appendMessages(conversationId, [{ role: "user", content: "earlier" }]);
    let deletion: Promise<boolean> | undefined;
    let deleted = false;
    let deletedWhileRecording: boolean | undefined;
    const off = onRacePoint("record.written", async () => {
      deletion = conversationStore.deleteConversation(conversationId, allTenantsScope("test")).then((r) => (deleted = r));
      await new Promise((resolve) => setTimeout(resolve, 300));
      deletedWhileRecording = deleted;
    });
    try {
      await deliver(deliveryId);
      await deletion;
    } finally {
      off();
    }

    // The deletion waited for the record, which held the conversation's row.
    expect(deletedWhileRecording).toBe(false);
    expect(deleted).toBe(true);
    expect((await deliveryRow(deliveryId)).state).toBe("recorded");
    const [{ orphans }] = await queryClient<{ orphans: number }[]>`
      SELECT count(*)::int AS orphans FROM conversation_messages m
      WHERE m.conversation_id = ${conversationId}
        AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id = m.conversation_id)`;
    expect(orphans).toBe(0);
  });

  // Mechanism: the delivery carries the schedule the run was claimed with, not the one at completion.
  it("a one-shot moved during its run to a time already past is not deleted by its delivery", async () => {
    const task = await store.create({
      instanceId: SLUG,
      name: `${MARKER}-moved`,
      prompt: "noop",
      schedule: { type: "one-shot", runAt: "2000-01-01T00:00:00Z" },
      deleteAfterRun: true,
      outboundChannel: "slack",
      outboundTarget: "+390000",
    });
    const claim = await claims.claimManualRun(task.id, OPTS);
    if (claim.status !== "claimed") throw new Error("expected a claim");
    // Moved during the run to another time, already past: no next run is computed from it.
    await store.update(task.id, { schedule: { type: "one-shot", runAt: "2001-01-01T00:00:00Z" } });
    const outcome = await claims.settleRun(claim.claimed.runId, { kind: "completed", result: { text: "once", conversationId: "c" } });
    if (outcome.status !== "settled" || !outcome.deliveryId) throw new Error("expected a delivery");

    await deliver(outcome.deliveryId);

    expect((await deliveryRow(outcome.deliveryId)).state).toBe("recorded");
    expect((await taskRow(task.id))?.schedule).toEqual({ type: "one-shot", runAt: "2001-01-01T00:00:00Z" });
  });

  it("a provider's error text never reaches the delivery or its run: its class, code and status do", async () => {
    const { deliveryId, runId } = await owedDelivery("whatsapp", "one");
    whatsapp.plan = ["throw"];
    whatsapp.error = Object.assign(new Error("The 'To' number +393331234567 is not a valid phone number."), {
      name: "RestException",
      code: 21211,
      status: 400,
    });

    await deliver(deliveryId);

    const row = await deliveryRow(deliveryId);
    expect(row.state).toBe("unknown");
    expect(row.error).toContain("RestException 21211 (HTTP 400)");
    expect(row.error).not.toContain("+39333");
    expect((await runRow(runId)).deliveryNote).not.toContain("+39333");
  });

  it("a provider error without a message still ends the delivery at once", async () => {
    const { deliveryId } = await owedDelivery("whatsapp", "one");
    whatsapp.plan = ["throw"];
    const bare = Object.assign(new Error("x"), { name: "RestException", code: 20003, status: 401 });
    (bare as { message: unknown }).message = undefined;
    whatsapp.error = bare;

    await deliver(deliveryId);

    expect(await deliveryRow(deliveryId)).toMatchObject({ state: "unknown" });
  });

  // Mechanism: the record announces the conversation it opened, once committed.
  it("the first message to a contact announces their conversation, a later one does not", async () => {
    const announced = vi.spyOn(conversationStore, "announceCreated").mockImplementation(() => undefined);
    try {
      const first = await owedDelivery("slack", "hello");
      await deliver(first.deliveryId);
      const second = await owedDelivery("slack", "again");
      await deliver(second.deliveryId);

      expect(announced).toHaveBeenCalledTimes(1);
      expect(announced).toHaveBeenCalledWith(`${SLUG}:slack:dm-+390000`, SLUG, "scheduled_task", "slack");
    } finally {
      announced.mockRestore();
    }
  });
});
