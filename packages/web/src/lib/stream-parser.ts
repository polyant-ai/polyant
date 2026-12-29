// SPDX-License-Identifier: AGPL-3.0-or-later

import { API_BASE, ApiError, getUserErrorMessage, type HookEvent } from "@/lib/api";

const HOOK_EVENTS: readonly HookEvent[] = [
  "conversation_start",
  "message_received",
  "response_generated",
  "response_sent",
];

/** Outcome of a lifecycle hook execution, emitted live by the engine. */
export interface PlaygroundHookExecution {
  hookId: string;
  event: HookEvent;
  actionType: string;
  toolName: string;
  success: boolean;
  error?: string;
  durationMs: number;
  /** The event data the hook was given. */
  args?: Record<string, unknown>;
  /** What the hook returned, JSON-stringified and truncated. */
  result?: string;
}

export interface StreamCallbacks {
  /** Assistant text delta. Append to the current message content. */
  onTextDelta: (text: string) => void;
  /** Reasoning text delta (from a thinking-capable model). Append to the current reasoning buffer. */
  onReasoningDelta: (text: string) => void;
  /** Anthropic-only: signature for the most recently completed reasoning block. */
  onReasoningSignature?: (signature: string) => void;
  /** Marker that a redacted reasoning block occurred (no payload). */
  onReasoningRedacted?: () => void;
  /** A new step in the multi-step loop has started. */
  onStepStart: (index: number, stepType: string) => void;
  /** The current step has finished. */
  onStepFinish: (index: number, finishReason: string) => void;
  /** A tool call has been emitted in the current step. */
  onToolCall: (id: string, name: string, args: unknown) => void;
  /** Result for a previously-emitted tool call. */
  onToolResult: (id: string, result: unknown) => void;
  /** A lifecycle hook ran (pre hooks before the LLM events, post hooks before `done`). */
  onHookExecution?: (execution: PlaygroundHookExecution) => void;
  /**
   * Stream completed successfully. The engine echoes the persisted identifiers
   * (full conversationId + assistant message id) so the client can later fetch
   * this turn's debug payload.
   */
  /** `text` is the reply as stored, which may keep only the last step's text of what streamed. */
  onDone: (meta?: { conversationId?: string; messageId?: string; text?: string }) => void;
  /** A non-recoverable error occurred. */
  onError: (error: Error) => void;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

/**
 * The most messages the engine accepts in one request. Once a conversation has
 * been saved, the engine reads its history from storage and ignores the one the
 * request carries; the request's history only seeds a conversation that has
 * none saved, and the engine keeps far fewer messages than this as context. So
 * a longer conversation sends its most recent messages, ending with the new one.
 */
export const MAX_REQUEST_MESSAGES = 100;

export interface StreamRequestOptions {
  /** Instance slug — also used as the `model` field for the OpenAI-compat handler. */
  instanceSlug: string;
  messages: ChatMessage[];
  chatId: string;
  signal?: AbortSignal;
  /** What the user reads when the request fails, in the panel's language. */
  errorMessages: StreamErrorMessages;
}

export interface StreamErrorMessages {
  network: string;
  noBody: string;
  streamRead: string;
  httpFailed: (status: number) => string;
}

/**
 * Connects to the engine's native typed SSE streaming endpoint
 * (`POST /api/instances/:slug/playground/stream`) and dispatches typed callbacks.
 *
 * The endpoint emits structured SSE events:
 *   step-start, reasoning-delta, reasoning-signature, reasoning-redacted,
 *   tool-call, tool-result, text-delta, step-finish, done, error
 *
 * Each event has its own `event:` line and a JSON `data:` payload.
 */
export async function streamChatCompletion(
  options: StreamRequestOptions,
  callbacks: StreamCallbacks,
): Promise<void> {
  const { instanceSlug, messages, chatId, signal, errorMessages } = options;

  const headers: Record<string, string> = { "Content-Type": "application/json" };

  let response: Response;
  try {
    response = await fetch(
      `${API_BASE}/api/instances/${encodeURIComponent(instanceSlug)}/playground/stream`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: instanceSlug,
          messages: messages.slice(-MAX_REQUEST_MESSAGES),
          stream: true,
          chat_id: chatId,
        }),
        signal,
      },
    );
  } catch (err) {
    if (signal?.aborted) return;
    callbacks.onError(err instanceof Error ? err : new Error(errorMessages.network));
    return;
  }

  if (!response.ok) {
    // The engine's raw body (a stack, an internal path) is not shown to the user:
    // only its message, through the same filter every other panel request uses.
    const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : response.statusText;
    callbacks.onError(
      new Error(
        getUserErrorMessage(
          new ApiError(response.status, message),
          errorMessages.httpFailed(response.status),
        ),
      ),
    );
    return;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    callbacks.onError(new Error(errorMessages.noBody));
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";

      for (const raw of events) {
        const evt = parseSseEvent(raw);
        if (!evt) continue;
        if (!dispatch(evt, callbacks)) return; // returned false → stream done
      }
    }

    // Drain trailing buffer (last event may not have a trailing \n\n if the
    // server flushed exactly at EOF).
    if (buffer.trim()) {
      const evt = parseSseEvent(buffer);
      if (evt && !dispatch(evt, callbacks)) return;
    }

    // The engine ends every turn with `done` or `error`: a connection that
    // closes before either one cut the reply short.
    if (!signal?.aborted) callbacks.onError(new Error(errorMessages.streamRead));
  } catch (err) {
    if (signal?.aborted) return;
    callbacks.onError(err instanceof Error ? err : new Error(errorMessages.streamRead));
  }
}

