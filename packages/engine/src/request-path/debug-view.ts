// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LlmDebugPayload } from "../conversations/schema.js";

/**
 * The message Debug panel shows `{ system, messages, tools }` as the model read
 * them. Debug mode no longer stores that view; it is rebuilt here from the raw
 * request of a recorded model exchange (already rehydrated by `readExchanges`).
 *
 * The request has whatever shape the provider adapter sent, so the format is
 * recognised from the request itself, with `ai_logs.provider` as a tie-breaker.
 * Parts the converter does not recognise stay in the output as they were.
 */

type Rec = Record<string, unknown>;
type Format = "stand-in" | "responses" | "bedrock" | "chat" | "anthropic";

const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** A tool call's arguments arrive as JSON text on some wires; the view shows them as a value. */
function parseArgs(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
}

function hasUntypedBlocks(messages: unknown[]): boolean {
  return messages.some(
    (m) => isRec(m) && Array.isArray(m.content) && m.content.some((b) => isRec(b) && b.type === undefined && ("text" in b || "toolUse" in b || "toolResult" in b || "reasoningContent" in b)),
  );
}

function detectFormat(request: Rec, provider: string | undefined): Format {
  const p = (provider ?? "").toLowerCase();
  if (Array.isArray(request.prompt) && !Array.isArray(request.messages)) return "stand-in";
  if (request.instructions !== undefined || request.input !== undefined) return "responses";
  const messages = Array.isArray(request.messages) ? request.messages : [];
  if (request.toolConfig !== undefined || Array.isArray(request.system) && request.system.some((b) => isRec(b) && b.type === undefined) || hasUntypedBlocks(messages)) return "bedrock";
  if (p.includes("bedrock") && !p.includes("anthropic")) return "bedrock";
  const chatLike =
    messages.some((m) => isRec(m) && (m.role === "system" || m.role === "developer" || m.role === "tool" || Array.isArray(m.tool_calls))) ||
    (Array.isArray(request.tools) && request.tools.some((t) => isRec(t) && isRec(t.function)));
  if (chatLike && request.system === undefined) return "chat";
  return "anthropic";
}

/** Text blocks of a system array, joined as `joinSystemText` joins them; markers are skipped. */
function joinBlocks(blocks: unknown[]): string {
  return blocks.flatMap((b) => (isRec(b) && typeof b.text === "string" ? [b.text] : [])).join("\n\n");
}

function toolOf(t: unknown): LlmDebugPayload["tools"][number] | null {
  if (!isRec(t)) return null;
  const inner = isRec(t.function) ? t.function : isRec(t.toolSpec) ? t.toolSpec : t;
  const name = str(inner.name);
  if (name === undefined) return null;
  let parameters = inner.parameters ?? inner.input_schema ?? inner.inputSchema;
  if (isRec(parameters) && Object.keys(parameters).length === 1 && "json" in parameters) parameters = parameters.json;
  return {
    name,
    ...(typeof inner.description === "string" ? { description: inner.description } : {}),
    ...(parameters !== undefined && parameters !== null ? { parameters } : {}),
  };
}

function toolsOf(request: Rec): LlmDebugPayload["tools"] {
  const list = Array.isArray(request.tools) ? request.tools : isRec(request.toolConfig) && Array.isArray(request.toolConfig.tools) ? request.toolConfig.tools : [];
  // A definition without a name (a cache marker, a provider tool) is kept as it is.
  return list.flatMap((t) => (isRec(t) && isRec(t.cachePoint) ? [] : [toolOf(t) ?? (t as LlmDebugPayload["tools"][number])]));
}

interface Message {
  role: string;
  content: unknown;
}

/** Appends parts to the last message when it has the same role, so one assistant turn stays one message. */
class Thread {
  readonly list: Message[] = [];
  push(role: string, parts: unknown[]): void {
    if (parts.length === 0) return;
    const last = this.list[this.list.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) last.content.push(...parts);
    else this.list.push({ role, content: [...parts] });
  }
  add(message: unknown): void {
    this.list.push(message as Message);
  }
}

