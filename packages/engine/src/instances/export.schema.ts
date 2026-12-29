// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Export/Import bundle — Zod schemas
// ---------------------------------------------------------------------------

import { z } from "zod";
import { storedScheduleSchema } from "../scheduled-tasks/schedule-utils.js";
import { errMsg } from "../utils/error.js";
import { validateIconDataUri } from "./icon-validator.js";
import { instanceSettingsSchema } from "./instance-settings.schema.js";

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
  /** The parts the exporter hid or removed from `url`, by name, for the import to ask for. */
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

/** Each setting accepts what the settings page accepts; the defaults are for documents that predate it. */
const setting = instanceSettingsSchema.shape;

/** The icon has a route of its own: the import applies that route's check. */
const iconSchema = z.string().superRefine((icon, ctx) => {
  try {
    validateIconDataUri(icon);
  } catch (err) {
    ctx.addIssue({ code: "custom", message: errMsg(err) });
  }
});

export const exportInstanceDataSchema = z.object({
  slug: z.string(),
  name: setting.name,
  description: setting.description,
  status: setting.status,
  provider: setting.provider,
  model: setting.model,
  memoryEnabled: setting.memoryEnabled,
  knowledgeEnabled: setting.knowledgeEnabled,
  langsmithEnabled: setting.langsmithEnabled,
  authEnabled: setting.authEnabled,
  icon: iconSchema.nullable().optional(),
  // --- Behaviour flags + config added after the 1.0 format. All defaulted so
  //     legacy 1.0 bundles (which lack them) keep validating. ---
  langsmithProject: setting.langsmithProject.default(null),
  /** For a new agent only: an overwritten one keeps the region and workspace of its own key. */
  langsmithRegion: setting.langsmithRegion.optional(),
  langsmithWorkspaceId: setting.langsmithWorkspaceId.optional(),
  thinkingEnabled: setting.thinkingEnabled.default(false),
  // The LEVEL, beside the flag. It was the one `instances` column outside the
  // bundle, so exporting a reasoning agent and importing it back produced an
  // agent that thinks at a different depth, with nothing to see.
  thinkingLevel: setting.thinkingLevel.default("medium"),
  temperature: setting.temperature.default(null),
  fastMode: setting.fastMode.default(false),
  stateInPromptEnabled: setting.stateInPromptEnabled.default(false),
  datetimeInjectionEnabled: setting.datetimeInjectionEnabled.default(true),
  /**
   * The six behaviours that moved off the environment. Nullable and
   * default-null: an export from a build that predates them restores an agent
   * that declares none, which is the deployment default — the same behaviour it
   * had when it was exported.
   */
  datetimeTimezone: setting.datetimeTimezone.default(null),
  datetimeLocale: setting.datetimeLocale.default(null),
  dedupSimilarityThreshold: setting.dedupSimilarityThreshold.default(null),
  messageSoftDebounceMs: setting.messageSoftDebounceMs.default(null),
  messageTypingDelayMs: setting.messageTypingDelayMs.default(null),
  messageMaxRestarts: setting.messageMaxRestarts.default(null),
  cacheEnabled: setting.cacheEnabled.default(true),
  cacheTtl: setting.cacheTtl.default("1h"),
  cacheUserTurn: setting.cacheUserTurn.default(false),
  intermediateText: setting.intermediateText.default(null),
  a2aEnabled: setting.a2aEnabled.default(false),
  toolResultsInHistoryEnabled: setting.toolResultsInHistoryEnabled.default(false),
  toolHistoryReplay: setting.toolHistoryReplay.default("compact"),
  debugEnabled: setting.debugEnabled.default(false),
  /**
   * Optional with no default: a bundle from a build that predates the switch
   * says nothing about it. A new agent then takes the column default (off), and
   * an overwrite import leaves the target's current choice alone instead of
   * turning it off.
   */
  attachmentStorageEnabled: setting.attachmentStorageEnabled.optional(),
  // A value an older release stored without checking is off, as the runtime reads it.
  sttProvider: setting.sttProvider.catch("disabled").default("openai"),
  // Embedding provider/dim are applied on import-NEW only — switching them on an
  // existing instance is destructive (wipes vectors), so import-OVERWRITE leaves
  // them untouched. See import.service.ts.
  embeddingProvider: setting.embeddingProvider.default("openai"),
  /** Absent: a new agent takes the embedder's own default. */
  embeddingDim: setting.embeddingDim.optional(),
  // GDPR opt-out config (six columns on `instances`).
  optoutEnabled: setting.optoutEnabled.default(false),
  optoutStopKeywords: setting.optoutStopKeywords.default(["STOP"]),
  optoutResumeKeywords: setting.optoutResumeKeywords.default(["START"]),
  optoutClosingMessage: setting.optoutClosingMessage.default(null),
  optoutResumeMessage: setting.optoutResumeMessage.default(null),
  optoutInjectPromptHint: setting.optoutInjectPromptHint.default(true),
  webContextFieldMapping: setting.webContextFieldMapping.default({}),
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
