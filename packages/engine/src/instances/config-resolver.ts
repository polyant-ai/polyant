// SPDX-License-Identifier: AGPL-3.0-or-later

import { findInstanceBySlug } from "./store.js";
import { registeredProviderApiKeys } from "../ai-gateway/providers/registry.js";
import { asInstanceSlug, type InstanceSlug, type InstanceUuid } from "./identifiers.js";
import { getAllSecretsById } from "./secrets.store.js";
import { SECRET_KEYS } from "./secrets.store.js";
import { TtlCache } from "../utils/ttl-cache.js";
import { DEFAULT_PROVIDER, isThinkingCapable, resolveModel, clampTemperature, temperatureSupported } from "../ai-gateway/config.js";
import type { CacheTtl, ModelTier } from "../ai-gateway/types.js";
import { INSTANCE_STT_SETTINGS, type STTCredentials, type InstanceSttSetting } from "../stt-gateway/types.js";
import {
  resolveDatetimeSettings,
  resolveDedupSimilarityThreshold,
  resolveMessageTimings,
  UNSET_AGENT_SETTINGS,
  type DatetimeSettings,
  type MessageTimingSettings,
} from "./agent-settings.js";
import { invalidateAllInstanceMeta, invalidateInstanceMeta } from "./instance-meta.js";
import { isIntermediateTextPolicy, type IntermediateTextPolicy } from "../ai-gateway/intermediate-text.js";
import type { ToolHistoryReplay } from "../conversations/tool-history.js";
import { sharedCache } from "../database/cache-invalidation.js";

export interface InstanceConfig {
  provider: string | undefined;
  model: string | undefined;
  apiKeys: {
    openai?: string;
    anthropic?: string;
    nebius?: string;
    bedrock_api_key?: string;
    bedrock_access_key_id?: string;
    bedrock_secret_access_key?: string;
    bedrock_region?: string;
  };
  /** All decrypted secrets (for tools and other subsystems). */
  secrets: Record<string, string>;
  langsmith: { enabled: boolean; project: string | null; apiKey?: string };
  /**
   * The agent this configuration was read from; absent for a slug no agent has.
   * A check made on this configuration (its key, its switches) authorizes this
   * agent, whatever the slug names by the time the request acts.
   */
  instanceId?: InstanceUuid;
  authEnabled: boolean;
  authApiKey?: string;
  memoryEnabled: boolean;
  knowledgeEnabled: boolean;
  /**
   * Effective extended-thinking flag: true only when the user has enabled the
   * preference AND the currently selected model actually supports thinking.
   * The DB-persisted value is intentionally NOT auto-cleared on model change
   * (so the preference reapplies if the user switches back to a capable
   * model); the gate lives here to keep runtime requests coherent.
   */
  thinkingEnabled: boolean;
  /** Reasoning intensity when thinkingEnabled (low|medium|high). Consumed only by the Nebius provider so far. */
  thinkingLevel: string;
  /**
   * Effective sampling temperature: clamped to [0, 2] from the DB value, or
   * null when the model/provider does not support a custom temperature (e.g.
   * reasoning models, or when thinking is enabled). null means "use the
   * provider default".
   */
  temperature: number | null;
  /** Ask the provider for fast mode. The gateway sends it only to a model priced in it. */
  fastMode: boolean;
  /** When true, the conversation state store is rendered read-only into the system prompt. */
  stateInPromptEnabled: boolean;
  /** Web channel: state key → dot-path into a `chat/stream` request's `context` (empty = no context accepted). */
  webContextFieldMapping: Record<string, string>;
  /** When true, inject the current date/time into every turn (volatile tail). */
  datetimeInjectionEnabled: boolean;
  /**
   * The six per-agent behaviours that used to be deployment configuration,
   * already resolved: the agent's own value where it set one, the deployment
   * default where it did not. `instances/agent-settings.ts` owns that fallback,
   * and resolving here means every consumer reads a number rather than deciding
   * again — the pipeline, the supervisor, the summariser, the room engine and
   * the message coordinator all carry this bundle already.
   */
  datetime: DatetimeSettings;
  dedupSimilarityThreshold: number;
  messageTimings: MessageTimingSettings;
  /** Per-instance prompt-cache control, forwarded verbatim to the ai-gateway ChatRequest. */
  cacheConfig: { enabled: boolean; ttl: CacheTtl; userTurn: boolean };
  /** What becomes of text written alongside a tool call; null = unset, the pre-policy behaviour. */
  intermediateText: IntermediateTextPolicy | null;
  /** Gates A2A (Agent2Agent) server exposure for this instance. Default false — opt-in. */
  a2aEnabled: boolean;
  /** When true, prior-turn tool calls + results are reconstructed (truncated) into the model's history. */
  toolResultsInHistoryEnabled: boolean;
  /** How earlier turns are replayed when `toolResultsInHistoryEnabled` is on: rebuilt and truncated, or exactly as sent. */
  toolHistoryReplay: ToolHistoryReplay;
  /** When true, the exact LLM request payload (system + messages + tools) is persisted per turn for debug. */
  debugEnabled: boolean;
  /** When true, inbound attachments are copied to the agent's bucket. Default false — opt-in. */
  attachmentStorageEnabled: boolean;
  /** GDPR opt-out feature config (per instance). */
  optout: {
    enabled: boolean;
    stopKeywords: string[];
    resumeKeywords: string[];
    closingMessage: string | null;
    resumeMessage: string | null;
    injectPromptHint: boolean;
  };
  stt: {
    provider: InstanceSttSetting;
    credentials: STTCredentials;
  };
}

