// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The partitioned rollup tables: the migration creates the parents and the
 * current month through +3, `ensureMonthlyPartitions` is idempotent,
 * `dropPartitionsBefore` removes only old months, and a row for a month without
 * a partition is refused (23514) until one exists. Self-skips without a database.
 */

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { db } from "../database/client.js";
import {
  PARTITIONED_TABLES, dropPartitionsBefore, ensureMonthlyPartitions, monthPartitionName,
} from "./partitions.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();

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
});
