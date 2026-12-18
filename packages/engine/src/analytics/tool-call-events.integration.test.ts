// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `tool_call_events` is filled from the tool calls kept in assistant messages
 * and stays consistent with them: one row per call, the outcome the agent loop
 * assigned, nothing left behind by a deleted or renamed conversation or a
 * deleted agent, and nothing inserted for a conversation deleted while the
 * recording ran. Self-skips without a migrated database.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { orgScope, type TenantScope } from "../authz/scope-filter.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { conversationStore } from "../conversations/store.js";
import { deleteInstance } from "../instances/store.js";
import { recordToolCallEvents, recordToolCallEventsSince, sqlState } from "./tool-call-events.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-tce-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
// The 10th of the next month: the migration has its partition, so no recording here runs partition
// DDL (partitions.integration covers recording into a month without one).
const NOW = new Date();
const T0 = Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + 1, 10, 10, 30, 0);
const CALL_START = new Date(T0 - 10_000).toISOString();

let scope: TenantScope;
let workspaceId: string;
let agentA: { slug: string; id: string };
let agentB: { slug: string; id: string };
let n = 0;

interface EventRow {
  call_index: number;
  tool: string;
  outcome: string;
  duration_ms: number | null;
  called_at: Date;
}

async function newAgent(label: string): Promise<{ slug: string; id: string }> {
  const slug = `${MARKER}-${label}`;
  const [row] = await queryClient<{ id: string }[]>`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${label}, ${workspaceId}) RETURNING id`;
  return { slug, id: row!.id };
}