/**
 * Resolve which model the gateway will actually call given an instance's
 * provider/model selection. When `model` is unset, the gateway falls back to
 * the `standard` tier — match that fallback here so the capability gate
 * matches what runs at request time.
 */
export function resolveEffectiveModelSelection(
  provider: string | null | undefined,
  model: string | null | undefined,
): { provider: string; model: string } {
  const effectiveProvider = provider ?? DEFAULT_PROVIDER;
  return {
    provider: effectiveProvider,
    model: model ?? resolveModel(effectiveProvider, "standard" satisfies ModelTier),
  };
}

function effectiveModelFor(provider: string | undefined, model: string | undefined): string | undefined {
  try {
    return resolveEffectiveModelSelection(provider, model).model;
  } catch {
    return undefined;
  }
}

/**
 * The transcription setting a stored value means. A value the runtime does not
 * know is off: reading it as a provider would turn on paid transcription for a typo.
 */
export function readSttSetting(stored: string): InstanceSttSetting {
  return (INSTANCE_STT_SETTINGS as readonly string[]).includes(stored) ? (stored as InstanceSttSetting) : "disabled";
}

/** In-memory cache with TTL (30 s, max 200 instances). */
const cache = new TtlCache<string, InstanceConfig>({ maxSize: 200, ttlMs: 30_000 });

const sharedConfig = sharedCache("instance-config", { drop: (slug) => cache.delete(slug), dropAll: () => cache.clear() });

/** Invalidate cached config for a specific instance, in every engine process. */
export function invalidateInstanceConfigCache(slug: InstanceSlug): void {
  sharedConfig.invalidate(slug);
  invalidateInstanceMeta(slug);
}

/** Invalidate all cached configs, in every engine process. */
export function invalidateAllInstanceConfigCache(): void {
  sharedConfig.invalidateAll();
  invalidateAllInstanceMeta();
}

/**
 * Resolve full instance configuration including decrypted secrets.
 * Results are cached for 30 seconds.
 */
export async function resolveInstanceConfig(instanceSlug: InstanceSlug): Promise<InstanceConfig> {
  const cached = cache.get(instanceSlug);
  if (cached) {
    return cached;
  }
  const read = await sharedConfig.load(instanceSlug, () => readInstanceConfig(instanceSlug), (loaded) => {
    if (loaded.known) cache.set(instanceSlug, loaded.config);
  });
  return read.config;
}

