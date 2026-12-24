// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { type DateRange, toISO, asRows, historyAgentJoin, historyAgentFilter, liveAgentId } from "../utils/query-helpers.js";
import { newestRowsPerAgent, oneAgent } from "../utils/newest-per-agent.js";
import { asInstanceSlug, type InstanceSlug } from "../instances/identifiers.js";
import { buildOrgScopedAgentFilterFragment, type TenantScope } from "../authz/scope-filter.js";
import { likePattern } from "../monitor/monitor.sql.js";

export type { DateRange };

// ── Types ──────────────────────────────────────────────────────────

export interface AuditLogRow {
  id: string;
  instanceId: InstanceSlug;
  conversationId: string | null;
  toolName: string;
  action: string;
  details: Record<string, unknown>;
  success: boolean;
  error: string | null;
  durationMs: number | null;
  output: string | null;
  createdAt: string;
}

export interface AuditLogListResult {
  items: AuditLogRow[];
  total: number;
  limit: number;
  offset: number;
}

export interface AuditStatsResult {
  totalEntries: number;
  errorCount: number;
  errorRate: number;
  byTool: Array<{ toolName: string; count: number }>;
  byAction: Array<{ action: string; count: number }>;
}

// ── List (paginated + filtered) ───────────────────────────────────

export async function listAuditLogs(opts: {
  instanceId?: InstanceSlug;
  /** Only the entries one hook run recorded. */
  hookRunId?: string;
  toolName?: string;
  action?: string;
  search?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
  scope: TenantScope;
}): Promise<AuditLogListResult> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const offset = opts.offset ?? 0;

  const instFilt = historyAgentFilter(opts.instanceId);
  // Cross-org gate: aggregate audit lists stay scoped to the caller-org agents;
  // a foreign-org instanceId param yields zero rows.
  const orgFilt = buildOrgScopedAgentFilterFragment(opts.scope, "agent_id");
  const toolFilt = opts.toolName ? sql`AND tool_name = ${opts.toolName}` : sql``;
  const hookRunFilt = opts.hookRunId ? sql`AND hook_run_id = ${opts.hookRunId}` : sql``;
  const actionFilt = opts.action ? sql`AND action = ${opts.action}` : sql``;
  const pattern = opts.search && likePattern(opts.search);
  const searchFilt = pattern
    ? sql`AND (action ILIKE ${pattern} OR error ILIKE ${pattern} OR details::text ILIKE ${pattern})`
    : sql``;
  const fromFilt = opts.from ? sql`AND created_at >= ${toISO(opts.from)}` : sql``;
  const toFilt = opts.to ? sql`AND created_at <= ${toISO(opts.to)}` : sql``;

  const rowFilt = sql`${toolFilt} ${hookRunFilt} ${actionFilt} ${searchFilt} ${fromFilt} ${toFilt}`;
  const where = sql`WHERE 1=1 ${instFilt} ${orgFilt} ${rowFilt}`;
  // From the time alone, an agent quiet since a while is found only past every newer row of the others.
  const pageFrom = opts.instanceId === undefined ? sql`FROM tool_audit_logs ${historyAgentJoin} ${where}` : sql`FROM ${newestRowsPerAgent({
    table: "tool_audit_logs",
    agentColumn: "agent_id",
    timeColumn: "created_at",
    timeIndexed: "desc",
    agents: oneAgent("agent_id", await liveAgentId(db, opts.instanceId), orgFilt),
    rowFilter: rowFilt,
    limit: limit + offset,
  })} ${historyAgentJoin}`;

  const [countResult, itemsResult] = await Promise.all([
    db.execute(sql`SELECT COUNT(*)::int AS total FROM tool_audit_logs ${where}`),
    db.execute(sql`
      SELECT id, identity.slug AS instance_id, conversation_id, tool_name, action, details, success, error, duration_ms, output, created_at
      ${pageFrom}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  ]);

  const total = asRows<{ total: number }>(countResult)[0]?.total ?? 0;
  const items = asRows<{
    id: string;
    instance_id: string;
    conversation_id: string | null;
    tool_name: string;
    action: string;
    details: Record<string, unknown>;
    success: boolean;
    error: string | null;
    duration_ms: number | null;
    output: string | null;
    created_at: string;
  }>(itemsResult).map((r) => ({
    id: r.id,
    instanceId: asInstanceSlug(r.instance_id),
    conversationId: r.conversation_id,
    toolName: r.tool_name,
    action: r.action,
    details: r.details,
    success: r.success,
    error: r.error,
    durationMs: r.duration_ms,
    output: r.output,
    createdAt: r.created_at,
  }));

  return { items, total, limit, offset };
}

// ── Stats ─────────────────────────────────────────────────────────

export async function getAuditStats(opts: {
  instanceId?: InstanceSlug;
  from?: Date;
  to?: Date;
  scope: TenantScope;
}): Promise<AuditStatsResult> {
  const instFilt = historyAgentFilter(opts.instanceId);
  const orgFilt = buildOrgScopedAgentFilterFragment(opts.scope, "agent_id");
  const fromFilt = opts.from ? sql`AND created_at >= ${toISO(opts.from)}` : sql``;
  const toFilt = opts.to ? sql`AND created_at <= ${toISO(opts.to)}` : sql``;

  const where = sql`WHERE 1=1 ${instFilt} ${orgFilt} ${fromFilt} ${toFilt}`;

  const [overviewResult, byToolResult, byActionResult] = await Promise.all([
    db.execute(sql`
      SELECT
        COUNT(*)::int AS total_entries,
        COUNT(*) FILTER (WHERE success = false)::int AS error_count
      FROM tool_audit_logs
      ${where}
    `),
    db.execute(sql`
      SELECT tool_name, COUNT(*)::int AS count
      FROM tool_audit_logs
      ${where}
      GROUP BY tool_name
      ORDER BY count DESC
      LIMIT 20
    `),
    db.execute(sql`
      SELECT action, COUNT(*)::int AS count
      FROM tool_audit_logs
      ${where}
      GROUP BY action
      ORDER BY count DESC
      LIMIT 20
    `),
  ]);

  const overview = asRows<{ total_entries: number; error_count: number }>(overviewResult)[0] ?? {
    total_entries: 0,
    error_count: 0,
  };
  const totalEntries = overview.total_entries;
  const errorCount = overview.error_count;
  const errorRate = totalEntries > 0 ? errorCount / totalEntries : 0;

  const byTool = asRows<{ tool_name: string; count: number }>(byToolResult).map((r) => ({
    toolName: r.tool_name,
    count: r.count,
  }));

  const byAction = asRows<{ action: string; count: number }>(byActionResult).map((r) => ({
    action: r.action,
    count: r.count,
  }));

  return { totalEntries, errorCount, errorRate, byTool, byAction };
}
