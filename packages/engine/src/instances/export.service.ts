// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Export service — assembles instance bundles from all stores
// ---------------------------------------------------------------------------

import { eq, and } from "drizzle-orm";
import { db } from "../database/client.js";
import { findInstanceBySlug, findInstanceIcon, type Instance } from "./store.js";
import { asInstanceSlug, type InstanceUuid } from "./identifiers.js";
import { getPrompts } from "./prompts.store.js";
import { getInstanceSkills } from "./instance-skills.store.js";
import { instanceTools } from "./instance-tools.schema.js";
import { tools } from "../agents/tools/tools.schema.js";
import { instanceSecrets } from "./secrets.schema.js";
import { instanceChannels } from "./channels.schema.js";
import { stripSensitiveKeys } from "./channel-config-sanitize.js";
import { WEB_CHANNEL_TYPE } from "./channels.store.js";
import { instanceSkillEnv } from "./skill-env.schema.js";
import { decrypt } from "../crypto/index.js";
import { readableSecretKeys } from "./readable-secret-keys.js";
import { readSttSetting } from "./config-resolver.js";
import { getRoomByInstanceId } from "../room/room.store.js";
import { listEventSourcesWithDefinitions } from "../webhooks/webhook-sources.store.js";
import { listByInstance as listScheduledTasks } from "../scheduled-tasks/store.js";
import { listHooks } from "../hooks/hooks.store.js";
import { listMcpServers, type McpAuthMode } from "./mcp-servers.store.js";
import { maskMcpUrl, splitUrlCredentials } from "./mcp-url-credentials.js";
import {
  carriesMcpAddress,
  MCP_ADDRESS_BOUND_PATHS,
  MCP_SECRET_PATHS,
  MCP_SECRET_SUBTREES,
} from "../server/instances/mcp-config-mask.js";
import { INSTANCE_BUNDLE_VERSION, type InstanceBundle, type ExportInstanceData } from "./export.schema.js";
import { publicCreatedBy } from "../scheduled-tasks/agent-tasks.js";

// ---------------------------------------------------------------------------
// Export instance
// ---------------------------------------------------------------------------

export async function exportInstance(slug: string): Promise<InstanceBundle> {
  const instance = await findInstanceBySlug(asInstanceSlug(slug));
  if (!instance) throw new Error(`Instance "${slug}" not found`);

  const data = await assembleInstanceData(instance);

  return {
    version: INSTANCE_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    type: "instance",
    instance: data,
  };
}

// ---------------------------------------------------------------------------
// Assembly helpers
// ---------------------------------------------------------------------------

