// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Export/Import bundle — Zod schemas
// ---------------------------------------------------------------------------

import { z } from "zod";
import { INTERMEDIATE_TEXT_POLICIES } from "../ai-gateway/intermediate-text.js";
import { LANGSMITH_REGIONS } from "../ai-gateway/langsmith-regions.js";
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
  /** The credentials the exporter took out of a URL in `value`, by name. */
  removedUrlCredentials: z.array(z.string()).optional(),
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
  /** The credentials the exporter took out of `url`, by name, for the import to ask for. */
  removedUrlCredentials: z.array(z.string()).optional(),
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
  /** The credentials the exporter took out of a URL in `value`, by name. */
  removedUrlCredentials: z.array(z.string()).optional(),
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
// Instance bundle
// ---------------------------------------------------------------------------

export const exportInstanceDataSchema = z.object({
  slug: z.string(),
  name: z.string(),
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
  /** For a new agent only: an overwritten one keeps the region and workspace of its own key. */
  langsmithRegion: z.enum(LANGSMITH_REGIONS).optional(),
  langsmithWorkspaceId: z.string().uuid().nullable().optional(),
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
  // Embedding provider/dim are applied on import-NEW only — switching them on an
  // existing instance is destructive (wipes vectors), so import-OVERWRITE leaves
  // them untouched. See import.service.ts.
  embeddingProvider: z.string().default("openai"),
  /** Absent: a new agent takes the embedder's own default. */
  embeddingDim: z.number().optional(),
  // GDPR opt-out config (six columns on `instances`).
  optoutEnabled: z.boolean().default(false),
  optoutStopKeywords: z.array(z.string()).default(["STOP"]),
  optoutResumeKeywords: z.array(z.string()).default(["START"]),
  optoutClosingMessage: z.string().nullable().default(null),
  optoutResumeMessage: z.string().nullable().default(null),
  optoutInjectPromptHint: z.boolean().default(true),
  webContextFieldMapping: z.record(z.string(), z.string()).default({}),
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

// ---------------------------------------------------------------------------
// Top-level bundle envelope
// ---------------------------------------------------------------------------

/** Current bundle format version emitted by the exporter. */
export const INSTANCE_BUNDLE_VERSION = "1.3" as const;

export const instanceBundleSchema = z.object({
  // Accept the legacy 1.0-1.2 formats plus the current 1.3 (additive) format.
  // 1.3 always carries the `web` channel row; an older bundle has none and its
  // agent's endpoint was online, which `parseBundle` in import.service.ts keeps.
  version: z.union([z.literal("1.0"), z.literal("1.1"), z.literal("1.2"), z.literal("1.3")]),
  exportedAt: z.string(),
  type: z.literal("instance"),
  instance: exportInstanceDataSchema,
});

export type InstanceBundle = z.infer<typeof instanceBundleSchema>;
export type ExportInstanceData = z.infer<typeof exportInstanceDataSchema>;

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

/** The lengths are those of the `skills` columns. */
export const exportSkillCatalogEntrySchema = z.object({
  slug: z.string().max(100),
  name: z.string().max(255),
  description: z.string(),
  category: z.string().max(100),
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
