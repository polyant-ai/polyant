// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db, type DbExecutor } from "../database/client.js";

/** The tables declared `PARTITION BY RANGE` on a time column, one partition per UTC month. */
export const PARTITIONED_TABLES = [
  "analytics_hourly_turns",
  "analytics_hourly_calls",
  "analytics_hourly_channels",
  "analytics_hourly_tools",
  "tool_call_events",
] as const;

export type PartitionedTable = (typeof PARTITIONED_TABLES)[number];

/** How many whole UTC months of the hourly rollup tables are kept (their partitions older than this are dropped). */
export const ROLLUP_HORIZON_MONTHS = 25;

const LOCK_TIMEOUT_MS = 5000;

function assertTable(table: string): asserts table is PartitionedTable {
  if (!(PARTITIONED_TABLES as readonly string[]).includes(table)) {
    throw new Error(`Not a partitioned analytics table: ${table}`);
  }
}

/** The UTC month containing `d`, at its first instant. */
function monthStartUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function nextMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/** `<table>_pYYYYMM` for the UTC month containing `monthStart`. */
export function monthPartitionName(table: PartitionedTable, monthStart: Date): string {
  assertTable(table);
  const m = monthStartUtc(monthStart);
  return `${table}_p${m.getUTCFullYear()}${String(m.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Create the monthly partitions of `table` from the month of `fromMonth` through
 * the month of `toMonth`, both inclusive. Idempotent. Returns the partition names.
 */
export async function ensureMonthlyPartitions(
  table: PartitionedTable,
  fromMonth: Date,
  toMonth: Date,
  executor: DbExecutor = db,
): Promise<string[]> {
  assertTable(table);
  const names: string[] = [];
  const last = monthStartUtc(toMonth);
  const run = async (tx: DbExecutor) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`));
    for (let m = monthStartUtc(fromMonth); m <= last; m = nextMonth(m)) {
      const name = monthPartitionName(table, m);
      await tx.execute(sql.raw(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "${table}" ` +
        `FOR VALUES FROM ('${m.toISOString()}') TO ('${nextMonth(m).toISOString()}')`,
      ));
      names.push(name);
    }
  };
  if (executor === db) await withPartitionsLock(run);
  else await run(executor);
  return names;
}

/**
 * `ensureMonthlyPartitions` for several tables, serialised across processes: two
 * callers creating the same missing partition at once would otherwise race in
 * the catalog (`CREATE TABLE IF NOT EXISTS` is not atomic against itself).
 */
export async function ensurePartitionsSerialized(
  tables: readonly PartitionedTable[],
  fromMonth: Date,
  toMonth: Date,
): Promise<void> {
  await withPartitionsLock(async (tx) => {
    for (const table of tables) await ensureMonthlyPartitions(table, fromMonth, toMonth, tx);
  });
}

/**
 * Run `fn` in a transaction holding the cross-process partition lock, so that
 * creating and dropping partitions never interleave (they take conflicting
 * catalog locks on the parents and deadlock otherwise).
 */
export async function withPartitionsLock<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('analytics-partitions-ensure'))`);
    return fn(tx);
  });
}

/**
 * Detach and drop every partition of `table` whose range ends at or before
 * `cutoffMonth` (first instant of the month the data is kept from). Returns the
 * dropped partition names.
 */
export async function dropPartitionsBefore(
  table: PartitionedTable,
  cutoffMonth: Date,
  executor: DbExecutor = db,
): Promise<string[]> {
  assertTable(table);
  const cutoff = monthStartUtc(cutoffMonth);
  const dropped: string[] = [];
  const run = async (tx: DbExecutor) => {
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`));
    const children = (await tx.execute(sql`
      SELECT c.relname AS name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = ${table}::regclass
    `)) as unknown as Array<{ name: string }>;
    const prefix = `${table}_p`;
    for (const { name } of children) {
      const match = new RegExp(`^${prefix}(\\d{4})(\\d{2})$`).exec(name);
      if (!match) continue;
      const end = Date.UTC(Number(match[1]), Number(match[2]), 1);
      if (end > cutoff.getTime()) continue;
      await tx.execute(sql.raw(`ALTER TABLE "${table}" DETACH PARTITION "${name}"`));
      await tx.execute(sql.raw(`DROP TABLE "${name}"`));
      dropped.push(name);
    }
  };
  if (executor === db) await withPartitionsLock(run);
  else await run(executor);
  return dropped.sort();
}