/** The configuration as stored; an unknown instance's minimal one is not cached. */
async function readInstanceConfig(instanceSlug: InstanceSlug): Promise<{ config: InstanceConfig; known: boolean }> {
  const instance = await findInstanceBySlug(asInstanceSlug(instanceSlug));
  if (!instance) {
    // Return a minimal config for unknown instances
    const minimal: InstanceConfig = {
      provider: undefined,
      model: undefined,
      apiKeys: {},
      secrets: {},
      langsmith: { enabled: false, project: null },
      authEnabled: false,
      memoryEnabled: false,
      knowledgeEnabled: false,
      thinkingEnabled: false,
      thinkingLevel: "medium",
      temperature: null,
      fastMode: false,
      stateInPromptEnabled: false,
      webContextFieldMapping: {},
      datetimeInjectionEnabled: true,
      datetime: resolveDatetimeSettings(UNSET_AGENT_SETTINGS),
      dedupSimilarityThreshold: resolveDedupSimilarityThreshold(UNSET_AGENT_SETTINGS),
      messageTimings: resolveMessageTimings(UNSET_AGENT_SETTINGS),
      cacheConfig: { enabled: true, ttl: "1h", userTurn: false },
      intermediateText: null,
      a2aEnabled: false,
      toolResultsInHistoryEnabled: false,
      toolHistoryReplay: "compact",
      debugEnabled: false,
      attachmentStorageEnabled: false,
      optout: { enabled: false, stopKeywords: ["STOP"], resumeKeywords: ["START"], closingMessage: null, resumeMessage: null, injectPromptHint: true },
      stt: { provider: "disabled", credentials: {} },
    };
    return { known: false, config: minimal };
  }

  const secrets = await getAllSecretsById(instance.id);

  const sttProvider = readSttSetting(instance.sttProvider);

  const sttCredentials: STTCredentials = {};
  if (sttProvider === "openai" && secrets[SECRET_KEYS.OPENAI_API_KEY]) {
    sttCredentials.openai = { apiKey: secrets[SECRET_KEYS.OPENAI_API_KEY] };
  }
  if (
    sttProvider === "aws" &&
    secrets[SECRET_KEYS.AWS_PROVIDER_ACCESS_KEY_ID] &&
    secrets[SECRET_KEYS.AWS_PROVIDER_SECRET_ACCESS_KEY] &&
    secrets[SECRET_KEYS.AWS_PROVIDER_REGION]
  ) {
    sttCredentials.aws = {
      accessKeyId: secrets[SECRET_KEYS.AWS_PROVIDER_ACCESS_KEY_ID],
      secretAccessKey: secrets[SECRET_KEYS.AWS_PROVIDER_SECRET_ACCESS_KEY],
      region: secrets[SECRET_KEYS.AWS_PROVIDER_REGION],
    };
  }
  if (sttProvider === "deepgram" && secrets[SECRET_KEYS.DEEPGRAM_API_KEY]) {
    sttCredentials.deepgram = { apiKey: secrets[SECRET_KEYS.DEEPGRAM_API_KEY] };
  }

  // Gate the persisted preference behind the actual capability of the model
  // that will run. A stale `thinkingEnabled=true` after switching to a
  // non-capable model has no runtime effect.
  const resolvedThinkingEnabled =
    instance.thinkingEnabled &&
    isThinkingCapable(
      instance.provider ?? "",
      effectiveModelFor(instance.provider ?? undefined, instance.model ?? undefined) ?? "",
    );

  const config: InstanceConfig = {
    provider: instance.provider ?? undefined,
    model: instance.model ?? undefined,
    apiKeys: {
      // A provider registered at boot carries its key under its own name. The
      // declared type is closed on purpose (see ChatRequest.apiKeys) and an
      // adapter reads its own key through `providerApiKey()`, hence the cast.
      ...(registeredProviderApiKeys(secrets) as Record<string, string | undefined>),
      openai: secrets[SECRET_KEYS.OPENAI_API_KEY],
      anthropic: secrets[SECRET_KEYS.ANTHROPIC_API_KEY],
      nebius: secrets[SECRET_KEYS.NEBIUS_API_KEY],
      bedrock_api_key: secrets[SECRET_KEYS.BEDROCK_API_KEY],
      bedrock_access_key_id: secrets[SECRET_KEYS.AWS_PROVIDER_ACCESS_KEY_ID],
      bedrock_secret_access_key: secrets[SECRET_KEYS.AWS_PROVIDER_SECRET_ACCESS_KEY],
      bedrock_region: secrets[SECRET_KEYS.AWS_PROVIDER_REGION],
    },
    secrets,
    langsmith: {
      enabled: instance.langsmithEnabled,
      project: instance.langsmithProject,
      apiKey: secrets[SECRET_KEYS.LANGSMITH_API_KEY],
    },
    instanceId: instance.id,
    authEnabled: instance.authEnabled,
    authApiKey: secrets[SECRET_KEYS.AUTH_API_KEY],
    memoryEnabled: instance.memoryEnabled,
    knowledgeEnabled: instance.knowledgeEnabled,
    thinkingEnabled: resolvedThinkingEnabled,
    thinkingLevel: (instance as { thinkingLevel?: string }).thinkingLevel ?? "medium",
    temperature: temperatureSupported(
      instance.provider ?? "",
      effectiveModelFor(instance.provider ?? undefined, instance.model ?? undefined) ?? "",
      resolvedThinkingEnabled,
    )
      ? clampTemperature(instance.temperature)
      : null,
    fastMode: instance.fastMode,
    stateInPromptEnabled: instance.stateInPromptEnabled,
    webContextFieldMapping: instance.webContextFieldMapping ?? {},
    datetimeInjectionEnabled: instance.datetimeInjectionEnabled,
    datetime: resolveDatetimeSettings(instance),
    dedupSimilarityThreshold: resolveDedupSimilarityThreshold(instance),
    messageTimings: resolveMessageTimings(instance),
    cacheConfig: {
      enabled: instance.cacheEnabled,
      ttl: instance.cacheTtl === "5m" ? "5m" : "1h",
      userTurn: instance.cacheUserTurn,
    },
    intermediateText: isIntermediateTextPolicy(instance.intermediateText) ? instance.intermediateText : null,
    a2aEnabled: instance.a2aEnabled,
    toolResultsInHistoryEnabled: instance.toolResultsInHistoryEnabled,
    toolHistoryReplay: instance.toolHistoryReplay === "exact" ? "exact" : "compact",
    debugEnabled: instance.debugEnabled,
    attachmentStorageEnabled: instance.attachmentStorageEnabled,
    optout: {
      enabled: instance.optoutEnabled,
      stopKeywords: instance.optoutStopKeywords,
      resumeKeywords: instance.optoutResumeKeywords,
      closingMessage: instance.optoutClosingMessage,
      resumeMessage: instance.optoutResumeMessage,
      injectPromptHint: instance.optoutInjectPromptHint,
    },
    stt: { provider: sttProvider, credentials: sttCredentials },
  };

  return { config, known: true };
}
