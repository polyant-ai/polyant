// SPDX-License-Identifier: AGPL-3.0-or-later

import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { eventDefinitions, eventSources } from "../../webhooks/webhooks.schema.js";
import { importEventSources } from "../event-sources.import.js";
import { exportEventDefinitionSchema, exportEventSourceSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed, matchByKey, underPath } from "./natural-key.js";
import type { ImportWarning, TxClient } from "../import.types.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportEventSourceSchema);
type EventSources = z.infer<typeof schema>;
type Definition = z.infer<typeof exportEventDefinitionSchema>;

const byName = (a: { name: string }, b: { name: string }) => byCodeUnit(a.name, b.name);
const nameOf = (e: { name: string }) => e.name;

function definitionFields(def: Definition) {
  return {
    name: def.name,
    matchingPrompt: def.matchingPrompt,
    interpretationPrompt: def.interpretationPrompt,
    action: def.action,
    contextPrompt: def.contextPrompt,
    outboundChannel: def.outboundChannel,
    outboundTarget: def.outboundTarget,
    enabled: def.enabled,
  };
}

/** Make one existing source's definitions equal `wanted`, matched by name. */
async function applyDefinitions(tx: TxClient, sourceId: string, wanted: readonly Definition[]): Promise<void> {
  const current = await tx
    .select({ id: eventDefinitions.id, name: eventDefinitions.name })
    .from(eventDefinitions)
    .where(eq(eventDefinitions.eventSourceId, sourceId))
    .orderBy(asc(eventDefinitions.createdAt));
  const { pairs, added, removed } = matchByKey(current, wanted, nameOf, nameOf);
  if (removed.length > 0) await tx.delete(eventDefinitions).where(inArray(eventDefinitions.id, removed.map((d) => d.id)));
  for (const { existing, wanted: def } of pairs) {
    await tx
      .update(eventDefinitions)
      .set({ ...definitionFields(def), updatedAt: new Date() })
      .where(eq(eventDefinitions.id, existing.id));
  }
  for (const def of added) {
    await tx.insert(eventDefinitions).values({ eventSourceId: sourceId, ...definitionFields(def) });
  }
}

/**
 * The agent's webhook event sources and the event definitions under each.
 * Natural key: the source's name, then the definition's name within it.
 *
 * A source's credentials and its webhook token (the secret in its URL) never
 * leave the deployment. Applying the section keeps both on a source the agent
 * already has; a new source gets a fresh token and stays disabled until someone
 * configures it.
 */
export const eventSourcesSection: AgentConfigSection<EventSources> = {
  name: "eventSources",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const sources = await tx
      .select({ id: eventSources.id, name: eventSources.name, sourceType: eventSources.sourceType, enabled: eventSources.enabled })
      .from(eventSources)
      .where(eq(eventSources.instanceId, agent.id));
    const definitions =
      sources.length === 0
        ? []
        : await tx.select().from(eventDefinitions).where(inArray(eventDefinitions.eventSourceId, sources.map((s) => s.id)));
    return sources
      .map((s) => ({
        name: s.name,
        sourceType: s.sourceType,
        enabled: s.enabled,
        definitions: definitions
          .filter((d) => d.eventSourceId === s.id)
          .map(definitionFields)
          .sort((a, b) => byName(a, b) || byCodeUnit(a.matchingPrompt, b.matchingPrompt)),
      }))
      .sort((a, b) => byName(a, b) || byCodeUnit(a.sourceType, b.sourceType));
  },

  async apply(agent, data, tx) {
    const current = await tx
      .select({ id: eventSources.id, name: eventSources.name, sourceType: eventSources.sourceType, config: eventSources.config })
      .from(eventSources)
      .where(eq(eventSources.instanceId, agent.id))
      .orderBy(asc(eventSources.createdAt));
    const { pairs, added, removed } = matchByKey(current, data, nameOf, nameOf);
    const warnings: ImportWarning[] = [];

    if (removed.length > 0) await tx.delete(eventSources).where(inArray(eventSources.id, removed.map((s) => s.id)));
    for (const { existing, wanted } of pairs) {
      // Credentials belong to the source type they were entered for.
      const sameType = existing.sourceType === wanted.sourceType;
      const configured = sameType && existing.config !== "";
      await tx
        .update(eventSources)
        .set({
          sourceType: wanted.sourceType,
          ...(sameType ? {} : { config: "" }),
          enabled: wanted.enabled && configured,
          updatedAt: new Date(),
        })
        .where(eq(eventSources.id, existing.id));
      await applyDefinitions(tx, existing.id, wanted.definitions);
      if (wanted.enabled && !configured) {
        warnings.push({
          type: "event_source_credentials",
          message: `Event source "${wanted.name}" imported without credentials — configure manually`,
        });
      }
    }
    warnings.push(...(await importEventSources(tx, agent.id, added)));
    return warnings;
  },

  diff(before, after) {
    return diffKeyed(before, after, nameOf, {
      definitions: (a, b, prefix) => underPath(diffKeyed(a as Definition[], b as Definition[], nameOf), prefix),
    });
  },
};
