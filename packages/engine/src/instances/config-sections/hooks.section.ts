// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceHooks } from "../../hooks/hooks.schema.js";
import type { HookActionConfig, HookActionType } from "../../hooks/hook-types.js";
import { hookInvalidWarning, importHooks } from "../hooks.import.js";
import { exportHookSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed, matchByKey } from "./natural-key.js";
import type { ImportWarning } from "../import.types.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportHookSchema);
type Hooks = z.infer<typeof schema>;
type Hook = Hooks[number];

const functionOf = (h: { actionConfig: unknown }) => {
  const name = (h.actionConfig as Record<string, unknown> | null)?.functionName;
  return typeof name === "string" ? name : "";
};

/** Natural key: the event and the function the hook runs on it. */
const keyOf = (h: { event: string; actionConfig: unknown }) => `${h.event}:${functionOf(h)}`;

function compareHooks(a: Hook, b: Hook): number {
  return byCodeUnit(a.event, b.event) || a.position - b.position || byCodeUnit(functionOf(a), functionOf(b)) || a.timeoutMs - b.timeoutMs;
}

/**
 * The agent's lifecycle hooks. Natural key: event and function name; the same
 * function on the same event twice is paired in order of position.
 */
export const hooksSection: AgentConfigSection<Hooks> = {
  name: "hooks",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx.select().from(instanceHooks).where(eq(instanceHooks.instanceId, agent.id));
    return rows
      .map((h) => ({
        event: h.event,
        actionType: h.actionType,
        actionConfig: h.actionConfig as unknown as Record<string, unknown>,
        enabled: h.enabled,
        position: h.position,
        timeoutMs: h.timeoutMs,
      }))
      .sort(compareHooks);
  },

  async apply(agent, data, tx) {
    const warnings: ImportWarning[] = [];
    const valid: Hooks = [];
    for (const hook of data) {
      const invalid = hookInvalidWarning(hook);
      if (invalid) warnings.push(invalid);
      else valid.push(hook);
    }

    const current = await tx.select().from(instanceHooks).where(eq(instanceHooks.instanceId, agent.id));
    current.sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
    const { pairs, added, removed } = matchByKey(current, [...valid].sort(compareHooks), keyOf, keyOf);

    if (removed.length > 0) await tx.delete(instanceHooks).where(inArray(instanceHooks.id, removed.map((h) => h.id)));
    for (const { existing, wanted } of pairs) {
      await tx
        .update(instanceHooks)
        .set({
          actionType: wanted.actionType as HookActionType,
          actionConfig: wanted.actionConfig as unknown as HookActionConfig,
          enabled: wanted.enabled,
          position: wanted.position,
          timeoutMs: wanted.timeoutMs,
          updatedAt: new Date(),
        })
        .where(eq(instanceHooks.id, existing.id));
    }
    warnings.push(...(await importHooks(tx, agent.id, added)));
    return warnings;
  },

  diff(before, after) {
    return diffKeyed(before, after, keyOf);
  },
};
