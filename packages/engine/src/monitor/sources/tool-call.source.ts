// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { analyticsDb } from "../../database/client.js";
import { asRows, historyAgentJoin } from "../../utils/query-helpers.js";
import { Permission } from "../../authz/permissions.js";
import { buildOrgScopedAgentFilterFragment } from "../../authz/scope-filter.js";
import { likePattern, pageFrom, rowFilters, timeText } from "../monitor.sql.js";
import { isUuid } from "../../utils/uuid.js";
import type { MonitorDetail, MonitorItem, MonitorSource, MonitorSourceQuery } from "../monitor.types.js";

/** One audited tool call (`tool_audit_logs`), read under `audit_log:read` like `/api/audit-logs`. */

interface Row {
  id: string;
  slug: string;
  agent_name: string;
  conversation_id: string | null;
  tool_name: string;
  action: string;
  success: boolean;
  duration_ms: number | null;
  error: string | null;
  details: Record<string, unknown> | null;
  output: string | null;
  ts: string;
}

const COLUMNS = sql`id, identity.slug, identity.agent_name, conversation_id, tool_name, action, success, duration_ms, error, details, output`;

function toItem(r: Row): MonitorItem {
  return {
    id: r.id,
    type: "tool_call",
    group: "agents",
    time: r.ts,
    agent: { slug: r.slug, name: r.agent_name },
    conversationId: r.conversation_id,
    summary: `${r.tool_name}: ${r.action}`,
    outcome: r.success ? "ok" : "error",
    durationMs: r.duration_ms,
  };
}

export const toolCallSource: MonitorSource = {
  type: "tool_call",
  group: "agents",
  permission: Permission.AUDIT_LOG_READ,
  retentionDays: (telemetry) => telemetry,

  async list(q: MonitorSourceQuery) {
    const narrowing = rowFilters(
      q,
      { time: "created_at", id: "id" },
      (o) => (o === "ok" ? sql`success` : o === "error" ? sql`not success` : null),
    );
    const search = q.search
      ? sql`and (tool_name ilike ${likePattern(q.search)} or action ilike ${likePattern(q.search)} or error ilike ${likePattern(q.search)})`
      : sql``;
    const from = await pageFrom(
      q,
      { table: "tool_audit_logs", time: "created_at", timeIndexed: "desc", agent: "agent_id", join: historyAgentJoin },
      sql`${narrowing} ${search}`,
    );
    const rows = asRows<Row>(
      await analyticsDb.execute(sql`
        select ${COLUMNS}, ${timeText("created_at")} as ts
        ${from}
        order by created_at desc, id desc
        limit ${q.limit}
      `),
    );
    return rows.map(toItem);
  },

  async detail(id, scope): Promise<MonitorDetail | null> {
    if (!isUuid(id)) return null;
    const rows = asRows<Row>(
      await analyticsDb.execute(sql`
        select ${COLUMNS}, ${timeText("created_at")} as ts
        from tool_audit_logs ${historyAgentJoin}
        where id = ${id}::uuid ${buildOrgScopedAgentFilterFragment(scope, "agent_id")}
      `),
    );
    const r = rows[0];
    if (!r) return null;
    return {
      ...toItem(r),
      error: r.error,
      sections: [
        { key: "arguments", kind: "json", value: r.details ?? {} },
        ...(r.output ? [{ key: "output", kind: "text" as const, value: r.output }] : []),
      ],
    };
  },
};
