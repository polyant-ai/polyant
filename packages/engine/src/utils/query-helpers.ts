// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";

// ── Shared query helpers ────────────────────────────────────────────
// Extracted from analytics.store and latency.store to eliminate duplication.

export interface DateRange {
  from: Date;
  to: Date;
}

/** The window of the same length that ends where `range` starts, for trend comparisons. */
export function previousRange(range: DateRange): DateRange {
  const durationMs = range.to.getTime() - range.from.getTime();
  return { from: new Date(range.from.getTime() - durationMs), to: new Date(range.from.getTime()) };
}

const HOUR_MS = 3_600_000;

/**
 * The window the hourly rollups answer for `range`, as a half-open `[from, to)`
 * of whole UTC hours: `from` snaps DOWN to the start of its hour; `to` stays
 * as it is when it already sits on an hour boundary (an exclusive end) and
 * snaps UP to the next boundary otherwise, so a request ending at 10:20 reads
 * the 10:00 hour whole and one ending at 10:00 stops before it. A rollup row
 * holds a whole hour and cannot be cut, so every figure read from them covers
 * these edges. Its `previousRange` is the same length immediately before,
 * ending where the snapped window starts, so the two never overlap.
 */
export function snapToHours(range: DateRange): DateRange {
  return {
    from: new Date(Math.floor(range.from.getTime() / HOUR_MS) * HOUR_MS),
    to: new Date(Math.ceil(range.to.getTime() / HOUR_MS) * HOUR_MS),
  };
}

/** Convert Date to ISO string for postgres driver (which rejects Date objects in raw sql) */
export function toISO(d: Date): string {
  return d.toISOString();
}

/** Cast raw execute() result to a typed array */
export function asRows<T>(result: unknown): T[] {
  return result as T[];
}

/**
 * Percentage change between two values, or `null` when the previous value is 0:
 * there is nothing to compare against, and the old "+100%" for any growth from
 * nothing read as a measured doubling.
 */
export function pctChange(current: number, previous: number): number | null {
  return previous === 0 ? null : ((current - previous) / previous) * 100;
}

/**
 * Allowlist of column expressions accepted by instanceFilter().
 * Only literals that appear in the actual query callers are permitted;
 * any other value throws to prevent SQL injection via sql.raw().
 */
const ALLOWED_INSTANCE_COLUMNS = new Set([
  "instance_id",
  "c.instance_id",
]);

/**
 * Build an optional `AND <column> = <value>` SQL fragment.
 * @param instanceId - when undefined the fragment is empty (no filter)
 * @param columnName - defaults to `"instance_id"`
 */
export function instanceFilter(instanceId?: string, columnName = "instance_id") {
  if (!ALLOWED_INSTANCE_COLUMNS.has(columnName)) {
    throw new Error(`instanceFilter: column "${columnName}" is not in the allowlist`);
  }
  return instanceId ? sql`AND ${sql.raw(columnName)} = ${instanceId}` : sql``;
}

/** A slug filter always means the live agent, even on an all-tenant read. */
export function historyAgentFilter(slug?: string) {
  return slug === undefined ? sql`` : sql`AND agent_id = (SELECT id FROM instances WHERE slug = ${slug})`;
}

/** Keep id and created_at unambiguous in the history queries. */
export const historyAgentJoin = sql`JOIN (
  SELECT a.id AS agent_id, a.slug, coalesce(i.name, a.slug) AS agent_name
  FROM agent_identities a LEFT JOIN instances i ON i.id = a.id
) identity USING (agent_id)`;
