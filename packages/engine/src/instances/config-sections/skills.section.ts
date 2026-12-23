// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceSkills } from "../instance-skills.schema.js";
import { skills, skillVersions } from "../../skills/schema.js";
import { importSkillAssignments } from "../skill-assignments.import.js";
import { exportSkillAssignmentSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportSkillAssignmentSchema);
type SkillAssignments = z.infer<typeof schema>;

/**
 * The catalog skills the agent uses, and the version each is pinned to.
 * Natural key: the skill's slug, resolved against this deployment's catalog.
 */
export const skillsSection: AgentConfigSection<SkillAssignments> = {
  name: "skills",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx
      .select({
        skillSlug: skills.slug,
        enabled: instanceSkills.enabled,
        autoLoad: instanceSkills.autoLoad,
        pinnedVersion: skillVersions.version,
      })
      .from(instanceSkills)
      .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
      .innerJoin(skillVersions, eq(instanceSkills.skillVersionId, skillVersions.id))
      .where(eq(instanceSkills.instanceId, agent.id));
    return rows.sort((a, b) => byCodeUnit(a.skillSlug, b.skillSlug));
  },

  async apply(agent, data, tx) {
    const wanted = new Set(data.map((a) => a.skillSlug));
    const current = await tx
      .select({ id: instanceSkills.id, slug: skills.slug })
      .from(instanceSkills)
      .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
      .where(eq(instanceSkills.instanceId, agent.id));
    const stale = current.filter((row) => !wanted.has(row.slug)).map((row) => row.id);
    if (stale.length > 0) {
      await tx.delete(instanceSkills).where(and(eq(instanceSkills.instanceId, agent.id), inArray(instanceSkills.id, stale)));
    }
    return importSkillAssignments(tx, agent.id, data);
  },

  diff(before, after) {
    return diffKeyed(before, after, (a) => a.skillSlug);
  },
};
