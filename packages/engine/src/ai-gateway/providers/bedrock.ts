// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { claudeThinkingBudget, createProvider, joinSystemText, withoutReasoning, type PrepareMessages } from "./base.js";
import { injectCacheBreakpoints, makeStepMarker, withoutProviderCacheMarker, withProviderCacheMarker } from "./prompt-caching.js";
import { cacheSupported, cacheOnToolMessagesSupported } from "../config.js";
import type { ReasoningToggle } from "../model-catalog.js";

/**
 * Bedrock Converse cache breakpoint. Bedrock uses a `cachePoint` block (via
 * `providerOptions.bedrock.cachePoint`) instead of Anthropic's `cacheControl`;
 * placement is otherwise identical, so it reuses the shared helper. Default TTL
 * is 5 minutes. Bedrock has NO automatic caching, so without this every EU
 * cross-Region turn re-pays the full prompt.
 */
const BEDROCK_CACHE_POINT = { cachePoint: { type: "default" as const } };

/**
 * True when the message carries tool content — a tool result (`role: "tool"`) or
 * an assistant tool call. Amazon Nova rejects a `cachePoint` on either
 * (LIVE-VERIFIED: 400 "extraneous key [cachePoint] is not permitted"), and the
 * marker that lands there is the moving within-turn one, so the failure appears
 * only once an agent actually uses a tool — the first turn of every probe passes.
 */
function carriesToolContent(message: ModelMessage): boolean {
  if (message.role === "tool") return true;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const type = (part as { type?: unknown }).type;
    return type === "tool-call" || type === "tool-result";
  });
}

/**
 * Decorate a message with Bedrock's `cachePoint` marker — shared by both
 * breakpoint paths. Returns the message untouched where the model refuses a
 * marker on tool content: the cost is one lost breakpoint, against a 400 that
 * kills the whole turn.
 */
const markBedrockFor =
  (modelId: string) =>
  (message: ModelMessage): ModelMessage => {
    if (carriesToolContent(message) && !cacheOnToolMessagesSupported("bedrock", modelId)) {
      return message;
    }
    return withProviderCacheMarker(message, "bedrock", BEDROCK_CACHE_POINT);
  };

/**
 * Inject Bedrock `cachePoint` breakpoints (tools+system and history) for
 * cache-capable models only. Exported for unit testing; wired via
 * `createProvider`'s `prepareMessages` hook.
 *
 * NOTE: the `cachePoint` wire shape is unit-tested but should be validated
 * against a live Bedrock call before trusting the cost dashboard — same caveat
 * class as the Anthropic caching path.
 */
export const applyBedrockPromptCaching: PrepareMessages = (input) => {
  if (!cacheSupported("bedrock", input.modelId)) {
    return { instructions: joinSystemText(input.system, input.systemTail), messages: input.messages };
  }
  return injectCacheBreakpoints(input, markBedrockFor(input.modelId));
};

/** A tool's output as the model would read it; an attachment is named, never inlined. */
function outputAsText({ output }: ToolResultPart): string {
  switch (output.type) {
    case "text":
    case "error-text": return output.value;
    case "json":
    case "error-json": return JSON.stringify(output.value);
    case "content": return output.value.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
    default: return "[not run]";
  }
}

/**
 * Tool calls and results as text of the user's side. Converse has no "none"
 * tool choice: the SDK leaves the tool definitions out instead, and with them
 * it deletes every tool call and result, so the model would answer without what
 * its tools found. Reasoning goes too, in every message: its signature is
 * bound to the conversation as it was, which this rewrites.
 */
export function toolContentAsText(messages: ModelMessage[]): ModelMessage[] {
  const calls = new Map<string, ToolCallPart>();
  return messages.flatMap(withoutReasoning).flatMap((message): ModelMessage[] => {
    if (message.role === "assistant" && carriesToolContent(message)) {
      const parts = message.content as Exclude<typeof message.content, string>;
      for (const part of parts) if (part.type === "tool-call") calls.set(part.toolCallId, part);
      const text = parts.filter((part) => part.type === "text" && part.text.trim());
      return text.length > 0 ? [{ ...message, content: text }] : [];
    }
    if (message.role !== "tool") return [message];
    const results = message.content.filter((part) => part.type === "tool-result");
    if (results.length === 0) return [];
    const content = results.map((part) => ({
      type: "text" as const,
      text: `Result of ${part.toolName}(${JSON.stringify(calls.get(part.toolCallId)?.input ?? {})}):\n${outputAsText(part)}`,
    }));
    return [{ ...message, role: "user", content }];
  });
}

/**
 * Moving cache breakpoint for the multi-step loop — marks the last message on
 * each step (from step 1), gated to cache-capable model families so a
 * `cachePoint` never reaches a model that rejects it. Polyant's `cachePoint`
 * names no TTL, so every marker is Bedrock's default 5m and the step marker
 * reuses the same block as the cross-turn one (unlike Anthropic, where the
 * within-turn marker drops to a 5m TTL under a 1h cross-turn one). Wired via
 * `createProvider`'s `stepMarker` hook.
 */
export const bedrockStepMarker = makeStepMarker({
  applyMarker: (message, modelId) => markBedrockFor(modelId)(message),
  clearMarker: (message) => withoutProviderCacheMarker(message, "bedrock", "cachePoint"),
  isCacheCapable: (modelId) => cacheSupported("bedrock", modelId),
});

/**
 * The AWS default credential chain, built once: it resolves credentials from
 * files and metadata endpoints and memoizes them until they expire, which a
 * chain built per call never gets to do.
 */