async function assembleInstanceData(instance: Instance): Promise<ExportInstanceData> {
  // Parallel reads — all independent queries
  const [
    prompts,
    skillAssignments,
    manualToolNames,
    secrets,
    channels,
    skillEnvRows,
    hooks,
    roomConfig,
    eventSourcesWithDefs,
    tasks,
    mcpServers,
  ] = await Promise.all([
    exportPrompts(instance.id),
    exportSkillAssignments(instance.id),
    exportManualTools(instance.id),
    exportSecrets(instance.id),
    exportChannels(instance.id),
    exportSkillEnv(instance.id),
    exportHooks(instance.id),
    getRoomByInstanceId(instance.id),
    listEventSourcesWithDefinitions(instance.slug),
    // scheduled_tasks.instance_id is stored as the SLUG (text column, not
    // a UUID FK) — every other caller in the system (controller, scheduler,
    // schedule-task tool) reads/writes it as the slug. The export must
    // match or it would always return an empty array.
    listScheduledTasks(instance.slug),
    exportMcpServers(instance.id),
  ]);

  return {
    slug: instance.slug,
    name: instance.name,
    description: instance.description,
    status: instance.status,
    provider: instance.provider,
    model: instance.model,
    memoryEnabled: instance.memoryEnabled,
    knowledgeEnabled: instance.knowledgeEnabled,
    langsmithEnabled: instance.langsmithEnabled,
    authEnabled: instance.authEnabled,
    icon: instance.hasIcon ? await findInstanceIcon(instance.slug) : null,
    langsmithProject: instance.langsmithProject,
    thinkingEnabled: instance.thinkingEnabled,
    thinkingLevel: instance.thinkingLevel,
    temperature: instance.temperature,
    fastMode: instance.fastMode,
    stateInPromptEnabled: instance.stateInPromptEnabled,
    datetimeInjectionEnabled: instance.datetimeInjectionEnabled,
    datetimeTimezone: instance.datetimeTimezone,
    datetimeLocale: instance.datetimeLocale,
    dedupSimilarityThreshold: instance.dedupSimilarityThreshold,
    messageSoftDebounceMs: instance.messageSoftDebounceMs,
    messageTypingDelayMs: instance.messageTypingDelayMs,
    messageMaxRestarts: instance.messageMaxRestarts,
    cacheEnabled: instance.cacheEnabled,
    cacheTtl: instance.cacheTtl === "5m" ? "5m" : "1h",
    cacheUserTurn: instance.cacheUserTurn,
    intermediateText: instance.intermediateText ?? null,
    a2aEnabled: instance.a2aEnabled,
    toolResultsInHistoryEnabled: instance.toolResultsInHistoryEnabled,
    toolHistoryReplay: instance.toolHistoryReplay === "exact" ? "exact" : "compact",
    debugEnabled: instance.debugEnabled,
    attachmentStorageEnabled: instance.attachmentStorageEnabled,
    sttProvider: readSttSetting(instance.sttProvider),
    embeddingProvider: instance.embeddingProvider,
    embeddingDim: instance.embeddingDim,
    optoutEnabled: instance.optoutEnabled,
    optoutStopKeywords: instance.optoutStopKeywords,
    optoutResumeKeywords: instance.optoutResumeKeywords,
    optoutClosingMessage: instance.optoutClosingMessage,
    optoutResumeMessage: instance.optoutResumeMessage,
    optoutInjectPromptHint: instance.optoutInjectPromptHint,
    webContextFieldMapping: instance.webContextFieldMapping,
    prompts,
    skills: skillAssignments,
    manualTools: manualToolNames,
    secrets,
    channels,
    skillEnv: skillEnvRows,
    hooks,
    room: roomConfig
      ? {
          enabled: roomConfig.enabled,
          prompt: roomConfig.prompt,
          outboundChannel: roomConfig.outboundChannel,
          outboundTarget: roomConfig.outboundTarget,
        }
      : null,
    eventSources: eventSourcesWithDefs.map((es) => ({
      name: es.name,
      sourceType: es.sourceType,
      enabled: es.enabled,
      definitions: es.definitions.map((d) => ({
        name: d.name,
        matchingPrompt: d.matchingPrompt,
        interpretationPrompt: d.interpretationPrompt,
        enabled: d.enabled,
        action: d.action,
        contextPrompt: d.contextPrompt,
        outboundChannel: d.outboundChannel,
        outboundTarget: d.outboundTarget,
      })),
    })),
    scheduledTasks: tasks.map((t) => ({
      name: t.name,
      description: t.description ?? null,
      enabled: t.enabled,
      schedule: t.schedule,
      prompt: t.prompt,
      outboundChannel: t.outboundChannel ?? null,
      outboundTarget: t.outboundTarget ?? null,
      keepHistory: t.keepHistory,
      deleteAfterRun: t.deleteAfterRun,
      maxRetries: t.maxRetries,
      maxRunMs: t.maxRunMs,
      // The conversation a task was created in holds the contact's id: it stays here.
      createdBy: publicCreatedBy(t.createdBy ?? null),
    })),
    mcpServers,
  };
}

async function exportPrompts(instanceId: InstanceUuid) {
  const rows = await getPrompts(instanceId);
  return rows.map((r) => ({
    sectionKey: r.sectionKey,
    title: r.title,
    content: r.content,
  }));
}

async function exportSkillAssignments(instanceId: InstanceUuid) {
  const rows = await getInstanceSkills(instanceId);
  return rows.map((r) => ({
    skillSlug: r.skillSlug,
    enabled: r.enabled,
    autoLoad: r.autoLoad,
    pinnedVersion: r.pinnedVersion,
  }));
}

async function exportManualTools(instanceId: string): Promise<string[]> {
  const rows = await db
    .select({ name: tools.name })
    .from(instanceTools)
    .innerJoin(tools, eq(instanceTools.toolId, tools.id))
    .where(
      and(
        eq(instanceTools.instanceId, instanceId),
        eq(instanceTools.source, "manual"),
      ),
    );
  return rows.map((r) => r.name);
}

/** A plain value as a bundle carries it: without the credentials of a URL, and naming them. */
function exportedValue(raw: string): { value: string; removedUrlCredentials?: string[] } {
  const { url, removed } = splitUrlCredentials(raw);
  return { value: url, ...(removed.length > 0 && { removedUrlCredentials: removed }) };
}

/**
 * Every key, and the value of the readable ones. A parameter such as a base URL
 * is agent configuration, and exporting only its name had the clone ask for it
 * as if it were a password. Credentials stay behind: see `readableSecretKeys`
 * for what decides which is which.
 */
async function exportSecrets(instanceId: string) {
  const readable = readableSecretKeys();
  const rows = await db
    .select({ key: instanceSecrets.key, value: instanceSecrets.value })
    .from(instanceSecrets)
    .where(eq(instanceSecrets.instanceId, instanceId));
  return rows.map((r) =>
    readable.has(r.key)
      ? { key: r.key, configured: true, ...exportedValue(decrypt(r.value)) }
      : { key: r.key, configured: true },
  );
}

