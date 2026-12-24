// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { instanceSettingsSchema } from "./instance-settings.schema.js";
import type { Instance } from "./store.js";

/** An agent with the one column its reads leave out (see `selectInstanceColumns` in store.ts). */
type WritableInstance = Instance & { icon: string | null };

type AgentSettingKey = keyof typeof instanceSettingsSchema.shape;

const AGENT_SETTING_KEYS = Object.keys(instanceSettingsSchema.shape) as AgentSettingKey[];

/**
 * The columns a caller is allowed to PATCH, and the bundle importer writes
 * (bar `embeddingProvider`): the settings of the schema, and the icon, which has
 * a route of its own. `embeddingDim` is deliberately excluded: it is owned
 * by the embedding-reset pipeline (set when the controller accepts a provider or
 * dimension change, together with the wipe) and must never be set directly, or
 * it desyncs from the actual populated vector column.
 *
 * The runtime whitelist `updateInstance` applies. `instance-fields.test.ts`
 * fails on a column that is neither here nor in its explicit not-updatable set.
 */
export const UPDATABLE_INSTANCE_KEYS = [
  ...AGENT_SETTING_KEYS.filter((key) => key !== "embeddingDim"),
  "icon" as const,
];

/**
 * Fields a caller may PATCH. `embeddingProvider` changes trigger a destructive
 * wipe in the controller; `null` on the six per-agent settings is a real value —
 * it clears the column and hands the agent back to the deployment default.
 */
export type UpdatableInstanceFields = Partial<Pick<WritableInstance, (typeof UPDATABLE_INSTANCE_KEYS)[number]>>;

const setting = instanceSettingsSchema.shape;

/** What the runtime makes of a value stored before its column was validated. */
const closedVocabularies = z.object({
  cacheTtl: setting.cacheTtl.catch("1h"),
  intermediateText: setting.intermediateText.catch(null),
  toolHistoryReplay: setting.toolHistoryReplay.catch("compact"),
  // Off: reading an unknown value as a provider would turn on paid transcription for a typo.
  sttProvider: setting.sttProvider.catch("disabled"),
});

/** An agent's settings as the runtime reads them: what its export carries and the API answers. */
export function agentSettingsOf(agent: Instance) {
  const stored = Object.fromEntries(AGENT_SETTING_KEYS.map((key) => [key, agent[key]])) as Pick<Instance, AgentSettingKey>;
  return { ...stored, ...closedVocabularies.parse(stored) };
}