const text = (t: string) => ({ type: "text", text: t });

function anthropicMessages(messages: unknown[]): unknown[] {
  const out = new Thread();
  const names = new Map<string, string>();
  for (const m of messages) {
    if (!isRec(m) || (m.role !== "user" && m.role !== "assistant")) {
      out.add(m);
      continue;
    }
    if (typeof m.content === "string") {
      out.add({ role: m.role, content: m.content });
      continue;
    }
    if (!Array.isArray(m.content)) {
      out.add(m);
      continue;
    }
    const parts: unknown[] = [];
    const results: unknown[] = [];
    for (const b of m.content) {
      if (!isRec(b)) parts.push(b);
      else if (b.type === "text" && typeof b.text === "string") parts.push(text(b.text));
      else if (b.type === "thinking" && typeof b.thinking === "string") parts.push({ type: "reasoning", text: b.thinking });
      else if (b.type === "tool_use") {
        if (typeof b.id === "string" && typeof b.name === "string") names.set(b.id, b.name);
        parts.push({ type: "tool-call", toolCallId: b.id, toolName: b.name, input: b.input });
      } else if (b.type === "tool_result") {
        const name = typeof b.tool_use_id === "string" ? names.get(b.tool_use_id) : undefined;
        results.push({ type: "tool-result", toolCallId: b.tool_use_id, ...(name ? { toolName: name } : {}), output: b.content });
      } else parts.push(b);
    }
    if (results.length > 0) out.list.push({ role: "tool", content: results });
    if (parts.length > 0) out.list.push({ role: m.role, content: parts });
  }
  return out.list;
}

function bedrockMessages(messages: unknown[]): unknown[] {
  const out: unknown[] = [];
  const names = new Map<string, string>();
  for (const m of messages) {
    if (!isRec(m) || !Array.isArray(m.content) || (m.role !== "user" && m.role !== "assistant")) {
      out.push(m);
      continue;
    }
    const parts: unknown[] = [];
    const results: unknown[] = [];
    for (const b of m.content) {
      if (!isRec(b)) parts.push(b);
      else if (typeof b.text === "string") parts.push(text(b.text));
      else if (isRec(b.cachePoint)) continue;
      else if (isRec(b.toolUse)) {
        const u = b.toolUse;
        if (typeof u.toolUseId === "string" && typeof u.name === "string") names.set(u.toolUseId, u.name);
        parts.push({ type: "tool-call", toolCallId: u.toolUseId, toolName: u.name, input: u.input });
      } else if (isRec(b.toolResult)) {
        const r = b.toolResult;
        const name = typeof r.toolUseId === "string" ? names.get(r.toolUseId) : undefined;
        results.push({ type: "tool-result", toolCallId: r.toolUseId, ...(name ? { toolName: name } : {}), output: r.content });
      } else if (isRec(b.reasoningContent) && isRec(b.reasoningContent.reasoningText) && typeof b.reasoningContent.reasoningText.text === "string") {
        parts.push({ type: "reasoning", text: b.reasoningContent.reasoningText.text });
      } else parts.push(b);
    }
    if (results.length > 0) out.push({ role: "tool", content: results });
    if (parts.length > 0) out.push({ role: m.role, content: parts });
  }
  return out;
}

function responsesParts(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((p) => (isRec(p) && (p.type === "input_text" || p.type === "output_text") && typeof p.text === "string" ? text(p.text) : p));
}

