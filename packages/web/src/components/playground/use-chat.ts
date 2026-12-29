// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useReducer, useCallback, useEffect, useRef } from "react";
import { useI18n } from "@/lib/i18n/context";
import { rememberPlaygroundChat } from "@/lib/activity-stream/own-playground-chats";
import { parseUTC } from "@/lib/format";
import { MESSAGE_PAGE_SIZE, olderPageRequest } from "@/hooks/use-older-pages";
import {
  streamChatCompletion,
  type ChatMessage as SSEMessage,
  type PlaygroundHookExecution,
} from "@/lib/stream-parser";
import {
  api,
  type ConversationMessage,
  type ReasoningDetail,
  type StepDetail,
  type HookExecution,
} from "@/lib/api";

// ── Types ───────────────────────────────────────────────────────────

/**
 * Live representation of a step while the assistant is streaming. The fields
 * are populated incrementally by SSE events:
 *  - `toolCall` arrives via `tool-call`
 *  - `toolResult` arrives via `tool-result`
 *  - `text` is appended via `text-delta`, to the step it belongs to
 *  - `finishReason` arrives via `step-finish`
 */
export interface LiveStep {
  index: number;
  stepType: string;
  text: string;
  toolCalls: { toolCallId: string; toolName: string; args: unknown }[];
  toolResults: { toolCallId: string; result: unknown }[];
  finishReason?: string;
  /** True once `step-finish` has arrived for this index. */
  done: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  /** Per-step view used for live rendering AND historical playback. */
  steps: LiveStep[];
  /** Reasoning text accumulated during the stream (signature attached on close). */
  reasoning: ReasoningDetail[];
  /** Lifecycle hook outcomes received during the live stream. Persisted executions use historicalHookExecutions. */
  hookExecutions: PlaygroundHookExecution[];
  isStreaming: boolean;
  createdAt: string | null;
  /**
   * Persisted DB message id, echoed by the engine in the stream `done` event.
   * Lets the debug sheet fetch this turn's captured payload. Absent for the user
   * message and while streaming. For loaded conversations the row `id` IS the DB id.
   */
  dbMessageId?: string;
  /**
   * Sent in this session, as opposed to loaded with a conversation: only these
   * enter with an animation, so opening a past conversation does not replay
   * its whole transcript.
   */
  sentHere?: boolean;
}

export interface ChatState {
  messages: ChatMessage[];
  historicalHookExecutions: HookExecution[];
  /** Where the loaded history starts, counted from the conversation's first message; 0 when all of it is loaded. */
  historyStart: number;
  isStreaming: boolean;
  error: string | null;
  chatId: string;
  conversationId: string | null;
  instanceSlug: string;
}

// ── Actions ─────────────────────────────────────────────────────────

export type ChatAction =
  | { type: "SEND_MESSAGE"; text: string }
  | { type: "TEXT_DELTA"; text: string }
  | { type: "REASONING_DELTA"; text: string }
  | { type: "REASONING_SIGNATURE"; signature: string }
  | { type: "REASONING_REDACTED" }
  | { type: "STEP_START"; index: number; stepType: string }
  | { type: "STEP_FINISH"; index: number; finishReason: string }
  | { type: "TOOL_CALL"; id: string; name: string; args: unknown }
  | { type: "TOOL_RESULT"; id: string; result: unknown }
  | { type: "HOOK_EXECUTION"; execution: PlaygroundHookExecution }
  | { type: "STREAM_DONE"; meta?: { conversationId?: string; messageId?: string; text?: string } }
  | { type: "STREAM_ERROR"; error: string }
  | { type: "LOAD_CONVERSATION"; messages: ConversationMessage[]; hooks?: HookExecution[]; historyStart?: number; conversationId: string; instanceSlug?: string }
  | { type: "PREPEND_HISTORY"; conversationId: string; messages: ConversationMessage[]; hooks: HookExecution[]; historyStart: number }
  | { type: "NEW_CHAT" }
  | { type: "SET_INSTANCE"; slug: string };

// ── Reducer ─────────────────────────────────────────────────────────

function generateId(): string {
  return crypto.randomUUID();
}

/** A stored message as the chat shows it. */
function chatMessageFromStored(msg: ConversationMessage): ChatMessage {
  return {
    id: msg.id,
    role: msg.role as "user" | "assistant" | "system",
    content: msg.content,
    steps: (msg.steps ?? []).map(liveStepFromPersisted),
    reasoning: msg.reasoning ?? [],
    hookExecutions: [],
    isStreaming: false,
    createdAt: msg.createdAt ?? null,
  };
}

