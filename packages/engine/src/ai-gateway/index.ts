// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveModel, estimateTurnCostBreakdown, fastSupported, isReasoningAlwaysOn, isThinkingCapable, lowestReasoningLevel, reasoningControlFor, reasoningOffFor, resolveReasoningLevel, wireDialectFor, type CallUsage } from "./config.js";
import { sanitizeMessagesForModel } from "./vision.js";
import { buildOpenAIReasoningOffOptions, buildOpenAIReasoningOptions } from "./providers/openai.js";
import { buildAnthropicThinkingOffOptions, buildAnthropicThinkingOptions } from "./providers/anthropic.js";
import { buildBedrockReasoningOffOptions, buildBedrockReasoningOptions } from "./providers/bedrock.js";
import { getProviderAdapter } from "./providers/registry.js";
import { randomUUID } from "node:crypto";
import { usageCompletedBeforeFailure } from "./providers/base.js";
import { exchangesOf } from "./providers/call-trace.js";
import { currentTurn } from "../request-path/turn-scope.js";
import { recordExchanges } from "../request-path/exchange.store.js";
import { buildCompatibleReasoningOptions } from "./providers/openai-compatible-reasoning.js";
import { aiLogger, classifyProviderError } from "./logger.js";
import { buildLangSmithProviderOptions } from "./langsmith.js";
import type { AILogEntry, ChatRequest, ChatResponse, ChatStreamResult, ProviderAdapter, ServicePurpose } from "./types.js";
import { pipelineLog } from "../utils/pipeline-logger.js";
import {
  emitFromChatResponse,
  tapAndForwardFullStream,
  type BusContext,
} from "../activity-stream/bus-emitter.js";
import { DEFAULT_PROVIDER } from "./model-catalog.js";
import { type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { resolveInstanceMeta } from "../instances/instance-meta.js";
import { createLogger } from "../utils/create-logger.js";
import { config as processConfig } from "../config.js";

const log = createLogger();


let initialized = false;

export function initAIGateway(db?: unknown) {
  if (initialized) return;

  aiLogger.initialize(db as Parameters<typeof aiLogger.initialize>[0]);
  initialized = true;

  log.info("ai-gateway", "AI Gateway initialized");
}

/* ------------------------------------------------------------------ */
/*  Shared helpers                                                     */
/* ------------------------------------------------------------------ */

interface CallConfig {
  provider: ProviderAdapter;
  providerName: string;
  modelId: string;
  providerOptions: Record<string, Record<string, unknown>> | undefined;
}

function resolveCallConfig(
  request: ChatRequest,
  options?: ChatCallOptions,
): CallConfig {
  const providerName = request.provider ?? DEFAULT_PROVIDER;
  const provider = getProviderAdapter(providerName);
  if (!provider) {
    throw new Error(`Provider "${providerName}" not configured`);
  }

  const modelId = request.model ?? resolveModel(providerName, request.tier);

  pipelineLog.llmCall(options?.instanceId ?? "", request.tier, modelId, !!request.tools);

  // Build LangSmith providerOptions when tracing is enabled
  let providerOptions = request.providerOptions;
  if (request.langsmith) {
    const lsOptions = buildLangSmithProviderOptions(request.langsmith, {
      conversationId: options?.conversationId,
      instanceId: options?.instanceId,
      callType: options?.callType,
      purpose: options?.purpose,
      providerName,
      modelId,
      agentCall: options?.agentCallMetadata,
    });
    providerOptions = { ...providerOptions, langsmith: lsOptions as Record<string, unknown> };
  }

  // Inject the thinking/reasoning configuration when requested, keyed on the
  // catalog's `wireDialect` and NOT on the provider name — so a new provider is a
  // catalog row and costs no branch here. Gated on isThinkingCapable for ALL
  // dialects (defense-in-depth): config-resolver already clears a stale
  // `thinking=true` for a non-capable model, but gating here too guarantees the
  // ai-gateway boundary never sends thinking config to a model that would ignore
  // it (OpenAI/Anthropic) or hard-reject it (Bedrock's ValidationException, like
  // the cachePoint). Anthropic also needs the interleaved beta header, set
  // unconditionally on the AnthropicProvider factory. The 1P shapes are mapped per
  // family in the build* helpers via the catalog's reasoningControl
  // (adaptive+effort / budget / effort).
  //
  // The openai-compatible dialect is the one that also runs with thinking OFF:
  // its hybrid models reason BY DEFAULT, so "off" is an explicit payload rather
  // than an omission (see buildCompatibleReasoningOptions).
  //
  // Clamp the requested level to what THIS model accepts (per the catalog's
  // live-verified reasoningLevels) — a stale/out-of-range effort (e.g. xhigh on o3,
  // max on gpt-oss) would otherwise 400. Falls back to "medium" (universally valid).
  //
  // A model that reasons on every call (`reasoningAlwaysOn`) has no off: with
  // thinking off it gets the ON payload at the lowest level it accepts, so
  // "off" means "as little as possible" on every dialect instead of the
  // model's own default effort.
  const alwaysOn = isReasoningAlwaysOn(providerName, modelId);
  const thinkingOn = !!request.thinking || alwaysOn;
  const thinkingLevel = request.thinking || !alwaysOn
    ? resolveReasoningLevel(providerName, modelId, request.thinkingLevel ?? "medium")
    : lowestReasoningLevel(providerName, modelId);
  const dialect = wireDialectFor(providerName);
  const thinkingCapable = isThinkingCapable(providerName, modelId);
  // Whether thinking OFF is a payload rather than an omission. It used to be an
  // omission on every 1P model, and stopped being one with gpt-6 (default effort
  // `medium`) and Claude Opus 5 / Sonnet 5 / Sonnet 5.5 (adaptive when the
  // parameter is omitted): those
  // reason through a turn the operator switched thinking off for unless we say
  // so. The openai-compatible dialect always enters, because its builder decides
  // both directions from the same catalog data.
  const reasoningOff = alwaysOn ? undefined : reasoningOffFor(providerName, modelId);
  if (thinkingCapable && (thinkingOn || dialect === "openai-compatible" || reasoningOff)) {
    const off = !thinkingOn;
    const options: Record<string, unknown> | undefined =
      dialect === "anthropic"
        ? off
          ? buildAnthropicThinkingOffOptions(reasoningOff)
          : buildAnthropicThinkingOptions(thinkingLevel, reasoningControlFor(providerName, modelId) === "adaptive")
        : dialect === "openai"
          ? off
            ? buildOpenAIReasoningOffOptions()
            : buildOpenAIReasoningOptions(thinkingLevel)
          : dialect === "bedrock"
            ? off
              ? buildBedrockReasoningOffOptions(reasoningOff)
              : buildBedrockReasoningOptions(thinkingLevel, reasoningControlFor(providerName, modelId) ?? "budget")
            : dialect === "openai-compatible"
              ? buildCompatibleReasoningOptions({
                  provider: providerName,
                  modelId,
                  thinking: thinkingOn,
                  level: thinkingLevel,
                })
              : undefined;
    // The compatible builder returns {} for a model with no off-switch; merging an
    // empty object would still create the provider namespace, which is harmless but
    // noisy in a captured debug payload.
    if (options && Object.keys(options).length > 0) {
      providerOptions = {
        ...providerOptions,
        [providerName]: {
          ...(providerOptions?.[providerName] ?? {}),
          ...options,
        } as Record<string, unknown>,
      };
    }
  }

  // Fast mode, only on a model the catalog prices in it: an agent can keep the
  // setting after moving to a model without one, which would reject it.
  if (request.fast && fastSupported(providerName, modelId)) {
    const fastOption =
      dialect === "anthropic" ? { speed: "fast" } : dialect === "openai" ? { serviceTier: "fast" } : undefined;
    if (fastOption) {
      providerOptions = {
        ...providerOptions,
        [providerName]: { ...(providerOptions?.[providerName] ?? {}), ...fastOption },
      };
    }
  }

  // v6: OpenAI's `strictJsonSchema` defaults to true; our tools use Zod
  // .nullish()/.optional() schemas (incompatible with strict mode). v4 disabled
  // this via the now-removed factory option `structuredOutputs:false` — we opt
  // out per call here so non-strict tool schemas keep validating.
  if (providerName === "openai") {
    providerOptions = {
      ...providerOptions,
      openai: {
        ...(providerOptions?.openai ?? {}),
        strictJsonSchema: false,
      } as Record<string, unknown>,
    };
  }

  return { provider, providerName, modelId, providerOptions };
}

/**
 * Options shared by chat() and chatStream(). A service call names what it is
 * for; the purpose is recorded on the call's row and trace.
 */
export type ChatCallOptions = ChatCallContext &
  ({ callType?: "conversation"; purpose?: never } | { callType: "service"; purpose: ServicePurpose });

interface ChatCallContext {
  conversationId?: string;
  /**
   * The assistant message of the turn the call belongs to. The agent's own
   * calls pass it; any other call inside a turn takes it from the turn scope
   * (request-path/turn-scope.ts).
   */
  messageId?: string;
  instanceId?: InstanceSlug;
  agentId?: InstanceUuid;
  /**
   * Agent-to-agent call metadata forwarded from IncomingMessage.metadata.agentCall.
   * When present, enriches the LangSmith trace with caller identity so the UI
   * can display the parent→child call chain.
   */
  agentCallMetadata?: {
    callerSlug: string;
    callerConversationId: string;
    parentTraceId?: string;
    depth: number;
  };
}

/** Total reasoning content size, in characters, for analytics. */
function reasoningCharCount(response: ChatResponse): number {
  if (!response.reasoning) return 0;
  let n = 0;
  for (const r of response.reasoning) {
    if (r.type === "text") n += r.text.length;
    else if (r.type === "redacted") n += r.data.length;
  }
  return n;
}

/**
 * How many prompt tokens each conversation's latest answered turn call left
 * in the provider's cache (read plus written), on that model, so the next call
 * of the conversation can be priced as reading them when it is aborted in
 * flight and never reports usage. Service calls (title, summary, memory) have
 * prompts of their own and never read the turn's prefix, so they neither set
 * nor read it. Per process and bounded: an estimate, not a ledger.
 */
const cachedPrefixByConversation = new Map<string, number>();
const CACHED_PREFIX_CONVERSATIONS = 10_000;

/** The key of a conversation's cached prefix on a model, or undefined for a call that has none. */
function cachedPrefixKey(modelId: string, options: ChatCallOptions | undefined): string | undefined {
  if (!options?.conversationId || options.callType === "service") return undefined;
  return `${options.agentId ?? ""}\u0000${modelId}\u0000${options.conversationId}`;
}

function rememberCachedPrefix(key: string | undefined, response: ChatResponse): void {
  if (!key) return;
  const last = response.steps.at(-1);
  const prefix = last && last.promptTokens !== undefined
    ? (last.cachedInputTokens ?? 0) + (last.cacheCreationInputTokens ?? 0)
    : (response.usage.cachedInputTokens ?? 0) + (response.usage.cacheCreationInputTokens ?? 0);
  cachedPrefixByConversation.delete(key);
  cachedPrefixByConversation.set(key, prefix);
  if (cachedPrefixByConversation.size > CACHED_PREFIX_CONVERSATIONS) {
    cachedPrefixByConversation.delete(cachedPrefixByConversation.keys().next().value!);
  }
}

function logAndRecordUsage(
  config: { providerName: string; modelId: string },
  request: ChatRequest,
  response: ChatResponse,
  options: ChatCallOptions | undefined,
  path: CallPath,
): void {
  rememberCachedPrefix(cachedPrefixKey(config.modelId, options), response);
  pipelineLog.llmResponse(
    options?.instanceId ?? "",
    config.modelId,
    { prompt: response.usage.promptTokens, completion: response.usage.completionTokens },
    response.durationMs,
    response.steps?.reduce((acc, s) => acc + s.toolCalls.length, 0) ?? 0,
  );

  const cost = estimateTurnCostBreakdown(
    config.providerName,
    config.modelId,
    response.usage,
    stepCalls(response.steps),
  );
  // Propagate the split up to the pipeline (persisted per-message on pipeline_traces).
  response.cost = cost;
  // Echo the requested thinking / temperature so the pipeline can persist them
  // per-message for debug/analysis.
  response.thinking = request.thinking ?? false;
  response.temperature = request.temperature;

  aiLogger.log(withPath(withPurpose(
    aiLogger.createEntry(
      config.providerName,
      config.modelId,
      request.tier,
      request.thinking ?? false,
      response.usage.promptTokens,
      response.usage.completionTokens,
      response.usage.totalTokens,
      cost.total,
      response.durationMs,
      reasoningCharCount(response),
      response.steps.length,
      options?.conversationId,
      options?.agentId,
      options?.callType,
      response.usage.cachedInputTokens,
      response.usage.cacheCreationInputTokens,
      response.streamErrorKind ? "error" : "ok",
      response.streamErrorKind,
    ),
    options,
  ), path));
  keepExchanges(path, options, response.exchanges);
}

/** A row with the purpose of the service call it records, when the caller named one. */
function withPurpose(entry: AILogEntry, options: ChatCallOptions | undefined): AILogEntry {
  return options?.purpose ? { ...entry, purpose: options.purpose } : entry;
}

/**
 * Where a call sits in its turn's request path: its row id (set up front so the
 * exchanges can point at it), the turn's message, when it started, and the hook
 * or tool run that made it.
 */
interface CallPath {
  id: string;
  startedAt: Date;
  messageId?: string;
  originName?: string;
  parentRef?: string;
  captureExchanges: boolean;
  /**
   * The agent's stable system prompt, for taking it and the tool definitions out
   * of the recorded exchanges. Set only on the agent's own loop: a service call's
   * system text (title, memory, hook) may carry conversation data, which must
   * stay in the row and go with its conversation.
   */
  system?: string;
  /** Whether the call's system prompt and tools may be kept once per agent. */
  dedupe: boolean;
}

function callPath(request: ChatRequest, options: ChatCallOptions | undefined, startedAt: number): CallPath {
  const scope = currentTurn();
  const origin = scope?.origin;
  const messageId = options?.messageId ?? scope?.messageId;
  return {
    id: randomUUID(),
    startedAt: new Date(startedAt),
    ...(messageId ? { messageId } : {}),
    ...(origin ? { originName: origin.name, parentRef: origin.kind === "hook" ? origin.runId : origin.toolCallId } : {}),
    captureExchanges: request.captureDebug === true || scope?.debug === true,
    dedupe: options?.callType !== "service",
    ...(request.system && options?.callType !== "service" ? { system: request.system } : {}),
  };
}

function withPath(entry: AILogEntry, path: CallPath): AILogEntry {
  return {
    ...entry,
    id: path.id,
    startedAt: path.startedAt,
    ...(path.messageId ? { messageId: path.messageId } : {}),
    ...(path.originName ? { originName: path.originName, parentRef: path.parentRef } : {}),
  };
}

function keepExchanges(path: CallPath, options: ChatCallOptions | undefined, exchanges: ChatResponse["exchanges"]): void {
  if (!exchanges?.length) return;
  recordExchanges(
    path.id,
    { messageId: path.messageId, conversationId: options?.conversationId, agentId: options?.agentId, system: path.system, dedupe: path.dedupe },
    exchanges,
  );
}

/** The provider's price of a usage, as the success path prices a response. */
function costOfUsage(
  config: { providerName: string; modelId: string },
  usage: NonNullable<ReturnType<typeof usageCompletedBeforeFailure>>,
): number {
  return estimateTurnCostBreakdown(config.providerName, config.modelId, usage, usage.calls).total;
}

/**
 * Each step's usage as one model call, for a model priced per call. Undefined
 * unless every step reported its prompt: pricing the reported steps alone would
 * drop the rest of the turn's cost, so the turn's total is used instead.
 */
function stepCalls(steps: ChatResponse["steps"]): CallUsage[] | undefined {
  if (steps.length === 0 || steps.some((s) => s.promptTokens === undefined)) return undefined;
  return steps.map((s) => ({
    promptTokens: s.promptTokens ?? 0,
    completionTokens: s.completionTokens ?? 0,
    cachedInputTokens: s.cachedInputTokens,
    cacheCreationInputTokens: s.cacheCreationInputTokens,
    cacheCreation5mInputTokens: s.cacheCreation5mInputTokens,
    fast: s.fast,
  }));
}

/**
 * A turn that dies at the provider used to leave no row at all — "this agent
 * is erroring" was not a question ai_logs could answer. Logged with the usage
 * and cost of the steps the call completed before it failed — a multi-step
 * call that dies at step N was billed for steps 1..N-1 — or zero when it
 * completed none, and with the error's CLASS only, never its message — the
 * message can quote the request, and the request is the prompt.
 *
 * A turn whose `request.abortSignal` is already aborted is not a failure: that
 * abort is the message coordinator preempting an in-flight turn because a
 * follow-up message arrived (`message-coordinator.ts`'s cancel-and-restart).
 * It is the routine path — it happens every time a user sends a second message
 * before the first reply lands — so it is never an `error`, which would make
 * the failure rate measure how often people type quickly. But the model calls
 * it had already made were billed, so when there are any, the turn is logged
 * as `aborted` with their usage and cost: sums of cost and tokens count it,
 * counts of answered and failed calls do not. A model call aborted in flight
 * had reached the provider, which bills its prompt although no usage comes
 * back: the row adds the provider's estimate of that prompt, read from cache
 * up to what the conversation's previous call left there, and is marked
 * `in_flight`. A turn aborted before any model call started cost nothing and
 * writes nothing.
 *
 * A signal aborted by the caller's own deadline (`AbortSignal.timeout`, alone
 * or inside `AbortSignal.any`) carries a `TimeoutError` reason. Nobody
 * preempted that call: the provider was too slow, which is a failure. The
 * provider was still answering the call in flight, though, so a `timeout` row
 * adds its estimate like an aborted one.
 */
function logFailedCall(
  config: { providerName: string; modelId: string },
  request: ChatRequest,
  err: unknown,
  options: ChatCallOptions | undefined,
  durationMs: number,
  path: CallPath,
): void {
  const usage = usageCompletedBeforeFailure(err);
  const signal = request.abortSignal;
  const timedOut = signal?.aborted === true && (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
  const aborted = signal?.aborted === true && !timedOut;
  if (aborted && !usage) return;
  keepExchanges(path, options, exchangesOf(err));
  const errorKind = aborted ? null : timedOut ? "timeout" : classifyProviderError(err);
  // Aborted or timed out, the call in flight had the prompt and was billed for it.
  const billedInFlight = aborted || errorKind === "timeout";
  const inFlight = billedInFlight && usage?.inFlight ? inFlightCall(usage.inFlight.promptTokens, cachedPrefixKey(config.modelId, options)) : undefined;
  const cost = (usage ? costOfUsage(config, usage) : 0) + (inFlight ? costOfUsage(config, inFlight) : 0);
  const promptTokens = (usage?.promptTokens ?? 0) + (inFlight?.promptTokens ?? 0);
  aiLogger.log(withPath(withPurpose(
    aiLogger.createEntry(
      config.providerName,
      config.modelId,
      request.tier,
      request.thinking ?? false,
      promptTokens,
      usage?.completionTokens ?? 0,
      promptTokens + (usage?.completionTokens ?? 0),
      cost,
      durationMs,
      0,
      0,
      options?.conversationId,
      options?.agentId,
      options?.callType,
      (usage?.cachedInputTokens ?? 0) + (inFlight?.cachedInputTokens ?? 0),
      usage?.cacheCreationInputTokens ?? 0,
      aborted ? "aborted" : "error",
      aborted ? (inFlight ? "in_flight" : null) : errorKind,
    ),
    options,
  ), path));
}

/** The usage of a model call aborted in flight: its estimated prompt, read from cache up to the conversation's cached prefix. */
function inFlightCall(promptTokens: number, prefixKey: string | undefined): NonNullable<ReturnType<typeof usageCompletedBeforeFailure>> {
  const cached = Math.min(promptTokens, (prefixKey && cachedPrefixByConversation.get(prefixKey)) || 0);
  const call = { promptTokens, completionTokens: 0, cachedInputTokens: cached, cacheCreationInputTokens: 0, cacheCreation5mInputTokens: 0 };
  return { ...call, calls: [{ ...call, fast: false }] };
}

const SERVICE_CACHE: NonNullable<ChatRequest["cacheConfig"]> = { enabled: true, ttl: "5m" };

/**
 * The cache setting of a service call that names none. The engine's own calls
 * (a title, a summary, a delegated task) each send messages written for that
 * call alone. What a hook or a tool sends through `ctx.ai` is up to its author,
 * and may be a conversation that grows from one call to the next.
 */
function serviceCache(purpose: ServicePurpose): NonNullable<ChatRequest["cacheConfig"]> {
  return purpose === "hook" || purpose === "tool" ? SERVICE_CACHE : { ...SERVICE_CACHE, singleUseMessages: true };
}

/**
 * The request as the provider receives it: the messages this model can read,
 * the resolved provider options, and the defaults for its kind of call where
 * the caller set none (see `config.llm`).
 *
 * Bounds: a single-call service job by its total time; any other call (a
 * conversation turn, a sub-agent), whose tools may run for minutes, by each of
 * its model requests until the provider starts answering; a streamed answer
 * also by the wait for its first chunk and the silence between its chunks.
 * Cache: a service call's prefix is rarely read again within the hour,
 * so it is written at the five-minute lifetime (1.25× input on Anthropic)
 * rather than the default hour (2×).
 */
function providerRequest(
  request: ChatRequest,
  config: CallConfig,
  call: { streamed: boolean; service: ServicePurpose | undefined },
): ChatRequest {
  const llm = processConfig.llm;
  const cacheConfig = request.cacheConfig ?? (call.service ? serviceCache(call.service) : undefined);
  const singleCall = (request.maxSteps ?? 1) <= 1;
  const timeout =
    request.timeout ??
    (call.streamed
      ? { firstChunkMs: llm.streamFirstChunkTimeoutMs, chunkMs: llm.streamChunkTimeoutMs }
      : call.service && singleCall
        ? { totalMs: llm.serviceCallTimeoutMs }
        : undefined);
  const requestTimeoutMs = request.requestTimeoutMs ?? (timeout?.totalMs === undefined ? llm.modelRequestTimeoutMs : undefined);
  return {
    ...request,
    messages: sanitizeMessagesForModel(request.messages, config.providerName, config.modelId),
    providerOptions: config.providerOptions,
    ...(timeout ? { timeout } : {}),
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(cacheConfig ? { cacheConfig } : {}),
    maxRetries: request.maxRetries ?? llm.maxRetries,
  };
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

export async function chat(
  request: ChatRequest,
  options?: ChatCallOptions,
): Promise<ChatResponse> {
  const config = resolveCallConfig(request, options);
  const callStartedAt = Date.now();
  const path = callPath(request, options, callStartedAt);

  let response: ChatResponse;
  try {
    response = await config.provider.chat(
      { ...providerRequest(request, config, { streamed: false, service: options?.purpose }), captureExchanges: path.captureExchanges },
      config.modelId,
    );
  } catch (err) {
    // Exactly one row per failed call: this is the only place chat() invokes
    // the provider, and a thrown error here skips the success log below
    // entirely (no retry loop wraps this — a caller that retries makes a new
    // chat() call, which is correctly a new event).
    logFailedCall(config, request, err, options, Date.now() - callStartedAt, path);
    throw err;
  }

  logAndRecordUsage(config, request, response, options, path);

  // Replay the response steps onto the ActivityBus as a one-shot batch so
  // non-streaming callers (room-engine, webhook-engine, scheduled-tasks)
  // still feed the live activity panel. Fire-and-forget — failures are
  // swallowed by the bus emitter to keep the chat path unaffected.
  //
  // Skip the emit for:
  //   - service-type calls (summary, title, memory extraction, webhook
  //     matcher, internal tool sub-LLMs): they're internals, not part of
  //     the visible turn and would surface as duplicate REPLY/tool events.
  //   - aborted pipelines (cancel-and-restart on the message coordinator):
  //     the cancelled run shouldn't leave events behind for the user.
  if (options?.callType !== "service" && !request.abortSignal?.aborted) {
    void buildBusContext(options).then((ctx) => emitFromChatResponse(response, ctx)).catch(() => undefined);
  }

  return response;
}

export async function chatStream(
  request: ChatRequest,
  options?: ChatCallOptions,
): Promise<ChatStreamResult> {
  const config = resolveCallConfig(request, options);
  const callStartedAt = Date.now();
  const path = callPath(request, options, callStartedAt);

  if (!config.provider.chatStream) {
    throw new Error(`Provider "${config.providerName}" does not support streaming`);
  }

  let stream: ChatStreamResult;
  try {
    stream = await config.provider.chatStream(
      { ...providerRequest(request, config, { streamed: true, service: options?.purpose }), captureExchanges: path.captureExchanges },
      config.modelId,
    );
  } catch (err) {
    // Same exactly-once reasoning as chat(): the request-time failure (before
    // any stream is established) is the only provider call chatStream() makes.
    logFailedCall(config, request, err, options, Date.now() - callStartedAt, path);
    throw err;
  }

  // stream.response settles ONCE (it is a single promise handed back to the
  // caller), so success (.then) and mid-stream failure (.catch) are mutually
  // exclusive — never both, so still exactly one row for this call.
  const wrappedResponse = stream.response
    .then((response) => {
      logAndRecordUsage(config, request, response, options, path);
      return response;
    })
    .catch((err) => {
      logFailedCall(config, request, err, options, Date.now() - callStartedAt, path);
      throw err;
    });

  // Tap the fullStream so live tool-call / reasoning / step-finish events
  // flow onto the ActivityBus while the original consumer still receives
  // every chunk unchanged. The instance metadata comes from the agent's meta
  // cache (instances/instance-meta.ts), invalidated with its config.
  //
  // Service-type calls bypass the tap entirely (same rationale as `chat()`):
  // an internal LLM invocation must not pollute the visible turn timeline.
  const skipBus = options?.callType === "service";
  const busCtxPromise = skipBus ? null : buildBusContext(options);
  const tappedFullStream = (async function* tapped() {
    if (skipBus || busCtxPromise === null) {
      yield* stream.fullStream as AsyncIterable<unknown>;
      return;
    }
    const ctx = await busCtxPromise;
    yield* tapAndForwardFullStream(stream.fullStream, ctx) as AsyncIterable<unknown>;
  })();

  return { textStream: stream.textStream, fullStream: tappedFullStream, response: wrappedResponse };
}

async function buildBusContext(options?: ChatCallOptions): Promise<BusContext> {
  if (!options?.instanceId) {
    return { conversationId: options?.conversationId };
  }
  // Cached and invalidated with the agent's config: this runs on every model
  // call, and a turn makes several. Failures degrade to a context without
  // instance metadata — the event is still emitted.
  const instance = await resolveInstanceMeta(options.instanceId);
  return instance ? { instance, conversationId: options.conversationId } : { conversationId: options.conversationId };
}

export async function shutdown() {
  await aiLogger.shutdown();
}

export type { ChatRequest, ChatResponse, ChatStreamResult, ModelTier } from "./types.js";