function responsesMessages(input: unknown): unknown[] {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) return input === undefined ? [] : [input];
  const out = new Thread();
  const names = new Map<string, string>();
  for (const item of input) {
    if (!isRec(item)) {
      out.add(item);
    } else if (item.type === "function_call") {
      if (typeof item.call_id === "string" && typeof item.name === "string") names.set(item.call_id, item.name);
      out.push("assistant", [{ type: "tool-call", toolCallId: item.call_id, toolName: item.name, input: parseArgs(item.arguments) }]);
    } else if (item.type === "function_call_output") {
      const name = typeof item.call_id === "string" ? names.get(item.call_id) : undefined;
      out.push("tool", [{ type: "tool-result", toolCallId: item.call_id, ...(name ? { toolName: name } : {}), output: item.output }]);
    } else if (item.type === "reasoning" && Array.isArray(item.summary) && item.summary.some((s) => isRec(s) && typeof s.text === "string")) {
      out.push("assistant", [{ type: "reasoning", text: joinBlocks(item.summary) }]);
    } else if ((item.type === undefined || item.type === "message") && typeof item.role === "string") {
      const content = responsesParts(item.content);
      if (item.role === "assistant" && Array.isArray(content)) out.push("assistant", content);
      else out.add({ role: item.role, content });
    } else {
      out.add(item);
    }
  }
  return out.list;
}

function chatMessages(messages: unknown[]): { system: string; messages: unknown[] } {
  const system: string[] = [];
  const out: unknown[] = [];
  const names = new Map<string, string>();
  let leading = true;
  for (const m of messages) {
    if (!isRec(m)) {
      out.push(m);
      leading = false;
      continue;
    }
    if (leading && (m.role === "system" || m.role === "developer")) {
      system.push(typeof m.content === "string" ? m.content : Array.isArray(m.content) ? joinBlocks(m.content) : "");
      continue;
    }
    leading = false;
    if (m.role === "tool") {
      const name = typeof m.tool_call_id === "string" ? names.get(m.tool_call_id) : undefined;
      out.push({ role: "tool", content: [{ type: "tool-result", toolCallId: m.tool_call_id, ...(name ? { toolName: name } : {}), output: m.content }] });
    } else if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      const parts: unknown[] = [];
      const reasoning = str(m.reasoning_content) ?? str(m.reasoning);
      if (reasoning) parts.push({ type: "reasoning", text: reasoning });
      if (typeof m.content === "string" && m.content) parts.push(text(m.content));
      else if (Array.isArray(m.content)) parts.push(...m.content);
      for (const c of m.tool_calls) {
        const fn = isRec(c) && isRec(c.function) ? c.function : undefined;
        if (!isRec(c) || !fn) {
          parts.push(c);
          continue;
        }
        if (typeof c.id === "string" && typeof fn.name === "string") names.set(c.id, fn.name);
        parts.push({ type: "tool-call", toolCallId: c.id, toolName: fn.name, input: parseArgs(fn.arguments) });
      }
      out.push({ role: "assistant", content: parts });
    } else {
      out.push(m);
    }
  }
  return { system: system.join("\n\n"), messages: out };
}

function standInMessages(prompt: unknown[]): { system: string; messages: unknown[] } {
  const system: string[] = [];
  const messages: unknown[] = [];
  for (const m of prompt) {
    if (isRec(m) && m.role === "system" && typeof m.content === "string") system.push(m.content);
    else messages.push(m);
  }
  return { system: system.join("\n\n"), messages };
}

/**
 * The debug view of one recorded request, or null when it is not an object.
 * `provider` is `ai_logs.provider` of the call that made it.
 */
export function buildDebugView(request: unknown, provider?: string): LlmDebugPayload | null {
  if (!isRec(request)) return null;
  const messages = Array.isArray(request.messages) ? request.messages : [];
  switch (detectFormat(request, provider)) {
    case "stand-in": {
      const view = standInMessages(request.prompt as unknown[]);
      return { ...view, tools: toolsOf(request) };
    }
    case "responses":
      return { system: str(request.instructions) ?? "", messages: responsesMessages(request.input), tools: toolsOf(request) };
    case "bedrock":
      return {
        system: Array.isArray(request.system) ? joinBlocks(request.system) : (str(request.system) ?? ""),
        messages: bedrockMessages(messages),
        tools: toolsOf(request),
      };
    case "chat":
      return { ...chatMessages(messages), tools: toolsOf(request) };
    case "anthropic":
      return {
        system: Array.isArray(request.system) ? joinBlocks(request.system) : (str(request.system) ?? ""),
        messages: anthropicMessages(messages),
        tools: toolsOf(request),
      };
  }
}