/** The oldest message time in a page, as the start of its hooks' window. */
function oldestTime(page: ConversationMessage[]): string | undefined {
  const times = page.flatMap((m) => (m.createdAt ? [parseUTC(m.createdAt).getTime()] : []));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined;
}

export function createInitialState(instanceSlug: string): ChatState {
  return {
    messages: [],
    historicalHookExecutions: [],
    historyStart: 0,
    isStreaming: false,
    error: null,
    chatId: generateId(),
    conversationId: null,
    instanceSlug,
  };
}

/** Helper: replace the trailing assistant message via a transformer. */
function updateLastAssistant(
  messages: ChatMessage[],
  fn: (msg: ChatMessage) => ChatMessage,
): ChatMessage[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  if (last.role !== "assistant" || !last.isStreaming) return messages;
  return [...messages.slice(0, -1), fn(last)];
}

/** Map a persisted StepDetail to the live shape (no in-flight state). */
function liveStepFromPersisted(s: StepDetail): LiveStep {
  return {
    index: s.index,
    stepType: s.stepType,
    text: s.text,
    toolCalls: s.toolCalls,
    toolResults: s.toolResults ?? [],
    finishReason: s.finishReason,
    done: true,
  };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "SEND_MESSAGE": {
      const now = new Date().toISOString();
      const userMsg: ChatMessage = {
        id: generateId(),
        role: "user",
        content: action.text,
        steps: [],
        reasoning: [],
        hookExecutions: [],
        isStreaming: false,
        createdAt: now,
        sentHere: true,
      };
      const assistantMsg: ChatMessage = {
        id: generateId(),
        role: "assistant",
        content: "",
        steps: [],
        reasoning: [],
        hookExecutions: [],
        isStreaming: true,
        createdAt: null,
        sentHere: true,
      };
      return {
        ...state,
        messages: [...state.messages, userMsg, assistantMsg],
        isStreaming: true,
        error: null,
      };
    }

    case "TEXT_DELTA": {
      return {
        ...state,
        // The text also goes to its step, so the text of a step that called a
        // tool stays with that tool once the reply is replaced at the end.
        messages: updateLastAssistant(state.messages, (m) => ({
          ...m,
          content: m.content + action.text,
          steps: m.steps.length === 0
            ? m.steps
            : [...m.steps.slice(0, -1), { ...m.steps[m.steps.length - 1], text: m.steps[m.steps.length - 1].text + action.text }],
        })),
      };
    }

    case "REASONING_DELTA": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => {
          // Append text into the last open text-block, or start a new one.
          const lastReasoning = m.reasoning[m.reasoning.length - 1];
          if (lastReasoning?.type === "text" && !lastReasoning.signature) {
            const updated: ReasoningDetail = {
              ...lastReasoning,
              text: lastReasoning.text + action.text,
            };
            return { ...m, reasoning: [...m.reasoning.slice(0, -1), updated] };
          }
          return {
            ...m,
            reasoning: [...m.reasoning, { type: "text", text: action.text }],
          };
        }),
      };
    }

    case "REASONING_SIGNATURE": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => {
          const lastReasoning = m.reasoning[m.reasoning.length - 1];
          if (!lastReasoning || lastReasoning.type !== "text") return m;
          return {
            ...m,
            reasoning: [
              ...m.reasoning.slice(0, -1),
              { ...lastReasoning, signature: action.signature },
            ],
          };
        }),
      };
    }

    case "REASONING_REDACTED": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => ({
          ...m,
          reasoning: [...m.reasoning, { type: "redacted", data: "" }],
        })),
      };
    }

    case "STEP_START": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => {
          // Reuse an existing step row for this index (idempotent).
          if (m.steps.some((s) => s.index === action.index)) return m;
          return {
            ...m,
            steps: [
              ...m.steps,
              {
                index: action.index,
                stepType: action.stepType,
                text: "",
                toolCalls: [],
                toolResults: [],
                done: false,
              },
            ],
          };
        }),
      };
    }

    case "STEP_FINISH": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => ({
          ...m,
          steps: m.steps.map((s) =>
            s.index === action.index
              ? { ...s, finishReason: action.finishReason, done: true }
              : s,
          ),
        })),
      };
    }

    case "TOOL_CALL": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => {
          const steps = [...m.steps];
          // Attach to the most recent open step (or last step in any case).
          const idx = steps.length - 1;
          if (idx < 0) return m;
          steps[idx] = {
            ...steps[idx],
            toolCalls: [
              ...steps[idx].toolCalls,
              { toolCallId: action.id, toolName: action.name, args: action.args },
            ],
          };
          return { ...m, steps };
        }),
      };
    }

    case "TOOL_RESULT": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => {
          // Pin the result on whichever step holds the matching toolCallId.
          const steps = m.steps.map((s) => {
            if (s.toolCalls.some((tc) => tc.toolCallId === action.id)) {
              return {
                ...s,
                toolResults: [...s.toolResults, { toolCallId: action.id, result: action.result }],
              };
            }
            return s;
          });
          return { ...m, steps };
        }),
      };
    }

    case "HOOK_EXECUTION": {
      return {
        ...state,
        messages: updateLastAssistant(state.messages, (m) => ({
          ...m,
          hookExecutions: [...m.hookExecutions, action.execution],
        })),
      };
    }

    case "STREAM_DONE": {
      const now = new Date().toISOString();
      const msgs = state.messages.map((msg) =>
        msg.isStreaming
          ? {
              ...msg,
              // The reply as stored: under most policies the text of the steps
              // that called a tool is not part of it.
              content: action.meta?.text ?? msg.content,
              isStreaming: false,
              createdAt: now,
              dbMessageId: action.meta?.messageId ?? msg.dbMessageId,
            }
          : msg,
      );
      // The engine echoes the full conversationId in `done`; adopt it so the
      // debug sheet (and conversation reload) can address this turn.
      return {
        ...state,
        messages: msgs,
        isStreaming: false,
        conversationId: action.meta?.conversationId ?? state.conversationId,
      };
    }

    case "STREAM_ERROR": {
      const msgs = state.messages.map((msg) =>
        msg.isStreaming ? { ...msg, isStreaming: false } : msg,
      );
      return {
        ...state,
        messages: msgs,
        isStreaming: false,
        error: action.error,
      };
    }

    case "LOAD_CONVERSATION": {
      const loaded = action.messages.map(chatMessageFromStored);
      // Recover the chatId so continuing this conversation reuses the SAME
      // conversationId instead of minting a new one. Format is
      // `${slug}:${channel}:${channelId}`, and for the web playground the engine
      // derives `channelId = playground-${chatId}` (see openai.service deriveChannelId).
      // An `api-` conversation belongs to the Web channel: a turn sent from here
      // continues it in the playground's own copy.
      // The old code tested `startsWith("api-")` on the FULL id (`slug:web:api-…`),
      // which never matched, so the chatId became the whole conversationId and the
      // next turn diverged to a brand-new conversation.
      const channelId = action.conversationId.split(":").slice(2).join(":");
      const chatId = channelId.replace(/^(?:api|playground)-/, "");
      return {
        ...state,
        messages: loaded,
        historicalHookExecutions: action.hooks ?? [],
        historyStart: action.historyStart ?? 0,
        conversationId: action.conversationId,
        chatId,
        // Set instanceSlug if provided (from conversation metadata)
        instanceSlug: action.instanceSlug ?? state.instanceSlug,
        isStreaming: false,
        error: null,
      };
    }

    case "PREPEND_HISTORY": {
      // A page that lands after the reader moved to another conversation is dropped.
      if (action.conversationId !== state.conversationId) return state;
      const shown = new Set(state.messages.map((m) => m.id));
      const hooks = new Map(state.historicalHookExecutions.map((h) => [h.id, h]));
      for (const hook of action.hooks) hooks.set(hook.id, hook);
      return {
        ...state,
        messages: [...action.messages.filter((m) => !shown.has(m.id)).map(chatMessageFromStored), ...state.messages],
        historicalHookExecutions: [...hooks.values()],
        historyStart: action.historyStart,
      };
    }

    case "NEW_CHAT":
      return {
        ...state,
        messages: [],
        historicalHookExecutions: [],
        historyStart: 0,
        chatId: generateId(),
        conversationId: null,
        isStreaming: false,
        error: null,
      };

    case "SET_INSTANCE":
      return {
        ...state,
        instanceSlug: action.slug,
        messages: [],
        historicalHookExecutions: [],
        historyStart: 0,
        chatId: generateId(),
        conversationId: null,
        isStreaming: false,
        error: null,
      };

    default:
      return state;
  }
}

