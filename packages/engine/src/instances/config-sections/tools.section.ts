// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceTools } from "../instance-tools.schema.js";
import { tools } from "../../agents/tools/tools.schema.js";
import { currentToolName } from "../../agents/tools/renamed-tools.js";
import { importManualTools } from "../manual-tools.import.js";
import { byCodeUnit } from "./natural-key.js";
import type { AgentConfigSection, SectionChange } from "./section.js";

const schema = z.array(z.string());
type ManualTools = z.infer<typeof schema>;

/**
 * The tools an operator gave the agent by hand. Natural key: the tool's name.
 * The tools a skill brings are derived, not configured: the import recomputes
 * them once every section is applied.
 */
export const toolsSection: AgentConfigSection<ManualTools> = {
  name: "tools",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx
      .select({ name: tools.name })
      .from(instanceTools)
      .innerJoin(tools, eq(instanceTools.toolId, tools.id))
      .where(and(eq(instanceTools.instanceId, agent.id), eq(instanceTools.source, "manual")));
    return rows.map((r) => r.name).sort(byCodeUnit);
  },

  async apply(agent, data, tx) {
    // A bundle written before a tool moved into a plugin names it by its old name.
    const wanted = new Set(data.map(currentToolName));
    const current = await tx
      .select({ id: instanceTools.id, name: tools.name })
      .from(instanceTools)
      .innerJoin(tools, eq(instanceTools.toolId, tools.id))
      .where(and(eq(instanceTools.instanceId, agent.id), eq(instanceTools.source, "manual")));
    const stale = current.filter((row) => !wanted.has(row.name)).map((row) => row.id);
    if (stale.length > 0) await tx.delete(instanceTools).where(inArray(instanceTools.id, stale));
    return importManualTools(tx, agent.id, data);
  },

  diff(before, after) {
    const was = new Set(before);
    const now = new Set(after);
    const changes: SectionChange[] = [];
    for (const name of [...new Set([...before, ...after])].sort(byCodeUnit)) {
      if (!was.has(name)) changes.push({ op: "added", path: [name], after: name });
      else if (!now.has(name)) changes.push({ op: "removed", path: [name], before: name });
    }
    return changes;
  },
};
