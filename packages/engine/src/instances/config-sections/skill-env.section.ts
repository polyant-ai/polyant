// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceSkillEnv } from "../skill-env.schema.js";
import { importSkillEnv } from "../skill-env.import.js";
import { exportSkillEnvSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportSkillEnvSchema);
type SkillEnv = z.infer<typeof schema>;

const keyOf = (e: { skillSlug: string; key: string }) => `${e.skillSlug}.${e.key}`;

/**
 * Environment variables the agent gives its skills. Natural key: skill slug and
 * variable name.
 *
 * An encrypted variable is a credential: it travels as its name alone, applying
 * the section keeps the value the target already holds, and never deletes one.
 */
export const skillEnvSection: AgentConfigSection<SkillEnv> = {
  name: "skillEnv",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx
      .select({
        skillSlug: instanceSkillEnv.skillSlug,
        key: instanceSkillEnv.key,
        value: instanceSkillEnv.value,
        encrypted: instanceSkillEnv.encrypted,
      })
      .from(instanceSkillEnv)
      .where(eq(instanceSkillEnv.instanceId, agent.id));
    return rows
      .map((r) =>
        r.encrypted
          ? { skillSlug: r.skillSlug, key: r.key, encrypted: true }
          : { skillSlug: r.skillSlug, key: r.key, encrypted: false, value: r.value ?? "" },
      )
      .sort((a, b) => byCodeUnit(keyOf(a), keyOf(b)));
  },

  async apply(agent, data, tx) {
    const current = await tx
      .select({ id: instanceSkillEnv.id, skillSlug: instanceSkillEnv.skillSlug, key: instanceSkillEnv.key, encrypted: instanceSkillEnv.encrypted })
      .from(instanceSkillEnv)
      .where(eq(instanceSkillEnv.instanceId, agent.id));
    const wanted = new Set(data.map(keyOf));
    const stale = current.filter((row) => !row.encrypted && !wanted.has(keyOf(row))).map((row) => row.id);
    if (stale.length > 0) await tx.delete(instanceSkillEnv).where(inArray(instanceSkillEnv.id, stale));

    // An encrypted variable the target already holds stays as it is, and needs no warning.
    const stored = new Set(current.map(keyOf));
    return importSkillEnv(tx, agent.id, data.filter((e) => !(e.encrypted && stored.has(keyOf(e)))));
  },

  diff(before, after) {
    return diffKeyed(before, after, keyOf);
  },
};
