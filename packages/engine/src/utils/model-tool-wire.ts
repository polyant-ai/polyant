// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

const PROVIDER_TOOL_IDENTIFIER = /[^a-zA-Z0-9_-]/g;

/**
 * Convert a canonical tool name to the identifier sent to an LLM provider.
 *
 * Keep ':' mapped to '__' for backward-compatible plugin namespaces, then map
 * every other invalid character. Bedrock, OpenAI, and Anthropic all require
 * `[a-zA-Z0-9_-]+` for tool names.
 */
export function toModelToolName(name: string): string {
  return name.replace(/:/g, "__").replace(PROVIDER_TOOL_IDENTIFIER, "_") || "_";
}

/**
 * Bedrock rejects tool call ids containing any character outside its identifier
 * grammar. Apply the same mapping to calls and results so their pairing holds.
 */
export function sanitizeToolCallId(id: string): string {
  return id.replace(PROVIDER_TOOL_IDENTIFIER, "_") || "_";
}

/**
 * Normalize identifiers in already-built tool messages at the final provider
 * boundary. This protects direct callers that bypass the normal tool registry
 * or persisted-history replay paths.
 *
 * Returns the original array when every identifier is already provider-safe.
 */
export function sanitizeToolWireMessages(messages: ModelMessage[]): ModelMessage[] {
  let changed = false;

  const sanitized = messages.map((message): ModelMessage => {
    if (!Array.isArray(message.content)) return message;

    let messageChanged = false;
    const content = (message.content as unknown[]).map((part) => {
      if (!part || typeof part !== "object") return part;

      const wirePart = part as Record<string, unknown>;
      if (wirePart.type !== "tool-call" && wirePart.type !== "tool-result") return part;

      const toolName = typeof wirePart.toolName === "string"
        ? toModelToolName(wirePart.toolName)
        : wirePart.toolName;
      const toolCallId = typeof wirePart.toolCallId === "string"
        ? sanitizeToolCallId(wirePart.toolCallId)
        : wirePart.toolCallId;

      if (toolName === wirePart.toolName && toolCallId === wirePart.toolCallId) return part;

      messageChanged = true;
      return { ...wirePart, toolName, toolCallId };
    });

    if (!messageChanged) return message;
    changed = true;
    return { ...message, content } as unknown as ModelMessage;
  });

  return changed ? sanitized : messages;
}

/** What `fitHistoryToolNames` needs to know about the tools this turn equips. */
export interface HistoryToolNames {
  /** The longest tool name the agent's provider accepts. */
  maxNameLength: number;
  /** The key a tool is equipped under this turn, by a key it had under another limit. */
  renamed: Record<string, string>;
}

/**
 * Name the history's tool calls and results the way this turn can send them.
 *
 * A stored turn holds the key the model called then. When the agent has since
 * moved to a provider with a shorter limit (Bedrock: 64, on `ToolUseBlock.name`
 * as on the tool spec), a key that fit before is now rejected with the whole
 * request. Only a key over the limit is touched: if this turn equips its tool
 * under another name, it gets that name; otherwise (its tool is no longer
 * equipped, or the key was cut at 128 without a hash before #424) it is cut to
 * the limit and ends with `_` plus 8 hex digits of its SHA-256, so a call and
 * its result keep one name and two cut keys stay two. A key that fits stays as
 * it is, so the replayed bytes don't depend on which servers answer this turn.
 *
 * Returns the original array when every name already fits.
 */
export function fitHistoryToolNames(messages: ModelMessage[], names: HistoryToolNames): ModelMessage[] {
  const fit = (name: string): string => {
    if (name.length <= names.maxNameLength) return name;
    const current = Object.hasOwn(names.renamed, name) ? names.renamed[name] : name;
    if (current.length <= names.maxNameLength) return current;
    const hash = createHash("sha256").update(current).digest("hex").slice(0, 8);
    return `${current.slice(0, names.maxNameLength - hash.length - 1)}_${hash}`;
  };
  let changed = false;
  const fitted = messages.map((message): ModelMessage => {
    if (!Array.isArray(message.content)) return message;
    let messageChanged = false;
    const content = (message.content as unknown[]).map((part) => {
      if (!part || typeof part !== "object") return part;
      const wirePart = part as Record<string, unknown>;
      if (wirePart.type !== "tool-call" && wirePart.type !== "tool-result") return part;
      if (typeof wirePart.toolName !== "string") return part;
      const toolName = fit(wirePart.toolName);
      if (toolName === wirePart.toolName) return part;
      messageChanged = true;
      return { ...wirePart, toolName };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...message, content } as unknown as ModelMessage;
  });
  return changed ? fitted : messages;
}
