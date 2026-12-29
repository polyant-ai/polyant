// SPDX-License-Identifier: AGPL-3.0-or-later

import { Client } from "langsmith";
import * as ai from "ai";
import {
  wrapAISDK,
  createLangSmithProviderOptions,
  convertMessageToTracedFormat,
} from "langsmith/experimental/vercel";
import { LANGSMITH_API_URLS, type LangSmithRegion } from "./langsmith-regions.js";

export interface LangSmithConfig {
  apiKey: string;
  project: string;
  region: LangSmithRegion;
  /** Needed by a key that is not tied to one workspace; null lets LangSmith use the key's own. */
  workspaceId: string | null;
}

/** Context for grouping traces by conversation/instance. */
export interface TraceContext {
  conversationId?: string;
  instanceId?: string;
  /** When "service", thread_id gets a "-service" suffix to separate from conversation traces. */
  callType?: "conversation" | "service";
  /** What a service call is for (title, summary, memory…). */
  purpose?: string;
  /** Provider name (e.g. "openai") — used for ls_provider metadata and cost. */
  providerName?: string;
  /** Resolved model ID (e.g. "gpt-5-mini") — used for ls_model_name metadata and cost. */
  modelId?: string;
  /**
   * Agent-to-agent call metadata. When present, added to the LangSmith trace
   * so the UI can correlate caller and callee runs in the call chain.
   */
  agentCall?: {
    callerSlug: string;
    callerConversationId: string;
    parentTraceId?: string;
    depth: number;
  };
}

/** In-memory cache for LangSmith clients keyed by region, workspace and apiKey. */
const clientCache = new Map<string, Client>();

export function getClient({ apiKey, region, workspaceId }: Omit<LangSmithConfig, "project">): Client {
  const cacheKey = `${region}:${workspaceId ?? ""}:${apiKey}`;
  let client = clientCache.get(cacheKey);
  if (!client) {
    // Both always explicit: left out, the client reads LANGSMITH_ENDPOINT and
    // LANGSMITH_WORKSPACE_ID from the process. An empty workspace sends no header.
    client = new Client({ apiKey, apiUrl: LANGSMITH_API_URLS[region], workspaceId: workspaceId ?? "" });
    clientCache.set(cacheKey, client);
  }
  return client;
}

type LangSmithSdk = ReturnType<typeof wrapAISDK<typeof ai>>;
type TracingConfig = Parameters<typeof wrapAISDK>[1];
type TracedParams = { providerOptions?: Record<string, unknown> };

/**
 * Run an AI SDK call under the trace its `providerOptions.langsmith` asks for:
 * hierarchical, with child runs for each LLM call and tool execution.
 *
 * The options leave the call and reach the wrapper as its own configuration,
 * because the wrapper records every call parameter as the input of the trace,
 * and they hold the client with its API key.
 *
 * A call without them goes to the SDK directly: the wrapper does not trace it,
 * but it would still wrap the model in a middleware that pipes every stream
 * part through one more TransformStream and collects them all for a trace
 * that is never sent, a measurable share of the engine's CPU on every turn.
 */
function traced<R>(params: TracedParams, call: (sdk: LangSmithSdk | typeof ai, params: never) => R): R {
  const { langsmith, ...providerOptions } = params.providerOptions ?? {};
  if (langsmith === undefined) return call(ai, params as never);
  return call(wrapAISDK(ai, langsmith as TracingConfig), { ...params, providerOptions } as never);
}

export const tracedGenerateText = ((params: TracedParams) =>
  traced(params, (sdk, p) => sdk.generateText(p))) as LangSmithSdk["generateText"];
export const tracedStreamText = ((params: TracedParams) =>
  traced(params, (sdk, p) => sdk.streamText(p))) as LangSmithSdk["streamText"];

/**
 * Build processOutputs callback that formats output for LangSmith display.
 *
 * Token/cost reporting is intentionally omitted from the parent run —
 * wrapAISDK's middleware already captures tokens on child LLM runs.
 * Reporting on both levels caused double-counting in LangSmith's
 * thread-level aggregation.
 */
function buildProcessOutputs() {
  return async (outputs: { outputs?: Record<string, unknown> }) => {
    try {
      const out = outputs?.outputs;
      if (!out) return outputs;

      // Format output for LangSmith display (mimic wrapAISDK defaults).
      // generateText: steps array available synchronously
      // streamText: content/text may be Promises
      let content: unknown;
      if (Array.isArray(out.steps)) {
        const lastStep = (out.steps as { content?: unknown }[]).at(-1);
        content = lastStep?.content ?? out.text;
      } else {
        content = out.content;
        if (content instanceof Promise) content = await content;
        if (content == null) {
          content = out.text;
          if (content instanceof Promise) content = await content;
        }
      }

      if (content != null && typeof content === "string") {
        return convertMessageToTracedFormat({
          content,
          role: "assistant",
        });
      }
    } catch {
      // Never break tracing if output formatting fails
    }
    return outputs;
  };
}

/**
 * Build providerOptions.langsmith for a single AI SDK call.
 * Sets up tracing with conversation/instance metadata and output formatting.
 * Service calls (title, summary, memory) get a separate thread_id suffix.
 * When LangSmith is not configured, this function should not be called —
 * the gateway skips it, resulting in zero tracing overhead.
 */
export function buildLangSmithProviderOptions(
  config: LangSmithConfig,
  context?: TraceContext,
): Record<string, unknown> {
  const client = getClient(config);

  const metadata: Record<string, string> = {};
  if (context?.conversationId) {
    metadata.conversation_id = context.conversationId;
    metadata.thread_id = context.callType === "service"
      ? `${context.conversationId}-service`
      : context.conversationId;
  }
  if (context?.instanceId) {
    metadata.instance_id = context.instanceId;
  }
  if (context?.purpose) {
    metadata.purpose = context.purpose;
  }
  if (context?.agentCall) {
    metadata.caller_slug = context.agentCall.callerSlug;
    metadata.parent_conversation_id = context.agentCall.callerConversationId;
    metadata.agent_call_depth = String(context.agentCall.depth);
    if (context.agentCall.parentTraceId) {
      metadata.parent_trace_id = context.agentCall.parentTraceId;
    }
  }
  // NOTE: ls_provider + ls_model_name intentionally omitted.
  // They trigger LangSmith's internal auto-pricing on child LLM runs,
  // which uses pricing tables that differ from our config.ts.
  // Token/cost tracking is handled by our local ai_logs table instead.

  return createLangSmithProviderOptions({
    client,
    project_name: config.project,
    tracingEnabled: true,
    metadata,
    processOutputs: buildProcessOutputs(),
  });
}
