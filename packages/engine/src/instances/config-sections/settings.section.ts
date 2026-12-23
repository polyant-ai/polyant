// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, sql } from "drizzle-orm";
import { instances } from "../schema.js";
import { UPDATABLE_INSTANCE_KEYS } from "../instance-fields.js";
import { readSttSetting } from "../config-resolver.js";
import { normalizeFieldMapping } from "../../conversations/field-mapping.js";
import { agentSettingsSchema, type AgentSettings } from "../export.schema.js";
import { diffRecord } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

/**
 * Every writable column the settings section writes: all of them but the name,
 * which is identity and travels in the bundle header, and the embedder.
 *
 * The embedder is set only when an agent is created (no vectors to lose).
 * Switching an existing agent's embedder wipes every memory and knowledge
 * vector, which is gated behind `confirmWipe` on `PATCH /api/instances/:slug`
 * and out of scope for applying a section. A diff still reports it.
 */
const APPLIED_KEYS = UPDATABLE_INSTANCE_KEYS.filter(
  (key): key is Exclude<(typeof UPDATABLE_INSTANCE_KEYS)[number], "name" | "embeddingProvider"> =>
    key !== "name" && key !== "embeddingProvider",
);

/**
 * The columns `apply` writes, from settings data. An optional field absent from
 * an older bundle is `undefined`, which leaves the column out of the statement:
 * the agent keeps its own value.
 */
export function settingsColumns(data: AgentSettings) {
  const fields = Object.fromEntries(APPLIED_KEYS.map((key) => [key, data[key]])) as Pick<
    AgentSettings,
    (typeof APPLIED_KEYS)[number]
  >;
  return { ...fields, icon: data.icon ?? null };
}

export const settingsSection: AgentConfigSection<AgentSettings> = {
  name: "settings",
  version: 1,
  schema: agentSettingsSchema,
  upgrades: {},

  async export(agent, tx) {
    const [row] = await tx.select().from(instances).where(eq(instances.id, agent.id)).limit(1);
    if (!row) throw new Error(`Agent "${agent.slug}" not found`);
    return {
      description: row.description,
      status: row.status,
      provider: row.provider,
      model: row.model,
      memoryEnabled: row.memoryEnabled,
      knowledgeEnabled: row.knowledgeEnabled,
      langsmithEnabled: row.langsmithEnabled,
      authEnabled: row.authEnabled,
      icon: row.icon ?? null,
      langsmithProject: row.langsmithProject,
      thinkingEnabled: row.thinkingEnabled,
      thinkingLevel: row.thinkingLevel,
      temperature: row.temperature,
      fastMode: row.fastMode,
      stateInPromptEnabled: row.stateInPromptEnabled,
      datetimeInjectionEnabled: row.datetimeInjectionEnabled,
      datetimeTimezone: row.datetimeTimezone,
      datetimeLocale: row.datetimeLocale,
      dedupSimilarityThreshold: row.dedupSimilarityThreshold,
      messageSoftDebounceMs: row.messageSoftDebounceMs,
      messageTypingDelayMs: row.messageTypingDelayMs,
      messageMaxRestarts: row.messageMaxRestarts,
      cacheEnabled: row.cacheEnabled,
      cacheTtl: row.cacheTtl === "5m" ? "5m" : "1h",
      cacheUserTurn: row.cacheUserTurn,
      intermediateText: row.intermediateText ?? null,
      a2aEnabled: row.a2aEnabled,
      toolResultsInHistoryEnabled: row.toolResultsInHistoryEnabled,
      toolHistoryReplay: row.toolHistoryReplay === "exact" ? "exact" : "compact",
      debugEnabled: row.debugEnabled,
      attachmentStorageEnabled: row.attachmentStorageEnabled,
      sttProvider: readSttSetting(row.sttProvider),
      embeddingProvider: row.embeddingProvider,
      embeddingDim: row.embeddingDim,
      optoutEnabled: row.optoutEnabled,
      optoutStopKeywords: row.optoutStopKeywords,
      optoutResumeKeywords: row.optoutResumeKeywords,
      optoutClosingMessage: row.optoutClosingMessage,
      optoutResumeMessage: row.optoutResumeMessage,
      optoutInjectPromptHint: row.optoutInjectPromptHint,
      webContextFieldMapping: row.webContextFieldMapping,
    };
  },

  async apply(agent, data, tx) {
    // A bundle is operator input like a PATCH body: a context field mapping the
    // PATCH would refuse fails the whole import, inside its transaction.
    const webContextFieldMapping = normalizeFieldMapping(data.webContextFieldMapping, "webContextFieldMapping");
    await tx
      .update(instances)
      .set({ ...settingsColumns(data), webContextFieldMapping, updatedAt: sql`now()` })
      .where(eq(instances.id, agent.id));
    return [];
  },

  diff(before, after) {
    return diffRecord(before, after);
  },
};