let defaultCredentialChain: ReturnType<typeof fromNodeProviderChain> | undefined;
const defaultCredentials = () => (defaultCredentialChain ??= fromNodeProviderChain());

export const BedrockProvider = createProvider(
  "bedrock",
  (modelId, apiKeys) => {
    const apiKey = apiKeys?.bedrock_api_key?.trim();
    const accessKeyId = apiKeys?.bedrock_access_key_id?.trim();
    const secretAccessKey = apiKeys?.bedrock_secret_access_key?.trim();
    // The region is PER-AGENT (`aws_provider_region`, surfaced here as
    // `bedrock_region`) and has no deployment-wide fallback: refusing is the
    // point. The `us-east-1` default that used to sit here was silently wrong
    // for this catalog, whose Bedrock tiers are `eu.*` inference profiles that
    // region does not serve — so an agent with no region configured raised a
    // ValidationException per call instead of naming the missing setting. The
    // embedder already refused on the same input (`provider-resolver.ts`); the
    // two halves of one agent now fail the same way.
    const region = apiKeys?.bedrock_region?.trim();
    if (!region) {
      throw new Error(
        "AWS region is required for Bedrock. Set it in the agent's Model section, under Conversation.",
      );
    }

    // Per-instance Bedrock API key (bearer token) is the primary auth path and
    // takes precedence over SigV4 — it bypasses AWS credential signing entirely.
    if (apiKey) {
      return createAmazonBedrock({ apiKey, region })(modelId);
    }

    // Explicit per-instance SigV4 credentials. Otherwise delegate to the AWS SDK
    // default provider chain so ECS task roles, EC2 instance metadata, SSO, shared
    // credentials, and the AWS_BEARER_TOKEN_BEDROCK env var all work —
    // @ai-sdk/amazon-bedrock only reads env vars by default.
    // `apiKey: ""` keeps the SDK from filling the key from
    // AWS_BEARER_TOKEN_BEDROCK: a bearer token outranks SigV4, so the
    // deployment's token would otherwise sign the calls of the agent's own pair.
    if (accessKeyId && secretAccessKey) {
      return createAmazonBedrock({ apiKey: "", accessKeyId, secretAccessKey, region })(modelId);
    }

    return createAmazonBedrock({
      region,
      credentialProvider: defaultCredentials(),
    })(modelId);
  },
  { prepareMessages: applyBedrockPromptCaching, stepMarker: bedrockStepMarker, strictTemplate: true, toolContentAsText },
);

/**
 * Bedrock reasoning takes three shapes on `providerOptions.bedrock.reasoningConfig`,
 * selected by the model's catalog `reasoningControl` (NO model-id regex here — the
 * gateway passes `control` from `reasoningControlFor`):
 *   - "adaptive" (Claude Opus 4.7/4.8, Sonnet 5) → `type:"adaptive"` + maxReasoningEffort.
 *     REJECT the legacy `type:"enabled"` + budgetTokens with a 400 (live-verified).
 *   - "effort" (gpt-oss; MiniMax) → `type:"enabled"` + an EFFORT string (maxReasoningEffort).
 *     gpt-oss honours the level; MiniMax ignores it (always reasons) but accepts the
 *     shape without the warning `budgetTokens` triggers on non-Anthropic models.
 *   - "budget" (Claude 4.6-and-earlier, Haiku/Sonnet 4.x) → `type:"enabled"`
 *     + a token BUDGET (budgetTokens). NOT MiniMax — it is "effort" (see above);
 *     budgetTokens is Anthropic-only and warns on non-Anthropic Bedrock models.
 *
 * Only called for a reasoning-capable Bedrock model (gated by isThinkingCapable
 * upstream) and only when thinking is ON.
 */
export function buildBedrockReasoningOptions(
  level: string,
  control: "effort" | "budget" | "adaptive",
): { reasoningConfig: Record<string, unknown> } {
  // adaptive/effort forward the level as-is — the gateway (resolveReasoningLevel)
  // already clamped it to this model's catalog `reasoningLevels` (adaptive Claude
  // accept up to `max`; gpt-oss only low/medium/high). budget maps to a token
  // preset (budget models expose only the three preset levels).
  if (control === "adaptive") {
    // Adaptive Claude returns its thinking with empty text unless asked for a
    // summary (see `buildAnthropicThinkingOptions`); the SDK forwards `display`.
    return { reasoningConfig: { type: "adaptive", maxReasoningEffort: level, display: "summarized" } };
  }
  if (control === "effort") {
    return { reasoningConfig: { type: "enabled", maxReasoningEffort: level } };
  }
  return {
    reasoningConfig: { type: "enabled", budgetTokens: claudeThinkingBudget(level) },
  };
}

/**
 * The payload that switches thinking OFF for a Claude model on Bedrock that runs
 * adaptive when the parameter is omitted (Sonnet 5, Sonnet 5.5, Opus 5) — the
 * Bedrock twin of `buildAnthropicThinkingOffOptions`, and called only for a row
 * that declares `reasoningOff`.
 *
 * It goes in `additionalModelRequestFields`, which Bedrock forwards to the model
 * verbatim, and not in `reasoningConfig`: the SDK drops `reasoningConfig:
 * {type:"disabled"}` for Claude without writing anything, so the model would
 * keep reasoning (LIVE-VERIFIED 2026-09-29, eu-south-1).
 */
export function buildBedrockReasoningOffOptions(
  toggle: ReasoningToggle | undefined,
): { additionalModelRequestFields: { thinking: { type: "disabled" | "between_tools" } } } {
  return {
    additionalModelRequestFields: {
      thinking: { type: toggle?.via === "thinking-between-tools" ? "between_tools" : "disabled" },
    },
  };
}
