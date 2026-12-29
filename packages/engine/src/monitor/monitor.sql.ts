// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";
import { analyticsDb } from "../database/client.js";
import { historyAgentFilter, liveAgentId } from "../utils/query-helpers.js";
import { newestRowsPerAgent, oneAgent } from "../utils/newest-per-agent.js";
import { buildOrgScopedAgentFilterFragment } from "../authz/scope-filter.js";
import type { MonitorOutcome, MonitorSourceQuery } from "./monitor.types.js";

/**
 * SQL fragments every source shares. A source passes its own column names; they are
 * literals in the source files, never request text, so they go through `sql.identifier`.
 */

/** `to_char` shape that keeps microseconds: a cursor built from milliseconds would skip or repeat rows. */
export function timeText(column: string): SQL {
  return sql`to_char(${sql.identifier(column)} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Escape LIKE wildcards so free text is matched literally. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

type AgentColumn = "instance_id" | "agent_id";

/** Every predicate the sources share, as `AND ...` fragments: the agents of {@link agentFilters}, the rows of {@link rowFilters}. */
export function commonFilters(
  q: MonitorSourceQuery,
  cols: { time: string; id: string; agent: AgentColumn },
  outcomeSql: (outcome: MonitorOutcome) => SQL | null,
): SQL {
  return sql`${agentFilters(q, cols.agent)} ${rowFilters(q, cols, outcomeSql)}`;
}

/** Whose rows are read: the tenant's, or its named agent's. */
function agentFilters(q: MonitorSourceQuery, column: AgentColumn): SQL {
  const tenant = buildOrgScopedAgentFilterFragment(q.scope, column);
  if (!q.agent) return tenant;
  return sql`${tenant} ${column === "agent_id" ? historyAgentFilter(q.agent) : sql`and instance_id = ${q.agent}`}`;
}

/**
 * The `from ... where ...` of a source whose table has an (agent, time) index.
 *
 * A named agent's page is read through that index: from the time alone, an agent quiet
 * since a while is found only past every newer row of the others. `rowFilter` holds the
 * source's {@link rowFilters} and its search.
 */
export async function pageFrom(
  q: MonitorSourceQuery,
  source: { table: string; time: string; timeIndexed: "asc" | "desc"; agent: AgentColumn; join?: SQL },
  rowFilter: SQL,
): Promise<SQL> {
  const join = source.join ?? sql``;
  if (!q.agent) {
    return sql`from ${sql.identifier(source.table)} ${join} where true ${agentFilters(q, source.agent)} ${rowFilter}`;
  }
  const value = source.agent === "agent_id" ? await liveAgentId(analyticsDb, q.agent) : sql`${q.agent}::text`;
  return sql`from ${newestRowsPerAgent({
    table: source.table,
    agentColumn: source.agent,
    timeColumn: source.time,
    timeIndexed: source.timeIndexed,
    agents: oneAgent(source.agent, value, buildOrgScopedAgentFilterFragment(q.scope, source.agent)),
    rowFilter,
    limit: q.limit,
  })} ${join}`;
}

/**
 * What narrows the rows of those agents.
 *
 * `outcomeSql` maps an outcome to the source's own condition, or `null` when the source
 * can never produce it (a source with no `running` state answers a `running` filter with
 * nothing, which the caller sees as an empty list rather than a different list).
 */
export function rowFilters(
  q: MonitorSourceQuery,
  cols: { time: string; id: string },
  outcomeSql: (outcome: MonitorOutcome) => SQL | null,
): SQL {
  const time = sql.identifier(cols.time);
  const id = sql.identifier(cols.id);
  const parts: SQL[] = [];
  if (q.outcome) {
    const condition = outcomeSql(q.outcome);
    parts.push(condition ? sql`and ${condition}` : sql`and false`);
  }
  if (q.from) parts.push(sql`and ${time} >= ${q.from.toISOString()}::timestamptz`);
  if (q.to) parts.push(sql`and ${time} <= ${q.to.toISOString()}::timestamptz`);
  if (q.before) {
    parts.push(sql`and (${time}, ${id}) < (${q.before.time}::timestamptz, ${q.before.id}::uuid)`);
  }
  return sql.join(parts, sql` `);
}
