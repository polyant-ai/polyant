// SPDX-License-Identifier: AGPL-3.0-or-later

import { expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";
import { allTables } from "./per-agent-tables.js";

// These operational tables are explicitly purged by deleteInstance or cascade
// through their parent. A new slug key needs the same lifecycle review.
const purged = new Set([
  "conversations", "conversation_state", "principal_secrets", "memories",
  "knowledge_documents", "knowledge_chunks", "scheduled_tasks", "scheduled_task_runs",
  "oauth_states", "a2a_tasks",
  // The agent's own prompt and tools, kept once for its exchanges; cascades with the identity.
  "model_exchange_blobs",
]);

// A bare slug may also name a catalog item, a tenant or the identity itself.
const otherSlugs = new Set([
  "skills", "organizations", "workspaces", "instance_mcp_servers",
  "instances", "agent_identities", "freed_agent_slugs",
]);

// The calls rollup mirrors ai_logs, so it holds unowned calls under a NULL agent.
const optionalOwners = new Set(["ai_logs", "model_exchanges", "analytics_hourly_calls"]);

it("history references durable identities without cascading and only model calls can lack an agent", async () => {
  const tables = [...(await allTables()).values()].map(getTableConfig);
  const history = tables.filter((table) =>
    !purged.has(table.name) && table.columns.some((column) =>
      column.name === "agent_id" || (column.name === "slug" && !otherSlugs.has(table.name)) ||
      (/^(agent|assistant|instance)_(slug|id)$/.test(column.name) && column.getSQLType() !== "uuid"),
    ),
  );
  expect(history.map((table) => table.name)).toEqual(expect.arrayContaining([
    ...optionalOwners, "pipeline_traces", "tool_audit_logs", "hook_executions",
  ]));
  for (const table of history) {
    const keys = table.columns.filter((c) => c.name === "slug" || /^(agent|assistant|instance)_(slug|id)$/.test(c.name));
    expect.soft(keys.map((c) => [c.name, c.getSQLType(), c.notNull]), table.name)
      .toEqual([["agent_id", "uuid", !optionalOwners.has(table.name)]]);
    const fk = table.foreignKeys.find((key) => key.reference().columns[0]?.name === "agent_id");
    expect.soft(fk && getTableConfig(fk.reference().foreignTable).name, table.name).toBe("agent_identities");
    expect.soft(fk?.onDelete, table.name).toBe("no action");
  }
});