async function exportChannels(instanceId: string) {
  const rows = await db
    .select({
      channelType: instanceChannels.channelType,
      enabled: instanceChannels.enabled,
      config: instanceChannels.config,
    })
    .from(instanceChannels)
    .where(eq(instanceChannels.instanceId, instanceId));
  const exported = rows.map((r) => ({
    channelType: r.channelType,
    enabled: r.enabled,
    // Decrypt the stored config and strip credential-like keys — the bundle
    // carries only the non-secret settings (e.g. allowedUserIds, whatsappNumber,
    // and the credential-less `agent` channel's passthrough config).
    config: stripSensitiveKeys(safeDecryptChannelConfig(r.config)),
  }));
  // Web has no row until someone switches it on, and no row means off. The
  // bundle says so explicitly: an importer reads a missing row as "older bundle,
  // endpoint was online".
  if (!exported.some((c) => c.channelType === WEB_CHANNEL_TYPE)) {
    exported.push({ channelType: WEB_CHANNEL_TYPE, enabled: false, config: {} });
  }
  return exported;
}

/** Decrypt a channel config blob, tolerating empty/legacy/invalid values. */
function safeDecryptChannelConfig(encrypted: string): Record<string, unknown> {
  if (!encrypted || !encrypted.includes(":")) return {};
  try {
    return JSON.parse(decrypt(encrypted)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function exportSkillEnv(instanceId: string) {
  const rows = await db
    .select({
      skillSlug: instanceSkillEnv.skillSlug,
      key: instanceSkillEnv.key,
      value: instanceSkillEnv.value,
      encrypted: instanceSkillEnv.encrypted,
    })
    .from(instanceSkillEnv)
    .where(eq(instanceSkillEnv.instanceId, instanceId));

  return rows.map((r) => ({
    skillSlug: r.skillSlug,
    key: r.key,
    encrypted: r.encrypted,
    // Only carry plaintext values for non-encrypted env vars; encrypted values
    // are omitted to prevent secret leakage (re-configured on import).
    ...(r.encrypted ? { value: undefined } : exportedValue(r.value ?? "")),
  }));
}

async function exportHooks(instanceId: InstanceUuid) {
  const rows = await listHooks(instanceId);
  return rows.map((h) => ({
    event: h.event,
    actionType: h.actionType,
    // The one key a hook declares and reads. A row written by an import can hold
    // others, which nothing says are safe to hand over.
    actionConfig: { functionName: h.actionConfig.functionName },
    enabled: h.enabled,
    position: h.position,
    timeoutMs: h.timeoutMs,
  }));
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

// stripSensitiveKeys (channel-config-sanitize.ts) is FLAT (top-level key-name matching) — MCP
// secrets are NESTED (config.auth.token, config.staticClient.clientSecret,
// config.dcrClient.client_secret), so a flat strip would miss them entirely.
// The leaf paths themselves come from the SAME MCP_SECRET_PATHS const that
// server/instances/mcp-config-mask.ts uses to MASK those fields for API
// responses — a single source of truth, so a future secret field added to
// one and missed in the other can't silently leak. Here we DELETE the field
// (rather than mask it) — a bundle must never carry a token/secret at rest.
// authServerInfo is left untouched — it only carries the authorization
// server's public URLs.
function deleteAtPath(obj: Record<string, unknown>, path: string[]): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const next = cur[path[i]];
    if (typeof next !== "object" || next === null) return;
    cur = next as Record<string, unknown>;
  }
  delete cur[path[path.length - 1]];
}

export function stripMcpSecrets(
  authMode: McpAuthMode,
  config: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  const copy = structuredClone(config);
  // A masked address would not import: what holds one is left out, and
  // `authServerInfo` whole, since a connection learns it again.
  for (const [parent = "", key = ""] of MCP_ADDRESS_BOUND_PATHS) {
    const holder = copy[parent] as Record<string, unknown> | undefined;
    if (!carriesMcpAddress(holder?.[key], url)) continue;
    if (parent === "authServerInfo") delete copy[parent];
    else delete holder![key];
  }
  for (const path of MCP_SECRET_PATHS[authMode]) {
    deleteAtPath(copy, path);
  }
  // Credential-bearing SUBTREES (today: `dcrClient`) are dropped ENTIRELY — a
  // DCR registration response also carries a registration_access_token and a
  // registration_client_uri, so no leaf list can be complete. The subtree list
  // is shared with the response mask (which redacts every leaf of the same
  // subtrees) so the two can never drift; an export has no use for a DCR
  // client anyway — a fresh connect flow re-registers it.
  for (const path of MCP_SECRET_SUBTREES[authMode]) {
    deleteAtPath(copy, path);
  }
  return copy;
}

export async function exportMcpServers(instanceId: InstanceUuid) {
  const rows = await listMcpServers(instanceId);
  return rows.map((r) => {
    const { url, removed } = maskMcpUrl(r.url);
    return {
      slug: r.slug,
      name: r.name,
      url,
      ...(removed.length > 0 && { removedUrlCredentials: removed }),
      authMode: r.authMode,
      enabled: r.enabled,
      config: stripMcpSecrets(r.authMode, r.config as Record<string, unknown>, r.url),
    };
  });
}