// ── Hook ────────────────────────────────────────────────────────────

export function useChat(defaultInstanceSlug: string) {
  const { t } = useI18n();
  const [state, dispatch] = useReducer(
    chatReducer,
    defaultInstanceSlug,
    createInitialState,
  );
  const abortRef = useRef<AbortController | null>(null);

  const sendMessage = useCallback(
    (text: string) => {
      if (!text.trim() || state.isStreaming || !state.instanceSlug) return;

      dispatch({ type: "SEND_MESSAGE", text });

      // Build message history for the API
      const history: SSEMessage[] = state.messages
        .filter((m) => m.content.trim())
        .map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: "user", content: text });

      rememberPlaygroundChat(state.chatId);
      const controller = new AbortController();
      abortRef.current = controller;

      streamChatCompletion(
        {
          instanceSlug: state.instanceSlug,
          messages: history,
          chatId: state.chatId,
          signal: controller.signal,
          errorMessages: {
            network: t("playground.error.network"),
            noBody: t("playground.error.noBody"),
            streamRead: t("playground.error.streamRead"),
            httpFailed: (status) => t("playground.error.httpFailed", { status }),
          },
        },
        {
          onTextDelta: (text) => dispatch({ type: "TEXT_DELTA", text }),
          onReasoningDelta: (text) => dispatch({ type: "REASONING_DELTA", text }),
          onReasoningSignature: (signature) =>
            dispatch({ type: "REASONING_SIGNATURE", signature }),
          onReasoningRedacted: () => dispatch({ type: "REASONING_REDACTED" }),
          onStepStart: (index, stepType) =>
            dispatch({ type: "STEP_START", index, stepType }),
          onStepFinish: (index, finishReason) =>
            dispatch({ type: "STEP_FINISH", index, finishReason }),
          onToolCall: (id, name, args) =>
            dispatch({ type: "TOOL_CALL", id, name, args }),
          onToolResult: (id, result) =>
            dispatch({ type: "TOOL_RESULT", id, result }),
          onHookExecution: (execution) =>
            dispatch({ type: "HOOK_EXECUTION", execution }),
          onDone: (meta) => {
            dispatch({ type: "STREAM_DONE", meta });
            abortRef.current = null;
          },
          onError: (error) => {
            dispatch({ type: "STREAM_ERROR", error: error.message });
            abortRef.current = null;
          },
        },
      );
    },
    [state.isStreaming, state.instanceSlug, state.messages, state.chatId, t],
  );

  const stopStreaming = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    dispatch({ type: "STREAM_DONE" });
  }, []);

  const newChat = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    dispatch({ type: "NEW_CHAT" });
  }, []);

  const loadConversation = useCallback(async (conversationId: string, instanceSlug?: string) => {
    abortRef.current?.abort();
    abortRef.current = null;
    try {
      // Derive the instance scope from the explicit arg, or fall back to
      // parsing the conversation id (`<instanceSlug>:<channel>:<id>`).
      const scope = instanceSlug ?? conversationId.split(":")[0] ?? "";
      // The newest page; older ones load as the reader scrolls up (loadOlder).
      const result = await api.conversations.messages(conversationId, scope, { limit: MESSAGE_PAGE_SIZE, order: "desc" });
      const page = [...result.messages].reverse();
      const hookResult = await api.conversations
        .hookExecutions(conversationId, scope, { since: oldestTime(page) })
        .catch(() => ({ executions: [] as HookExecution[] }));
      dispatch({
        type: "LOAD_CONVERSATION",
        messages: page,
        hooks: hookResult.executions,
        historyStart: Math.max(0, result.total - page.length),
        conversationId,
        instanceSlug,
      });
    } catch {
      dispatch({
        type: "STREAM_ERROR",
        error: "Failed to load conversation",
      });
    }
  }, []);

  // The page before the loaded history, with its hooks; answers whether it landed.
  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  }, [state]);
  const loadOlder = useCallback(async (): Promise<boolean> => {
    const { conversationId, historyStart, messages, instanceSlug } = latest.current;
    const request = conversationId ? olderPageRequest(historyStart) : null;
    if (!conversationId || !request) return false;
    const scope = instanceSlug || conversationId.split(":")[0] || "";
    const result = await api.conversations.messages(conversationId, scope, request);
    const shownFrom = messages.find((m) => m.createdAt)?.createdAt;
    const hookResult = await api.conversations
      .hookExecutions(conversationId, scope, {
        since: oldestTime(result.messages),
        before: shownFrom ? parseUTC(shownFrom).toISOString() : undefined,
      })
      .catch(() => ({ executions: [] as HookExecution[] }));
    dispatch({ type: "PREPEND_HISTORY", conversationId, messages: result.messages, hooks: hookResult.executions, historyStart: request.offset });
    return true;
  }, []);

  const setInstance = useCallback((slug: string) => {
    abortRef.current?.abort();
    abortRef.current = null;
    dispatch({ type: "SET_INSTANCE", slug });
  }, []);

  return {
    state,
    sendMessage,
    stopStreaming,
    newChat,
    loadConversation,
    loadOlder,
    setInstance,
  };
}
