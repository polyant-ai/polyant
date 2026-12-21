// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Export/Import bundle — Zod schemas
// ---------------------------------------------------------------------------

import { z } from "zod";
import { INTERMEDIATE_TEXT_POLICIES } from "../ai-gateway/intermediate-text.js";
import { modelIdSchema } from "../ai-gateway/model-id.js";
import { storedScheduleSchema } from "../scheduled-tasks/schedule-utils.js";
import { INSTANCE_STT_SETTINGS } from "../stt-gateway/types.js";
import { TOOL_HISTORY_REPLAY_MODES } from "../conversations/tool-history.js";

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

export const exportPromptSchema = z.object({
  sectionKey: z.string(),
  title: z.string(),
  content: z.string(),
});

export const exportSkillAssignmentSchema = z.object({
  skillSlug: z.string(),
  enabled: z.boolean(),
  autoLoad: z.boolean(),
  pinnedVersion: z.string(),
});

export const exportSecretSchema = z.object({
  key: z.string(),
  configured: z.boolean(),
  // Only present for a key a tool or hook declares `sensitive: false` — a base
  // URL, a `select` choice. A credential travels as its key alone.
  value: z.string().optional(),
});

export const exportChannelSchema = z.object({
  channelType: z.string(),
  enabled: z.boolean(),
  // Non-secret config only — credential-like keys (token/secret/password/key/
  // credential) are stripped at export time. Defaulted for 1.0 back-compat.
  config: z.record(z.string(), z.unknown()).default({}),
});

export const exportMcpServerSchema = z.object({
  slug: z.string(),
  name: z.string(),
  url: z.string(),
  authMode: z.string(),
  enabled: z.boolean(),
  // Nested secrets (auth.token / staticClient.clientSecret / dcrClient) are
  // stripped at export time — see stripMcpSecrets in export.service.ts.
  // Defaulted for 1.0/1.1 back-compat (the field didn't exist before 1.2).
  config: z.record(z.string(), z.unknown()).default({}),
});

export const exportHookSchema = z.object({
  event: z.string(),
  actionType: z.string(),
  // { functionName } — the registered hook function to run.
  actionConfig: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  position: z.number(),
  timeoutMs: z.number(),
});

export const exportSkillEnvSchema = z.object({
  skillSlug: z.string(),
  key: z.string(),
  encrypted: z.boolean(),
  value: z.string().optional(), // only present for non-encrypted values
});

export const exportRoomSchema = z.object({
  enabled: z.boolean(),
  prompt: z.string(),
  outboundChannel: z.string().nullable(),
  outboundTarget: z.string().nullable(),
});

export const exportEventDefinitionSchema = z.object({
  name: z.string(),
  matchingPrompt: z.string(),
  interpretationPrompt: z.string(),
  enabled: z.boolean(),
  // Routing/action fields — defaulted for 1.0 back-compat.
  action: z.string().default("backlog"),
  contextPrompt: z.string().nullable().default(null),
  outboundChannel: z.string().nullable().default(null),
  outboundTarget: z.string().nullable().default(null),
});

export const exportEventSourceSchema = z.object({
  name: z.string(),
  sourceType: z.string(),
  enabled: z.boolean(),
  definitions: z.array(exportEventDefinitionSchema),
});

export const exportScheduledTaskSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  enabled: z.boolean(),
  // The schedule as the source agent stored it: a bundle refuses only one that never runs.
  schedule: storedScheduleSchema,
  prompt: z.string(),
  outboundChannel: z.string().nullable(),
  outboundTarget: z.string().nullable(),
  keepHistory: z.boolean(),
  deleteAfterRun: z.boolean(),
  maxRetries: z.number(),
  maxRunMs: z.number().int().min(1_000).nullable().default(null),
  createdBy: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Agent settings: the agent row's own columns
// ---------------------------------------------------------------------------

/**
 * The agent row's configuration columns: everything but its identity (slug,
 * name), its tenancy and its timestamps. The `settings` section carries exactly
 * this, and a 1.x bundle carried it inline beside the agent's other parts.
 */
