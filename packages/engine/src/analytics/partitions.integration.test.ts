// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The partitioned rollup tables: the migration creates the parents and the
 * current month through +3, `ensureMonthlyPartitions` is idempotent,
 * `dropPartitionsBefore` removes only old months, and a row for a month without
 * a partition is refused (23514) until one exists; a recompute and a recording
 * create the partitions of months that have none. Partition DDL deadlocks with
 * suites deleting agents, so this file holds the analytics partitions lock
 * exclusively. Self-skips without a database.
 */

import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { lockAnalyticsPartitions, resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { recordToolCallEvents } from "./tool-call-events.store.js";
import { recomputeHours } from "./rollup-recompute.js";
import { db } from "../database/client.js";
import {
  PARTITIONED_TABLES, dropPartitionsBefore, ensureMonthlyPartitions, monthPartitionName,
} from "./partitions.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const releasePartitionsLock = await lockAnalyticsPartitions("exclusive");
afterAll(releasePartitionsLock);

async function children(table: string): Promise<string[]> {
  const rows = (await db.execute(sql`
    SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = ${table}::regclass ORDER BY 1
  `)) as unknown as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

const month = (offset: number, base = new Date()) =>
  new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + offset, 1));

describe("analytics partitions (integration)", () => {
  it.skipIf(!DB_AVAILABLE)("migration created current..+3 month partitions of every parent", async () => {
    for (const table of PARTITIONED_TABLES) {
      const names = await children(table);
      for (let i = 0; i <= 3; i++) expect(names).toContain(monthPartitionName(table, month(i)));
    }
  });

  it.skipIf(!DB_AVAILABLE)("ensure is idempotent and drop removes only old months", async () => {
    const table = "analytics_hourly_channels";
    const old1 = month(-40);
    const old2 = month(-39);
    const created = await ensureMonthlyPartitions(table, old1, old2);
    expect(created).toEqual([monthPartitionName(table, old1), monthPartitionName(table, old2)]);
    await ensureMonthlyPartitions(table, old1, old2);
    const before = await children(table);
    expect(before).toEqual(expect.arrayContaining(created));

    // Cutoff = start of old2: old1 ends at the cutoff and goes, old2 stays.
    const dropped = await dropPartitionsBefore(table, old2);
    expect(dropped).toEqual([monthPartitionName(table, old1)]);
    const after = await children(table);
    expect(after).not.toContain(monthPartitionName(table, old1));
    expect(after).toContain(monthPartitionName(table, old2));
    expect(after).toContain(monthPartitionName(table, month(0)));
    await dropPartitionsBefore(table, month(-38));
  });

  it.skipIf(!DB_AVAILABLE)("refuses a row for a month without a partition, accepts it after ensure", async () => {
    const table = "tool_call_events";
    const far = month(-60);
    const agentId = randomUUID();
    await db.execute(sql`INSERT INTO agent_identities (id, slug) VALUES (${agentId}, ${`rollup-test-${agentId}`})`);
    const insert = () => db.execute(sql`
      INSERT INTO tool_call_events (agent_id, conversation_id, message_id, call_index, tool, outcome, called_at)
      VALUES (${agentId}, 'c-rollup-test', gen_random_uuid(), 0, 't', 'ok', ${far.toISOString()}::timestamptz)
    `);
    await expect(insert()).rejects.toMatchObject({ cause: { code: "23514" } });
    await ensureMonthlyPartitions(table, far, far);
    try {
      await insert();
    } finally {
      await db.execute(sql`DELETE FROM tool_call_events WHERE conversation_id = 'c-rollup-test'`);
      await db.execute(sql`DELETE FROM agent_identities WHERE id = ${agentId}`);
      await dropPartitionsBefore(table, month(-59));
    }
  });

  it.skipIf(!DB_AVAILABLE)("a recompute creates the partitions of every month its hours span", async () => {
    const first = month(-60);
    const last = month(-59);
    const lastHour = new Date(last.getTime() - 3_600_000);
    const agentId = randomUUID();
    const tables = ["analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools"] as const;
    await db.execute(sql`INSERT INTO agent_identities (id, slug) VALUES (${agentId}, ${`rollup-test-${agentId}`})`);
    try {
      await db.execute(sql`
        INSERT INTO ai_logs (agent_id, created_at, provider, model, tier, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, duration_ms)
        VALUES (${agentId}, ${new Date(lastHour.getTime() + 30 * 60_000).toISOString()}::timestamptz, 'openai', 'gpt-test', 'standard', 1, 1, 2, 0.5, 10),
               (${agentId}, ${new Date(last.getTime() + 10 * 60_000).toISOString()}::timestamptz, 'openai', 'gpt-test', 'standard', 1, 1, 2, 0.5, 10)`);
      await recomputeHours({ hours: [lastHour, last], agentIds: [agentId] });
      const rows = await queryClient<{ hour_start: Date }[]>`
        SELECT hour_start FROM analytics_hourly_calls WHERE agent_id = ${agentId} ORDER BY hour_start`;
      expect(rows.map((r) => new Date(r.hour_start).getTime())).toEqual([lastHour.getTime(), last.getTime()]);
      for (const table of tables) {
        const names = await children(table);
        expect(names).toEqual(expect.arrayContaining([monthPartitionName(table, first), monthPartitionName(table, last)]));
      }
    } finally {
      for (const table of tables) await db.execute(sql.raw(`DELETE FROM ${table} WHERE agent_id = '${agentId}'`));
      await db.execute(sql`DELETE FROM ai_logs WHERE agent_id = ${agentId}`);
      await db.execute(sql`DELETE FROM agent_identities WHERE id = ${agentId}`);
      for (const table of tables) await dropPartitionsBefore(table, month(-58));
    }
  });

  it.skipIf(!DB_AVAILABLE)("recording tool calls creates the partition of a month that has none", async () => {
    const marker = `itest-parts-${randomUUID()}`;
    const calledAt = month(-60).getTime() + 5 * 86_400_000;
    const steps = [{
      index: 0, stepType: "initial", text: "", finishReason: "stop", durationMs: 1,
      toolCalls: [{ toolCallId: "p1", toolName: "crm:find", args: {}, startedAt: new Date(calledAt).toISOString(), durationMs: 5 }],
      toolResults: [{ toolCallId: "p1", result: { ok: true } }],
    }];
    const [org] = await queryClient<{ id: string }[]>`INSERT INTO organizations (slug, name, is_default) VALUES (${marker}, 'p', false) RETURNING id`;
    const [ws] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${marker}, 'p', false) RETURNING id`;
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${marker}, 'p', ${ws!.id})`;
    try {
      await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${marker}, ${marker})`;
      const [msg] = await queryClient<{ id: string }[]>`
        INSERT INTO conversation_messages (conversation_id, role, content, steps, created_at)
        VALUES (${marker}, 'assistant', 'x', ${JSON.stringify(steps)}::jsonb, ${new Date(calledAt).toISOString()}::timestamptz) RETURNING id`;
      expect(await recordToolCallEvents([msg!.id])).toBe(1);
      expect(await children("tool_call_events")).toContain(monthPartitionName("tool_call_events", month(-60)));
    } finally {
      await queryClient`DELETE FROM tool_call_events WHERE conversation_id = ${marker}`;
      await queryClient`DELETE FROM conversation_messages WHERE conversation_id = ${marker}`;
      await queryClient`DELETE FROM conversations WHERE conversation_id = ${marker}`;
      await queryClient`DELETE FROM instances WHERE slug = ${marker}`;
      await queryClient`DELETE FROM agent_identities WHERE slug = ${marker}`;
      await queryClient`DELETE FROM freed_agent_slugs WHERE slug = ${marker}`;
      await queryClient`DELETE FROM workspaces WHERE slug = ${marker}`;
      await queryClient`DELETE FROM organizations WHERE slug = ${marker}`;
      await dropPartitionsBefore("tool_call_events", month(-59));
    }
  });
});
