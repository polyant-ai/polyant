// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { normalizeFieldMapping } from "../conversations/field-mapping.js";
import { INTERMEDIATE_TEXT_POLICIES } from "../ai-gateway/intermediate-text.js";
import { LANGSMITH_REGIONS } from "../ai-gateway/langsmith-regions.js";
import { modelIdSchema } from "../ai-gateway/model-id.js";
import { INSTANCE_STT_SETTINGS } from "../stt-gateway/types.js";
import { TOOL_HISTORY_REPLAY_MODES } from "../conversations/tool-history.js";
import { CACHE_TTLS } from "../ai-gateway/types.js";
import { isKnownTimeZone, isValidLocale } from "./agent-settings.js";
import type { ReasoningLevel } from "../ai-gateway/model-catalog.js";

const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningLevel[];

const nonBlank = (what: string) =>
  z.string().refine((v) => v.trim() !== "", `must be a non-empty ${what}, or null to use the deployment default`);

/** Trimmed, deduplicated case-insensitively, and never empty: a list with no keyword would match nothing. */
const keywordList = z
  .array(z.string())
  .transform((keywords) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of keywords) {
      const trimmed = raw.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || seen.has(lower)) continue;
      seen.add(lower);
      out.push(trimmed);
    }
    return out;
  })
  .refine((keywords) => keywords.length > 0, "must contain at least one non-empty keyword");

/**
 * What each agent setting accepts, defined once: the `PATCH` body and the agent
 * import both take their fields from here, so an import cannot store a value the
 * panel would refuse. Every setting is required here; each reader decides what
 * leaving it out means. Enums come from the constants the runtime reads, so what
 * is accepted here is what runs.
 *
 * A key added here is writable, exported and ANSWERED BY THE API to anyone who
 * can read the agent (`instance-fields.ts`): never a secret or an internal column.
 */
export const instanceSettingsSchema = z.object({
  name: z.string().min(1).max(255).refine((name) => name.trim() !== "", "must not be blank"),
  description: z.string().nullable(),
  status: z.string().min(1).max(20),
  provider: z.string().nullable(),
  model: modelIdSchema.nullable(),
  /** Checked against the embedder registry by the caller: an embedder can be registered at boot. */
  embeddingProvider: z.string().min(1).max(20),
  /** Checked against what the embedder can emit by the caller. On an existing agent, changing it wipes data. */
  embeddingDim: z.number().int().positive(),
  memoryEnabled: z.boolean(),
  knowledgeEnabled: z.boolean(),
  langsmithEnabled: z.boolean(),
  langsmithProject: z.string().nullable(),
  langsmithRegion: z.enum(LANGSMITH_REGIONS),
  langsmithWorkspaceId: z.string().uuid().nullable(),
  authEnabled: z.boolean(),
  thinkingEnabled: z.boolean(),
  /** The full effort union: the gateway clamps it to the chosen model's levels at call time. */
  thinkingLevel: z.enum(REASONING_LEVELS),
  temperature: z.number().nullable(),
  fastMode: z.boolean(),
  stateInPromptEnabled: z.boolean(),
  datetimeInjectionEnabled: z.boolean(),
  datetimeTimezone: nonBlank("IANA time zone name")
    .refine(isKnownTimeZone, "is not a known IANA time zone")
    .nullable(),
  datetimeLocale: nonBlank("BCP 47 locale")
    .refine(isValidLocale, "is not a valid BCP 47 locale")
    .nullable(),
  dedupSimilarityThreshold: z.number().min(0).max(1).nullable(),
  // Zero is legitimate for all three: no debounce, no typing delay, no restart.
  messageSoftDebounceMs: z.number().int().min(0).nullable(),
  messageTypingDelayMs: z.number().int().min(0).nullable(),
  messageMaxRestarts: z.number().int().min(0).nullable(),
  cacheEnabled: z.boolean(),
  cacheTtl: z.enum(CACHE_TTLS),
  cacheUserTurn: z.boolean(),
  intermediateText: z.enum(INTERMEDIATE_TEXT_POLICIES).nullable(),
  a2aEnabled: z.boolean(),
  toolResultsInHistoryEnabled: z.boolean(),
  toolHistoryReplay: z.enum(TOOL_HISTORY_REPLAY_MODES),
  debugEnabled: z.boolean(),
  attachmentStorageEnabled: z.boolean(),
  sttProvider: z.enum(INSTANCE_STT_SETTINGS),
  optoutEnabled: z.boolean(),
  optoutStopKeywords: keywordList,
  optoutResumeKeywords: keywordList,
  optoutClosingMessage: z.string().nullable(),
  optoutResumeMessage: z.string().nullable(),
  optoutInjectPromptHint: z.boolean(),
  webContextFieldMapping: z.unknown().transform((value, ctx) => {
    try {
      return normalizeFieldMapping(value, "webContextFieldMapping");
    } catch (err) {
      ctx.addIssue({ code: "custom", message: (err as Error).message });
      return z.NEVER;
    }
  }),
});
