// SPDX-License-Identifier: AGPL-3.0-or-later

import { OperatorSafeError } from "../utils/operator-safe-error.js";
import type { ConversationStateApi } from "@polyant-ai/plugin-sdk";
import { randomUUID } from "node:crypto";
import { runAs } from "../request-path/turn-scope.js";
import { errMsg } from "../utils/error.js";
import { getEnabledHooks } from "./hooks.store.js";
import { hookReachesOutside } from "./hook-registry.js";
import { recordHookExecution } from "./hook-executions.store.js";
import { functionActionExecutor } from "./actions/function-action.js";
import type {
  HookActionExecutor,
  HookActionType,
  HookEvent,
  HookEventPayload,
  HookExecutionCapture,
  HookExecutionSummary,
  HookHaltSignal,
  HookRegenerateSignal,
  HookReplaceSignal,
  HookRunContext,
  InstanceHookRow,
} from "./hook-types.js";
import { createLogger } from "../utils/create-logger.js";
import { AuthorityLostError, admitOrThrow, runWithTurnAuthority } from "../channels/turn-authority.js";

const log = createLogger();

/** Action-type → executor. Future action types register here. */
const executors = new Map<HookActionType, HookActionExecutor>([
  ["function", functionActionExecutor],
]);

/** First halt requested across a run's summaries, or undefined. */
export function firstHalt(summaries: HookExecutionSummary[]): HookHaltSignal | undefined {
  return summaries.find((s) => s.halt)?.halt;
}

/** First response replacement requested across a run's summaries, or undefined. */
export function firstReplaceResponse(summaries: HookExecutionSummary[]): HookReplaceSignal | undefined {
  return summaries.find((s) => s.replaceResponse)?.replaceResponse;
}

/** First regenerate requested across a run's summaries, or undefined. */
export function firstRegenerate(summaries: HookExecutionSummary[]): HookRegenerateSignal | undefined {
  return summaries.find((s) => s.regenerate)?.regenerate;
}

/**
 * Set on a persisted reply when a hook (not the LLM) authored it, so the UI can
 * badge it. Typed with an index signature so it slots straight into the message
 * `metadata` jsonb column (Record<string, unknown>).
 */
export type HookProvenance = {
  source: "hook";
  hookName: string;
} & Record<string, unknown>;

/**
 * Provenance for a reply authored by a hook: the halt (pre-LLM) or the
 * replaceResponse (post-LLM) hook that produced it, badged by function name.
 * Replace wins over halt (they never co-occur in one phase). Undefined when the
 * LLM authored the reply.
 */
export function hookProvenance(summaries: HookExecutionSummary[]): HookProvenance | undefined {
  const src = summaries.find((s) => s.replaceResponse) ?? summaries.find((s) => s.halt);
  return src ? { source: "hook", hookName: src.toolName || "hook" } : undefined;
}

/** The control returns a hook can ask for. Each engine honors a subset. */
export const HOOK_CONTROLS = ["halt", "replaceResponse", "regenerate", "injectContext"] as const;
export type HookControl = (typeof HOOK_CONTROLS)[number];

/**
 * Warn about control returns the calling engine will not act on.
 *
 * Only the main pipeline honors all four. The room and webhook engines are
 * supervise-direct with no replay loop, so `regenerate` and `injectContext`
 * reach them and go nowhere — and every other signal a hook author has says the
 * hook worked: `validateHookFunction` accepted it, the engine executed it, and
 * `hook_executions` recorded it with `success: true`. The one path that already
 * warns is the one where the author made a mistake (`replaceResponse` without
 * `mutatesResponse`); this is the path where they did everything right.
 *
 * Nothing in the SDK types, the panel or `hook_executions` says which engine an
 * instance runs on, so a log line naming the hook is the only place the author
 * can learn it.
 */
export function warnUnhonoredControls(
  summaries: HookExecutionSummary[],
  engine: string,
  honored: readonly HookControl[],
): void {
  for (const s of summaries) {
    for (const control of HOOK_CONTROLS) {
      if (s[control] && !honored.includes(control)) {
        log.warn(
          "hooks",
          `"${s.toolName || s.hookId}" returned ${control} on a ${engine} turn — ` +
            `the ${engine} engine does not honor it, so it was dropped.`,
        );
      }
    }
  }
}

/** All context-injection strings requested across a run's summaries, in order. */
export function collectInjectContext(summaries: HookExecutionSummary[]): string[] {
  return summaries.map((s) => s.injectContext).filter((c): c is string => !!c);
}

/**
 * Reject after `ms`, and tell the hook it is over by aborting `onExpiry`.
 *
 * The rejection alone only unblocks the RUNNER — the handler's promise keeps
 * running. A hook that outlives its timeout and then writes (state, an outbound
 * call) lands its effect after the turn has already moved on, which breaks the
 * "timed-out hook leaves no trace" contract the state buffer relies on. The
 * signal is the cooperative half of the fix; {@link fenceState} is the half that
 * does not need the hook's cooperation.
 */