export const agentSettingsSchema = z.object({
  description: z.string().nullable(),
  status: z.string(),
  provider: z.string().nullable(),
  model: modelIdSchema.nullable(),
  memoryEnabled: z.boolean(),
  knowledgeEnabled: z.boolean(),
  langsmithEnabled: z.boolean(),
  authEnabled: z.boolean(),
  icon: z.string().nullable().optional(),
  // --- Behaviour flags + config added after the 1.0 format. All defaulted so
  //     legacy 1.0 bundles (which lack them) keep validating. ---
  langsmithProject: z.string().nullable().default(null),
  thinkingEnabled: z.boolean().default(false),
  // The LEVEL, beside the flag. It was the one `instances` column outside the
  // bundle, so exporting a reasoning agent and importing it back produced an
  // agent that thinks at a different depth, with nothing to see.
  thinkingLevel: z.string().default("medium"),
  temperature: z.number().nullable().default(null),
  fastMode: z.boolean().default(false),
  stateInPromptEnabled: z.boolean().default(false),
  datetimeInjectionEnabled: z.boolean().default(true),
  /**
   * The six behaviours that moved off the environment. Nullable and
   * default-null: an export from a build that predates them restores an agent
   * that declares none, which is the deployment default — the same behaviour it
   * had when it was exported.
   */
  datetimeTimezone: z.string().nullable().default(null),
  datetimeLocale: z.string().nullable().default(null),
  dedupSimilarityThreshold: z.number().min(0).max(1).nullable().default(null),
  messageSoftDebounceMs: z.number().int().min(0).nullable().default(null),
  messageTypingDelayMs: z.number().int().min(0).nullable().default(null),
  messageMaxRestarts: z.number().int().min(0).nullable().default(null),
  cacheEnabled: z.boolean().default(true),
  cacheTtl: z.enum(["5m", "1h"]).default("1h"),
  cacheUserTurn: z.boolean().default(false),
  intermediateText: z.enum(INTERMEDIATE_TEXT_POLICIES).nullable().default(null),
  a2aEnabled: z.boolean().default(false),
  toolResultsInHistoryEnabled: z.boolean().default(false),
  toolHistoryReplay: z.enum(TOOL_HISTORY_REPLAY_MODES).default("compact"),
  debugEnabled: z.boolean().default(false),
  /**
   * Optional with no default: a bundle from a build that predates the switch
   * says nothing about it. A new agent then takes the column default (off), and
   * an overwrite import leaves the target's current choice alone instead of
   * turning it off.
   */
  attachmentStorageEnabled: z.boolean().optional(),
  // A value an older release stored without checking is off, as the runtime reads it.
  sttProvider: z.enum(INSTANCE_STT_SETTINGS).catch("disabled").default("openai"),
  // Embedding provider/dim are set only when an import creates the agent —
  // switching them on an existing agent is destructive (wipes vectors), so
  // applying the settings section leaves them untouched. See settings.section.ts.
  embeddingProvider: z.string().default("openai"),
  embeddingDim: z.number().default(1536),
  // GDPR opt-out config (six columns on `instances`).
  optoutEnabled: z.boolean().default(false),
  optoutStopKeywords: z.array(z.string()).default(["STOP"]),
  optoutResumeKeywords: z.array(z.string()).default(["START"]),
  optoutClosingMessage: z.string().nullable().default(null),
  optoutResumeMessage: z.string().nullable().default(null),
  optoutInjectPromptHint: z.boolean().default(true),
  webContextFieldMapping: z.record(z.string(), z.string()).default({}),
});

export type AgentSettings = z.infer<typeof agentSettingsSchema>;

// ---------------------------------------------------------------------------
// Legacy instance bundle (formats 1.0-1.3): every part inline
// ---------------------------------------------------------------------------

/**
 * The agent as a 1.x bundle carried it. The importer still reads it, by
 * splitting it into sections (`config-sections/legacy-bundle.ts`).
 */
export const exportInstanceDataSchema = agentSettingsSchema.extend({
  slug: z.string(),
  name: z.string(),
  prompts: z.array(exportPromptSchema),
  skills: z.array(exportSkillAssignmentSchema),
  manualTools: z.array(z.string()),
  secrets: z.array(exportSecretSchema),
  channels: z.array(exportChannelSchema),
  skillEnv: z.array(exportSkillEnvSchema),
  hooks: z.array(exportHookSchema).default([]),
  room: exportRoomSchema.nullable(),
  eventSources: z.array(exportEventSourceSchema),
  scheduledTasks: z.array(exportScheduledTaskSchema).default([]),
  mcpServers: z.array(exportMcpServerSchema).default([]),
});

export const LEGACY_BUNDLE_VERSIONS = ["1.0", "1.1", "1.2", "1.3"] as const;

export const legacyInstanceBundleSchema = z.object({
  // 1.3 always carries the `web` channel row; an older bundle has none and its
  // agent's endpoint was online, which the legacy conversion keeps.
  version: z.enum(LEGACY_BUNDLE_VERSIONS),
  exportedAt: z.string(),
  type: z.literal("instance"),
  instance: exportInstanceDataSchema,
});

export type LegacyInstanceBundle = z.infer<typeof legacyInstanceBundleSchema>;
export type ExportInstanceData = z.infer<typeof exportInstanceDataSchema>;

// ---------------------------------------------------------------------------
// Instance bundle 2.0: one entry per configuration section
// ---------------------------------------------------------------------------

/** Current bundle format version emitted by the exporter. */
export const INSTANCE_BUNDLE_VERSION = "2.0" as const;

/**
 * Who the bundle's agent is. Identity, not configuration: an import of a new
 * agent takes the slug and name the person confirmed here, and no section
 * carries them.
 */
export const bundleAgentIdentitySchema = z.object({
  slug: z.string(),
  name: z.string(),
});

/** One section of a bundle: its data, in the format version it was written in. */
export const bundleSectionSchema = z.object({
  version: z.number().int().positive(),
  data: z.unknown(),
});

export const instanceBundleV2Schema = z.object({
  version: z.literal(INSTANCE_BUNDLE_VERSION),
  exportedAt: z.string(),
  type: z.literal("instance"),
  instance: bundleAgentIdentitySchema,
  /** Keyed by section name. A section the importer does not know is reported and skipped. */
  sections: z.record(z.string(), bundleSectionSchema),
});

export type InstanceBundle = z.infer<typeof instanceBundleV2Schema>;

/** Every bundle format the importer reads. */
export const instanceBundleSchema = z.union([instanceBundleV2Schema, legacyInstanceBundleSchema]);

export type AnyInstanceBundle = z.infer<typeof instanceBundleSchema>;

// ---------------------------------------------------------------------------
// Skills catalog bundle
// ---------------------------------------------------------------------------

export const exportSkillVersionSchema = z.object({
  version: z.string(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  scripts: z.array(z.object({
    file: z.string(),
    description: z.string(),
    content: z.string(),
  })).default([]),
  changelog: z.string().nullable().optional(),
});

export const exportSkillCatalogEntrySchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  category: z.string(),
  isDefault: z.boolean(),
  versions: z.array(exportSkillVersionSchema),
});

export const skillsCatalogBundleSchema = z.object({
  version: z.literal("1.0"),
  exportedAt: z.string(),
  type: z.literal("skills"),
  skills: z.array(exportSkillCatalogEntrySchema),
});

export type SkillsCatalogBundle = z.infer<typeof skillsCatalogBundleSchema>;
