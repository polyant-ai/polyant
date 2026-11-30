// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InstanceSlug } from "../instances/identifiers.js";
import type { ConversationStateApi } from "../conversations/state.buffer.js";
import type { ChatRequest } from "../ai-gateway/types.js";
import type { TurnAuthority } from "../channels/turn-authority.js";
import type { HookResult, HookContext, HookFunctionDefinition, HookSpec } from "@polyant-ai/plugin-sdk";

export type { HookResult, HookContext, HookFunctionDefinition, HookSpec };

/**
 * A hook function as the engine registers it: the SDK definition plus what its
 * effects can reach.
 *
 * `reach: "engine"` declares that the handler writes only the engine's own
 * transactional state (a row a cancelled run's replacement reads back), so
 * running it does not take the channel's run past its point of no return: a
 * fragment arriving meanwhile still cancels the run and restarts it with every
 * fragment. Anything else, absent included, is `"external"`: the hook may call
 * out (HTTP, a plugin's own client), so once it ran the run is never cancelled
 * and run again. Only the engine's own hooks can declare `"engine"`; the
 * registry records every plugin hook as external whatever it declares.
 */
export interface EngineHookDefinition extends HookFunctionDefinition {
  reach?: "engine" | "external";
}

/** Payload of a halt: the message delivered to the user in place of the LLM turn. */
export interface HookHaltSignal {
  message: string;
  /**
   * When false, the halted turn is delivered but NOT persisted (no message rows,
   * no latency trace, no state flush, no summary/memory work). Absent ⇒ persisted,
   * as before. See `runPipelinePost`.
   */
  persist?: boolean;
}

/** Payload of a response replacement (post-LLM). */
export interface HookReplaceSignal {
  message: string;
}

/** Payload of a regenerate request (post-LLM replay of the supervisor turn). */
export interface HookRegenerateSignal {
  reason?: string;
}

/** Conversation lifecycle events a hook can subscribe to. */
export const HOOK_EVENTS = [
  "conversation_start",
  "message_received",
  "response_generated",
  "response_sent",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Action types. Only `function` after the tool→function cutover. */
export const HOOK_ACTION_TYPES = ["function"] as const;

export type HookActionType = (typeof HOOK_ACTION_TYPES)[number];

/** Per-action configuration stored in `instance_hooks.action_config` (jsonb). */
export interface HookActionConfig {
  /** Registered hook function to run. */
  functionName: string;
}

/** Server-built event payload — the ONLY source for template placeholders. */
export interface HookEventPayload {
  instance: { slug: string };
  conversation: { id: string };
  channel: { type: string; id: string };
  user: { name: string };
  message: { text: string };
  /** Present only on response_generated / response_sent. */
  response?: { text: string; regenerationCount: number };
}

/** Runtime context threaded from the pipeline into hook execution. */
export interface HookRunContext {
  instanceId: InstanceSlug;
  /** This run's id (`hook_executions.id`), set by the runner for each hook it runs. */
  runId?: string;
  conversationId: string;
  secrets: Record<string, string>;
  apiKeys?: ChatRequest["apiKeys"];
  provider?: string;
  /** Tier-resolved model override (e.g. "claude-x"), forwarded to ctx.ai / gateway. */
  model?: string;
  /** Per-instance behaviour flags surfaced to hook functions via ctx.instance.flags. */
  flags?: Record<string, boolean>;
  /** Per-run conversation state API (same buffer as the supervisor's tools). */
  state?: ConversationStateApi;
  /** Pipeline abort signal — remaining hooks are skipped once aborted. */
  abortSignal?: AbortSignal;
  /** The turn the hooks run in: their runs, and what they ask the model, are filed under it (request path). */
  turn?: { messageId: string; debug: boolean };
  /**
   * The channel's point of no return (`IncomingMessage.toolGate`), asked right
   * before each hook that can act outside the engine runs (see
   * {@link EngineHookDefinition}): a run whose external hook ran is not cancelled
   * and run again. False: the run was cancelled, the hook and those after it do
   * not run.
   */
  gate?: (name: string) => boolean;
  /** The turn's authority, which admits each hook (`hook`) right before it runs, after `gate`. */
  authority?: TurnAuthority;
}

/** A hydrated `instance_hooks` row. */
export interface InstanceHookRow {
  id: string;
  instanceId: string;
  event: HookEvent;
  actionType: HookActionType;
  actionConfig: HookActionConfig;
  enabled: boolean;
  position: number;
  timeoutMs: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Outcome of a single hook execution, returned by `runHooks()` so first-party
 * consumers (e.g. the typed SSE stream) can surface it live. Mirrors the
 * persisted `hook_executions` row minus the DB-generated fields.
 */
export interface HookExecutionSummary {
  hookId: string;
  event: HookEvent;
  actionType: HookActionType;
  toolName: string;
  success: boolean;
  error?: string;
  durationMs: number;
  /** The event data the hook was given. Captured even when the execution fails. */
  args?: Record<string, unknown>;
  /** What the hook returned, JSON-stringified and truncated. */
  result?: string;
  /** Present when this hook's tool requested a halt (first halt wins). */
  halt?: HookHaltSignal;
  /** Present when this hook requested a post-LLM response replacement. */
  replaceResponse?: HookReplaceSignal;
  /** Present when this hook requested a post-LLM turn replay. */
  regenerate?: HookRegenerateSignal;
  /** Present when this hook requested context injection. */
  injectContext?: string;
}

/**
 * Incremental capture of an execution's input/output, reported by the executor
 * via the `capture` callback so the runner can persist them even when the
 * execution later fails or times out.
 */
export interface HookExecutionCapture {
  args?: Record<string, unknown>;
  result?: string;
  /** Set when the executed tool requested a pipeline halt. */
  halt?: HookHaltSignal;
  /** Set when the hook requested a post-LLM response replacement. */
  replaceResponse?: HookReplaceSignal;
  /** Set when the hook requested a post-LLM turn replay. */
  regenerate?: HookRegenerateSignal;
  /** Set when the hook requested context injection. */
  injectContext?: string;
}

/** One executor per action type, resolved by the runner from a registry map. */
export interface HookActionExecutor {
  execute(
    hook: InstanceHookRow,
    payload: HookEventPayload,
    ctx: HookRunContext,
    capture: (data: HookExecutionCapture) => void,
  ): Promise<void>;
}