function withTimeout(promise: Promise<void>, ms: number, label: string, onExpiry: AbortController): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onExpiry.abort();
      reject(new OperatorSafeError(`hook ${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      () => { clearTimeout(timer); resolve(); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/**
 * A conversation-state view whose WRITES stop working once `signal` aborts.
 * Reads stay live (harmless, and a late read that informs a log line is fine).
 *
 * Without this, a hook that ignores its abort signal — third-party plugin code,
 * or anything blocked in a fetch with no signal wired — can still mutate the
 * shared per-run buffer after the runner gave up on it, so a discarded hook's
 * writes ride the commit-on-success flush of a turn it was never part of.
 */
function fenceState(state: ConversationStateApi, signal: AbortSignal, label: string): ConversationStateApi {
  const refuse = (op: string): boolean => {
    if (!signal.aborted) return false;
    log.warn("hooks", `${label}: ignoring state.${op} — the hook was already abandoned (timeout or pipeline abort).`);
    return true;
  };
  return {
    ...state,
    get: (key) => state.get(key),
    getAll: () => state.getAll(),
    set: (key, value) => { if (!refuse("set")) state.set(key, value); },
    delete: (key) => { if (!refuse("delete")) state.delete(key); },
  };
}

/**
 * Run all enabled hooks for (instance, event), sequentially in position order.
 * Observe-only contract: every failure (load, executor, timeout) is logged and
 * swallowed — hooks never block the pipeline. Each execution is recorded in
 * `hook_executions`. Returns one summary per executed hook so
 * first-party consumers (typed SSE stream) can surface the outcomes live.
 */
export async function runHooks(
  event: HookEvent,
  payload: HookEventPayload,
  ctx: HookRunContext,
): Promise<HookExecutionSummary[]> {
  const summaries: HookExecutionSummary[] = [];
  let hooks: InstanceHookRow[];
  try {
    hooks = await getEnabledHooks(ctx.instanceId, event);
  } catch (err) {
    log.error("hooks", `failed to load hooks for ${ctx.instanceId}/${event}`, err);
    return summaries;
  }
  if (hooks.length === 0) return summaries;

  for (const hook of hooks) {
    if (ctx.abortSignal?.aborted) return summaries;
    const executor = executors.get(hook.actionType);
    if (!executor) {
      log.warn("hooks", `${event} hook ${hook.id}: unknown action type "${hook.actionType}" — skipping`);
      continue;
    }
    // The summary/telemetry field stays NAMED `toolName` (renaming would ripple
    // to the web + SSE, out of scope) but post-cutover it holds the function name.
    const toolName = hook.actionConfig.functionName ?? "";
    // Right before this hook, as before a tool: the channel's synchronous point
    // of no return first, then the turn's authority. A hook that only writes the
    // engine's own state does not pass the point of no return: the run stays
    // cancellable, and its replacement reads back what the hook wrote.
    if (ctx.gate && hookReachesOutside(toolName) && !ctx.gate(`hook:${toolName}`)) return summaries;
    await admitOrThrow(ctx.authority, "hook");
    const started = Date.now();
    // The run's id, known before it runs, so what it asks the model nests under it.
    const runId = randomUUID();
    let success = true;
    let error: string | undefined;
    // Input/output reported incrementally by the executor — args land before
    // the tool runs, so they survive failures and timeouts.
    const captured: HookExecutionCapture = {};
    const capture = (data: HookExecutionCapture) => Object.assign(captured, data);
    // Per-hook deadline, folded together with the pipeline's own signal so a
    // hook sees ONE signal that means "stop, nobody is reading your result".
    const expiry = new AbortController();
    const label = `${event}/${toolName}`;
    const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, expiry.signal]) : expiry.signal;
    const hookCtx: HookRunContext = {
      ...ctx,
      runId,
      abortSignal: signal,
      state: ctx.state ? fenceState(ctx.state, signal, label) : ctx.state,
    };
    try {
      // Under the turn's authority, so what the hook checks for itself
      // (`assertTurnAuthority` before a write) sees it: a scheduled run or a
      // delegated turn hands it over here, not through the async context.
      await runWithTurnAuthority(ctx.authority, () =>
        runAs(
          { kind: "hook", name: toolName, runId },
          () => withTimeout(executor.execute(hook, payload, hookCtx, capture), hook.timeoutMs, label, expiry),
          ctx.turn,
        ),
      );
    } catch (err) {
      // The turn lost its authority: it stops here, the remaining hooks do not run.
      if (err instanceof AuthorityLostError) throw err;
      success = false;
      error = errMsg(err);
      log.error("hooks", `${event} hook ${hook.id} (${toolName}) failed`, error);
    }
    const durationMs = Date.now() - started;
    summaries.push({
      hookId: hook.id,
      event,
      actionType: hook.actionType,
      toolName,
      success,
      error,
      durationMs,
      args: captured.args,
      result: captured.result,
      halt: captured.halt,
      replaceResponse: captured.replaceResponse,
      regenerate: captured.regenerate,
      injectContext: captured.injectContext,
    });
    // The execution's one record (outcome, error, duration) — fire-and-forget,
    // a failed insert never affects the run. It used to be written to the tool
    // audit log as well, where hook rows outnumbered the tool calls.
    recordHookExecution({
      id: runId,
      messageId: ctx.turn?.messageId,
      startedAt: new Date(started),
      instanceId: ctx.instanceId,
      conversationId: ctx.conversationId,
      hookId: hook.id,
      event,
      actionType: hook.actionType,
      toolName,
      success,
      error,
      durationMs,
      args: captured.args,
      result: captured.result,
    }).catch((err) =>
      log.error("hooks", `failed to record execution for hook ${hook.id}`, err),
    );
    // First halt wins: stop remaining hooks for this event. Telemetry for
    // the halting hook is already recorded above. Post-LLM callers ignore the
    // halt (runPipelinePost never reads it) — the break only keeps behaviour
    // predictable across events.
    if (captured.halt) break;
  }
  return summaries;
}