async function newConversation(agent: string, label = "c"): Promise<string> {
  const id = `${MARKER}-${label}-${++n}`;
  await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${id}, ${agent})`;
  return id;
}

async function addMessage(
  conversationId: string,
  role: string,
  steps: unknown,
  createdAt: number = T0,
): Promise<string> {
  const id = randomUUID();
  await queryClient`
    INSERT INTO conversation_messages (id, conversation_id, role, content, steps, created_at)
    VALUES (${id}, ${conversationId}, ${role}, 'x', ${steps === null ? null : JSON.stringify(steps)}::jsonb, ${new Date(createdAt).toISOString()}::timestamptz)`;
  return id;
}

async function events(where: { conversationId?: string; messageId?: string; agentId?: string }): Promise<EventRow[]> {
  const rows = await queryClient<Array<Omit<EventRow, "called_at"> & { called_at: string }>>`
    SELECT call_index, tool, outcome, duration_ms, called_at FROM tool_call_events
    WHERE (${where.conversationId ?? null}::text IS NULL OR conversation_id = ${where.conversationId ?? null})
      AND (${where.messageId ?? null}::uuid IS NULL OR message_id = ${where.messageId ?? null})
      AND (${where.agentId ?? null}::uuid IS NULL OR agent_id = ${where.agentId ?? null})
    ORDER BY message_id, call_index`;
  return rows.map((r) => ({ ...r, called_at: new Date(r.called_at) }));
}

/** A turn with every kind of call: ok, error, never run, no result at all, a non-object result, legacy timing. */
const MIXED_STEPS = [
  {
    index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 10,
    toolCalls: [
      { toolCallId: "a1", toolName: "crm:find", args: {}, startedAt: CALL_START, durationMs: 120 },
      { toolCallId: "a2", toolName: "crm:note", args: {}, durationMs: 30.6 },
    ],
    toolResults: [
      { toolCallId: "a1", result: { ok: true } },
      { toolCallId: "a2", result: { error: "boom" } },
    ],
  },
  {
    index: 1, stepType: "tool-result", text: "", finishReason: "tool-calls", durationMs: 10,
    toolCalls: [
      { toolCallId: "b1", toolName: "x:off", args: {} },
      { toolCallId: "b2", toolName: "crm:find", args: {}, durationMs: 80 },
      { toolCallId: "b3", toolName: "y:text", args: {} },
    ],
    toolResults: [
      { toolCallId: "b1", result: { error: "tool is off", notRun: true } },
      { toolCallId: "b3", result: "plain text" },
    ],
  },
  { index: 2, stepType: "continue", text: "done", finishReason: "stop", durationMs: 5, toolCalls: [] },
];

async function cleanup(): Promise<void> {
  const like = `${MARKER}%`;
  await queryClient`DELETE FROM tool_call_events WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM agent_identities WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM freed_agent_slugs WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${like}`;
}

describe.skipIf(!DB_AVAILABLE)("tool_call_events (integration)", () => {
  beforeAll(async () => {
    await cleanup();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'tce', false) RETURNING id`;
    const [ws] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${MARKER}, 'tce', false) RETURNING id`;
    workspaceId = ws!.id;
    scope = orgScope(org!.id);
    agentA = await newAgent("a");
    agentB = await newAgent("b");
  });

  afterAll(cleanup);

  it("records one row per call with the outcome the agent loop gave it", async () => {
    const conv = await newConversation(agentA.slug);
    const message = await addMessage(conv, "assistant", MIXED_STEPS);
    await addMessage(conv, "user", MIXED_STEPS); // only assistant messages count
    await addMessage(conv, "assistant", null);
    await addMessage(conv, "assistant", { not: "an array" });

    expect(await recordToolCallEvents([message])).toBe(5);

    const rows = await events({ messageId: message });
    expect(rows.map((r) => [r.call_index, r.tool, r.outcome, r.duration_ms])).toEqual([
      [0, "crm:find", "ok", 120],
      [1, "crm:note", "error", 31],
      [2, "x:off", "not_run", null],
      // No result for the call in its step: the turn died before the tool answered.
      [3, "crm:find", "error", 80],
      [4, "y:text", "ok", null],
    ]);
    // The call's own start when recorded, else the message's creation time.
    expect(rows[0]!.called_at.toISOString()).toBe(CALL_START);
    expect(rows[1]!.called_at.getTime()).toBe(T0);
    const [agent] = await queryClient<{ agent_id: string }[]>`SELECT DISTINCT agent_id FROM tool_call_events WHERE message_id = ${message}`;
    expect(agent!.agent_id).toBe(agentA.id);
  });

  it("takes the outcome a call carries over what its step's results say, when it is a known one", async () => {
    const conv = await newConversation(agentA.slug);
    const steps = [{
      index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 1,
      toolCalls: [
        { toolCallId: "o1", toolName: "own:ok", args: {}, outcome: "ok" },
        { toolCallId: "o2", toolName: "own:err", args: {}, outcome: "error" },
        { toolCallId: "o3", toolName: "own:off", args: {}, outcome: "not_run" },
        { toolCallId: "o4", toolName: "own:junk", args: {}, outcome: "weird" },
      ],
      // The results are gone for the first three; the last one's unknown outcome falls back to its result.
      toolResults: [{ toolCallId: "o4", result: { error: "boom" } }],
    }];
    const message = await addMessage(conv, "assistant", steps);
    expect(await recordToolCallEvents([message])).toBe(4);
    const rows = await events({ messageId: message });
    expect(rows.map((r) => [r.tool, r.outcome])).toEqual([
      ["own:ok", "ok"], ["own:err", "error"], ["own:off", "not_run"], ["own:junk", "error"],
    ]);
  });

  it("pairs calls and results that share an id by their order, and ignores a start that is not a date", async () => {
    const conv = await newConversation(agentA.slug);
    const steps = [
      {
        index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 1,
        // A provider without call ids: both calls are "", the results come in call order.
        toolCalls: [
          { toolCallId: "", toolName: "dup:one", args: {} },
          { toolCallId: "", toolName: "dup:two", args: {} },
          { toolCallId: "z", toolName: "dup:three", args: {} },
        ],
        toolResults: [
          { toolCallId: "", result: { ok: true } },
          { toolCallId: "", result: { error: "boom" } },
          { toolCallId: "z", result: { ok: true } },
        ],
      },
      {
        index: 1, stepType: "tool-result", text: "", finishReason: "tool-calls", durationMs: 1,
        // Passes the shape check but is not a date: the call takes the message's time.
        toolCalls: [{ toolCallId: "d1", toolName: "bad:date", args: {}, startedAt: "2026-02-30T12:00:00Z" }],
        toolResults: [{ toolCallId: "d1", result: { ok: true } }],
      },
    ];
    const message = await addMessage(conv, "assistant", steps);
    await recordToolCallEvents([message]);
    const rows = await events({ messageId: message });
    expect(rows.map((r) => [r.tool, r.outcome])).toEqual([
      ["dup:one", "ok"], ["dup:two", "error"], ["dup:three", "ok"], ["bad:date", "ok"],
    ]);
    expect(rows[3]!.called_at.getTime()).toBe(T0);
  });

  it("records a catch-up over more conversations than a statement has parameters", async () => {
    // 70,000 conversations: one bound parameter per id would be refused by the driver (65,534 at most).
    const prefix = `${MARKER}-big`;
    const at = new Date(T0 + 3_600_000).toISOString();
    const steps = JSON.stringify([{
      index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 1,
      toolCalls: [{ toolCallId: "k", toolName: "big:tool", args: {} }], toolResults: [{ toolCallId: "k", result: {} }],
    }]);
    try {
      await queryClient`
        INSERT INTO conversations (conversation_id, instance_id)
        SELECT ${prefix} || '-' || g, ${agentA.slug} FROM generate_series(1, 70000) g`;
      await queryClient`
        INSERT INTO conversation_messages (id, conversation_id, role, content, steps, created_at)
        SELECT gen_random_uuid(), ${prefix} || '-' || g, 'assistant', 'x', ${steps}::jsonb, ${at}::timestamptz
        FROM generate_series(1, 70000) g`;
      expect(await recordToolCallEventsSince(new Date(T0 + 3_000_000))).toBe(70000);
      const [row] = await queryClient<{ n: number }[]>`
        SELECT count(*)::int AS n FROM tool_call_events WHERE conversation_id LIKE ${prefix + "-%"}`;
      expect(row!.n).toBe(70000);
    } finally {
      // Removed here and not left to afterAll: a later test that records "since" a point in time
      // has no upper bound and would read these 70,000 messages again on every pass.
      await queryClient`DELETE FROM tool_call_events WHERE conversation_id LIKE ${prefix + "-%"}`;
      await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${prefix + "-%"}`;
      await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${prefix + "-%"}`;
    }
  }, 120_000);

  it("is idempotent, also when recording from a point in time", async () => {
    const conv = await newConversation(agentA.slug);
    const message = await addMessage(conv, "assistant", MIXED_STEPS, T0 + 60_000);

    expect(await recordToolCallEventsSince(new Date(T0 + 30_000))).toBeGreaterThanOrEqual(5);
    const first = await events({ messageId: message });
    expect(first).toHaveLength(5);
    expect(await recordToolCallEvents([message])).toBe(0);
    expect(await recordToolCallEventsSince(new Date(T0 + 30_000))).toBe(0);
    expect(await events({ messageId: message })).toEqual(first);
  });

  it("gives a call without a recorded start the message's time, so a second pass finds the same key", async () => {
    const conv = await newConversation(agentA.slug);
    const legacy = [{ index: 0, stepType: "initial", text: "", finishReason: "stop", durationMs: 1, legacy: true,
      toolCalls: [{ toolCallId: "l1", toolName: "old:tool", args: {} }], toolResults: [{ toolCallId: "l1", result: { fine: true } }] }];
    const message = await addMessage(conv, "assistant", legacy, T0 + 120_000);
    await recordToolCallEvents([message]);
    await recordToolCallEvents([message]);
    const rows = await events({ messageId: message });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: "old:tool", outcome: "ok", duration_ms: null });
    expect(rows[0]!.called_at.getTime()).toBe(T0 + 120_000);
  });

  it("skips a conversation whose agent no longer resolves", async () => {
    const conv = await newConversation(`${MARKER}-nobody`);
    const message = await addMessage(conv, "assistant", MIXED_STEPS);
    expect(await recordToolCallEvents([message])).toBe(0);
  });

  it("deleting a conversation removes its events and no other conversation's", async () => {
    const gone = await newConversation(agentA.slug);
    const kept = await newConversation(agentA.slug);
    const goneMsg = await addMessage(gone, "assistant", MIXED_STEPS);
    const keptMsg = await addMessage(kept, "assistant", MIXED_STEPS);
    await recordToolCallEvents([goneMsg, keptMsg]);

    expect(await conversationStore.deleteConversation(gone, scope)).toBe(true);

    expect(await events({ conversationId: gone })).toHaveLength(0);
    expect(await events({ conversationId: kept })).toHaveLength(5);
  });

  it("renaming a conversation moves its events to the new id", async () => {
    const conv = await newConversation(agentA.slug);
    const message = await addMessage(conv, "assistant", MIXED_STEPS);
    await recordToolCallEvents([message]);

    expect(await conversationStore.renameConversation(conv, `${conv}-renamed`, scope)).toBe(true);

    expect(await events({ conversationId: conv })).toHaveLength(0);
    expect(await events({ conversationId: `${conv}-renamed` })).toHaveLength(5);
  });

  it("deleting an agent removes its events and leaves another agent's", async () => {
    const doomed = await newAgent("doomed");
    const convGone = await newConversation(doomed.slug);
    const convKept = await newConversation(agentB.slug);
    const goneMsg = await addMessage(convGone, "assistant", MIXED_STEPS);
    const keptMsg = await addMessage(convKept, "assistant", MIXED_STEPS);
    await recordToolCallEvents([goneMsg, keptMsg]);
    expect(await events({ agentId: doomed.id })).toHaveLength(5);

    expect(await deleteInstance(asInstanceSlug(doomed.slug))).toBe(true);

    expect(await events({ agentId: doomed.id })).toHaveLength(0);
    expect(await events({ agentId: agentB.id })).toHaveLength(5);
  });

  describe("a conversation deleted while its tool calls are recorded", () => {
    async function waitUntilRecordingIsBlocked(): Promise<void> {
      for (let i = 0; i < 200; i++) {
        const [row] = await queryClient<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FOR KEY SHARE OF lc%'`;
        if (row!.n > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("the recording never reached the conversation's lock");
    }

    it("leaves no events when the delete holds the conversation first", async () => {
      const conv = await newConversation(agentA.slug);
      const message = await addMessage(conv, "assistant", MIXED_STEPS);
      const deleter = await queryClient.reserve();
      try {
        await deleter`BEGIN`;
        await deleter`SELECT 1 FROM conversations WHERE conversation_id = ${conv} FOR UPDATE`;

        const recording = recordToolCallEvents([message]);
        await waitUntilRecordingIsBlocked();
        await deleter`DELETE FROM conversation_messages WHERE conversation_id = ${conv}`;
        await deleter`DELETE FROM conversations WHERE conversation_id = ${conv}`;
        await deleter`COMMIT`;

        expect(await recording).toBe(0);
      } finally {
        deleter.release();
      }
      expect(await events({ conversationId: conv })).toHaveLength(0);
    });

    it("leaves no events when the delete and the recording race", async () => {
      const runs = 25;
      const convs: string[] = [];
      for (let i = 0; i < runs; i++) {
        const conv = await newConversation(agentA.slug, "race");
        const message = await addMessage(conv, "assistant", MIXED_STEPS);
        convs.push(conv);
        await Promise.all([recordToolCallEvents([message]), conversationStore.deleteConversation(conv, scope)]);
      }
      const orphans = await queryClient<{ conversation_id: string }[]>`
        SELECT DISTINCT conversation_id FROM tool_call_events WHERE conversation_id = ANY(${convs})`;
      expect(orphans).toEqual([]);
    });
  });

  it("reads the SQLSTATE from the wrapped driver error", () => {
    expect(sqlState({ cause: { code: "23514" } })).toBe("23514");
    expect(sqlState({ code: "40P01" })).toBe("40P01");
    expect(sqlState(new Error("plain"))).toBeUndefined();
  });
});