interface SseEvent {
  event: string;
  data: unknown;
}

/** Parse a single `event:`/`data:` block. Returns null if malformed. */
export function parseSseEvent(raw: string): SseEvent | null {
  let event = "message";
  let dataLine = "";
  for (const line of raw.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7).trim();
    else if (line.startsWith("data: ")) dataLine += line.slice(6);
  }
  if (!dataLine) return null;
  try {
    return { event, data: JSON.parse(dataLine) };
  } catch {
    return null;
  }
}

/**
 * Dispatch one typed event to the callbacks. Returns `false` when the stream
 * has signaled completion (`done` event) so the caller stops reading.
 */
export function dispatch(evt: SseEvent, cb: StreamCallbacks): boolean {
  const data = evt.data as Record<string, unknown> | undefined;
  switch (evt.event) {
    case "step-start": {
      const index = typeof data?.index === "number" ? data.index : 0;
      const stepType = typeof data?.stepType === "string" ? data.stepType : "initial";
      cb.onStepStart(index, stepType);
      return true;
    }
    case "step-finish": {
      const index = typeof data?.index === "number" ? data.index : 0;
      const finishReason = typeof data?.finishReason === "string" ? data.finishReason : "stop";
      cb.onStepFinish(index, finishReason);
      return true;
    }
    case "reasoning-delta": {
      if (typeof data?.text === "string") cb.onReasoningDelta(data.text);
      return true;
    }
    case "reasoning-signature": {
      if (typeof data?.signature === "string" && cb.onReasoningSignature) {
        cb.onReasoningSignature(data.signature);
      }
      return true;
    }
    case "reasoning-redacted": {
      cb.onReasoningRedacted?.();
      return true;
    }
    case "tool-call": {
      const id = typeof data?.id === "string" ? data.id : "";
      const name = typeof data?.name === "string" ? data.name : "";
      if (id && name) cb.onToolCall(id, name, data?.args);
      return true;
    }
    case "tool-result": {
      const id = typeof data?.id === "string" ? data.id : "";
      if (id) cb.onToolResult(id, data?.result);
      return true;
    }
    case "text-delta": {
      if (typeof data?.text === "string") cb.onTextDelta(data.text);
      return true;
    }
    case "hook-execution": {
      if (
        cb.onHookExecution &&
        typeof data?.hookId === "string" &&
        typeof data?.event === "string" &&
        (HOOK_EVENTS as readonly string[]).includes(data.event) &&
        typeof data?.toolName === "string"
      ) {
        cb.onHookExecution({
          hookId: data.hookId,
          event: data.event as HookEvent,
          actionType: typeof data.actionType === "string" ? data.actionType : "tool",
          toolName: data.toolName,
          success: data.success === true,
          error: typeof data.error === "string" ? data.error : undefined,
          durationMs: typeof data.durationMs === "number" ? data.durationMs : 0,
          args:
            data.args && typeof data.args === "object" && !Array.isArray(data.args)
              ? (data.args as Record<string, unknown>)
              : undefined,
          result: typeof data.result === "string" ? data.result : undefined,
        });
      }
      return true;
    }
    case "done": {
      cb.onDone({
        conversationId: typeof data?.conversationId === "string" ? data.conversationId : undefined,
        messageId: typeof data?.messageId === "string" ? data.messageId : undefined,
        text: typeof data?.text === "string" ? data.text : undefined,
      });
      return false;
    }
    case "error": {
      const message = typeof data?.message === "string" ? data.message : "stream error";
      cb.onError(new Error(message));
      return false;
    }
    default:
      return true;
  }
}
