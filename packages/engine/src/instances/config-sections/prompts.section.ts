// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";
import { instancePrompts } from "../prompts.schema.js";
import { importPrompts } from "../prompts.import.js";
import { exportPromptSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportPromptSchema);
type Prompts = z.infer<typeof schema>;

/** The agent's prompt sections. Natural key: `sectionKey`. */
export const promptsSection: AgentConfigSection<Prompts> = {
  name: "prompts",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx
      .select({ sectionKey: instancePrompts.sectionKey, title: instancePrompts.title, content: instancePrompts.content })
      .from(instancePrompts)
      .where(eq(instancePrompts.instanceId, agent.id));
    return rows.sort((a, b) => byCodeUnit(a.sectionKey, b.sectionKey));
  },

  async apply(agent, data, tx) {
    const keep = data.map((p) => p.sectionKey);
    await tx
      .delete(instancePrompts)
      .where(
        keep.length > 0
          ? and(eq(instancePrompts.instanceId, agent.id), notInArray(instancePrompts.sectionKey, keep))
          : eq(instancePrompts.instanceId, agent.id),
      );
    await importPrompts(tx, agent.id, data);
    return [];
  },

  diff(before, after) {
    return diffKeyed(before, after, (p) => p.sectionKey);
  },
};
