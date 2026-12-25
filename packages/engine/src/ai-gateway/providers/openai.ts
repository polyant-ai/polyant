// SPDX-License-Identifier: AGPL-3.0-or-later

import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel, type ModelMessage, type SystemModelMessage } from "ai";
import { createProvider, joinSystemText, type PrepareMessages } from "./base.js";
import { withProviderCacheMarker } from "./prompt-caching.js";
import { isThinkingCapable } from "../config.js";
import { getModelCapabilities } from "../model-catalog.js";

/**
 * The Responses API keeps every response for 30 days unless the request says
 * `store: false`. The engine sends the whole conversation each time and never
 * reads a stored response back, so nothing is left there. Set on the model, not
 * in the gateway, so that a call made straight on the adapter is covered too.
 * Without storage the SDK asks for the encrypted reasoning and replays it
 * between the steps of a turn.
 */
function withoutStorage(model: Parameters<typeof wrapLanguageModel>[0]["model"]): ReturnType<typeof wrapLanguageModel> {
  return wrapLanguageModel({
    model,
    middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai: { store: false } } } }),
  });
}

const BREAKPOINT = { promptCacheBreakpoint: { mode: "explicit" as const } };

/**
 * From GPT-5.6 OpenAI writes the cache at message endings, and a later request
 * reads only a prefix that ends where one was written. The turn's `<context>`
 * block closes the user message and is gone from the next request, and the
 * conversation's own system text closes the system message, so neither ending
 * comes back. Two explicit breakpoints, added to the automatic one, close a
 * prefix where a later request has the same boundary:
 *  - the agent's system text, sent apart from the conversation's own
 *    (`systemTail`), so that every turn and conversation of the agent reads it;
 *  - the user's own words, when other parts follow them. In the next turn the
 *    message ends there, and OpenAI looks up earlier message endings by itself.
 * Joined, the two system messages are the text `joinSystemText` makes.
 *
 * Single-use messages are never read back, and a cache write costs more than
 * plain input: the automatic breakpoint is turned off and only the agent's
 * system text keeps one.
 */
export const applyOpenAIPromptCaching: PrepareMessages = ({ system, systemTail, messages, modelId, singleUse }) => {
  if (!getModelCapabilities("openai", modelId)?.cacheBreakpoints) {
    return { instructions: joinSystemText(system, systemTail), messages };
  }
  const prompt = singleUse
    ? { messages, providerOptions: { openai: { promptCacheOptions: { mode: "explicit" } } } }
    : { messages: markUserWords(messages) };
  if (!system) return { instructions: joinSystemText(system, systemTail), ...prompt };
  const marked = withProviderCacheMarker({ role: "system", content: system }, "openai", BREAKPOINT) as SystemModelMessage;
  return {
    instructions: systemTail ? [marked, { role: "system", content: `\n\n${systemTail}` }] : marked,
    ...prompt,
  };
};

/** Marks the text that opens the current user message, when other parts follow it. */
function markUserWords(messages: ModelMessage[]): ModelMessage[] {
  const current = messages.at(-1);
  if (current?.role !== "user" || typeof current.content === "string") return messages;
  const [words, ...rest] = current.content;
  if (words?.type !== "text" || rest.length === 0) return messages;
  const marked = { ...words, providerOptions: { ...words.providerOptions, openai: { ...words.providerOptions?.openai, ...BREAKPOINT } } };
  return [...messages.slice(0, -1), { ...current, content: [marked, ...rest] }];
}

export const OpenAIProvider = createProvider("openai", (modelId, apiKeys) => {
  const apiKey = apiKeys?.openai;
  if (!apiKey) {
    throw new Error("OpenAI API key not configured for this instance. Set it in the agent's Model section, under Conversation.");
  }
  const factory = createOpenAI({ apiKey });

  // Reasoning-capable models (o-series + gpt-5 family) MUST be routed through
  // the OpenAI Responses API when used with reasoning_effort + tools — the
  // legacy /v1/chat/completions endpoint rejects those payloads with:
  //   "Function tools with reasoning_effort are not supported for gpt-5.* in
  //    /v1/chat/completions. Please use /v1/responses instead."
  // The Vercel AI SDK exposes the Responses API via `factory.responses()`.
  if (isThinkingCapable("openai", modelId)) {
    return withoutStorage(factory.responses(modelId));
  }

  // v6 removed the factory-level `structuredOutputs` setting and defaults
  // `strictJsonSchema` to true. Our tools use Zod .nullish()/.optional()
  // (incompatible with strict JSON schema), so strict mode is disabled per call
  // via providerOptions.openai.strictJsonSchema=false (see ai-gateway index).
  return withoutStorage(factory(modelId));
}, { prepareMessages: applyOpenAIPromptCaching });

/**
 * Build the `providerOptions.openai` object for a reasoning-enabled call at the
 * requested `level`. The SDK maps `reasoningEffort` → the provider's
 * `reasoning.effort`; non-reasoning models ignore it (and the SDK warns).
 *
 * Reference: https://platform.openai.com/docs/guides/reasoning#reasoning-effort
 */
/**
 * The payload that switches reasoning OFF for a model that reasons by default.
 *
 * Needed from gpt-6 onwards: its default `reasoning_effort` is `medium`, so
 * sending nothing leaves the model thinking through a turn the operator switched
 * thinking off for — the same failure the open-weight providers have, arriving on
 * OpenAI. Driven by the catalog's `reasoningOff`, never by a model-id test.
 */
export function buildOpenAIReasoningOffOptions(): { reasoningEffort: string } {
  return { reasoningEffort: "none" };
}

export function buildOpenAIReasoningOptions(level: string): { reasoningEffort: string } {
  // Forward the level as-is: the gateway (resolveReasoningLevel) has already
  // clamped it to this model's catalog `reasoningLevels` (e.g. gpt-5.x accept
  // `xhigh`, o3 only low/medium/high), so it is always a value the API accepts.
  return { reasoningEffort: level };
}
