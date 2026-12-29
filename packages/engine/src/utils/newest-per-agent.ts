// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";

/**
 * Each agent's newest `limit` rows of a history table, to select from in place of
 * the table: they hold every row of a page of that depth, newest first by (time, id).
 *
 * A page ordered by time can make Postgres walk the whole table backwards, and for an
 * agent that has been quiet that is every newer row of the others. Here each agent
 * costs one descent of its own (agent, time) index.
 *
 * The agent is matched with BETWEEN and leads the order so that the index on time
 * alone cannot serve it: with `=` Postgres drops the constant from the order, and
 * walks that index whenever it expects the agent's rows to be spread evenly in time.
 */
export function newestRowsPerAgent(opts: {
  /** The table, which must have an `id`. The result carries its name, so qualified columns still resolve. */
  table: string;
  agentColumn: string;
  timeColumn: string;
  /** How the (agent, time) index stores the time: the agent has to be ordered so that the index can be followed. */
  timeIndexed: "asc" | "desc";
  /**
   * A `SELECT` of the `agentColumn` values to read, already limited to what the caller may see.
   * A value written in it (see {@link oneAgent}) lets Postgres size that agent's rows.
   */
  agents: SQL;
  /** Every other condition of the page, as `AND ...` fragments. */
  rowFilter: SQL;
  limit: number;
}): SQL {
  const table = sql.identifier(opts.table);
  const agent = sql.identifier(opts.agentColumn);
  const agentOrder = opts.timeIndexed === "desc" ? sql`ASC` : sql`DESC`;
  return sql`(
    SELECT newest.* FROM (${opts.agents}) known(agent_key)
    CROSS JOIN LATERAL (
      SELECT * FROM ${table}
      WHERE ${agent} BETWEEN known.agent_key AND known.agent_key ${opts.rowFilter}
      ORDER BY ${agent} ${agentOrder}, ${sql.identifier(opts.timeColumn)} DESC, id DESC
      LIMIT ${opts.limit}
    ) newest
  ) ${table}`;
}

/** The `agents` of {@link newestRowsPerAgent} for one known agent, when `agentFilter` (`AND ...`) lets it through. */
export function oneAgent(agentColumn: string, value: SQL, agentFilter: SQL): SQL {
  const agent = sql.identifier(agentColumn);
  return sql`SELECT ${agent} FROM (VALUES (${value})) named(${agent}) WHERE true ${agentFilter}`;
}
