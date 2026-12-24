// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The conversational turn, answered in one piece. The streamed form is in
 * `message-handler.stream.ts`. Both live outside `index.ts` so that a test can
 * import them: importing `index.ts` boots the engine.
 */

import { newTurn, runInTurn } from "./request-path/turn-scope.js";
import { supervise, type SupervisorInput } from "./agents/supervisor/index.js";
import { ANSWERED, type AgentCallMetadata, type IncomingMessage, type TurnResult } from "./channels/types.js";
import { pipelineLog } from "./utils/pipeline-logger.js";
import { roomScheduler } from "./room/room-scheduler.js";
import { getCachedRoomBySlug } from "./room/room.store.js";
import { getActiveTrigger } from "./webhooks/active-triggers.js";
import {
  isMissingApiKeyError,
  missingKeyOutgoing,
  runPipelinePre,
  runPipelinePost,
  runResponseGeneratedHooks,
  type PipelinePreResult,
} from "./pipeline.js";
import { generateWithReplay, MAX_REGENERATIONS, EMPTY_SPEND, addPassSpend } from "./hooks/response-replay.js";
import { openTurnJournal } from "./channels/turn-journal.js";
import { hookProvenance } from "./hooks/hook-runner.js";
import { runOptoutGate } from "./optout/index.js";
import { createLogger } from "./utils/create-logger.js";

const log = createLogger();

// Each turn runs in its own scope (request-path/turn-scope.ts): the id its
// assistant message will be saved under, so every model call, hook run and
// tool run of the turn points at it.
// 3a. Synchronous message handler
export async function handleMessage(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<TurnResult> {
  return runInTurn(newTurn(), () => handleMessageTurn(msg, abortSignal));
}

async function handleMessageTurn(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<TurnResult> {
  // GDPR opt-out gate (deterministic, pre-LLM, before Room/task routing so
  // STOP/START are always honored first). Returns a short-circuit reply
  // (possibly empty = no outbound) or proceeds to the normal pipeline.
  const optoutGate = await runOptoutGate(msg);
  if (!optoutGate.proceed) {
    return { text: optoutGate.reply, outcome: ANSWERED };
  }

  const effectiveInstanceId = msg.instanceId;

  // Check if this is a reply to an active webhook-triggered conversation.
  // Active triggers take priority over Room interception.
  const activeTrigger = await getActiveTrigger(effectiveInstanceId, msg.channelType, msg.channelId);
  if (!activeTrigger) {
    // Check if this message is a human reply to a Room's outbound channel
    const roomCheck = await getCachedRoomBySlug(effectiveInstanceId);
    if (
      roomCheck?.enabled &&
      roomCheck.outboundChannel === msg.channelType &&
      roomCheck.outboundTarget === msg.channelId
    ) {
      // The cycle sends by itself; the channel's tool gate keeps a burst from queuing twice.
      await roomScheduler.triggerImmediate(roomCheck, effectiveInstanceId, msg.text, msg.toolGate);
      return { text: "", outcome: ANSWERED };
    }
  }

  // Phase 1: Context preparation. A reply to a webhook-triggered message
  // continues the trigger's conversation, which holds its context.
  const pre = await runPipelinePre(msg, activeTrigger, abortSignal);
  // The turn's message id, so the pipeline trace links to the persisted
  // message by id (not fragile ordinal matching).
  return runBufferedTurn(msg, pre, abortSignal, pre.ctx.messageId);
}

/**
 * The supervisor's arguments for a turn, from its `runPipelinePre` result: the
 * same for a buffered and a streamed turn. The buffered one adds
 * `msg.toolObserver`; a streamed turn reports its tools in its own stream.
 */
export function superviseInputFrom(
  msg: IncomingMessage,
  pre: PipelinePreResult,
  abortSignal?: AbortSignal,
): SupervisorInput {
  const { ctx, messageText } = pre;
  const agentMeta = msg.metadata?.agentCall as AgentCallMetadata | undefined;
  return {
    message: messageText,
    conversationHistory: ctx.history,
    instanceId: ctx.instanceId,
    conversationId: ctx.conversationId,
    conversationSummary: ctx.conversationSummary,
    contextPrompt: ctx.contextPrompt,
    channelIdentity: ctx.channelIdentity,
    agentId: ctx.instanceConfig.agentId,
    provider: ctx.instanceConfig.provider,
    model: ctx.instanceConfig.model,
    apiKeys: ctx.instanceConfig.apiKeys,
    secrets: ctx.instanceConfig.secrets,
    langsmith: ctx.langsmith,
    memoryEnabled: ctx.instanceConfig.memoryEnabled,
    knowledgeEnabled: ctx.instanceConfig.knowledgeEnabled,
    thinkingEnabled: ctx.instanceConfig.thinkingEnabled,
    thinkingLevel: ctx.instanceConfig.thinkingLevel,
    temperature: ctx.instanceConfig.temperature ?? undefined,
    fastMode: ctx.instanceConfig.fastMode,
    attachments: msg.attachments,
    abortSignal,
    toolGate: msg.toolGate,
    turnAuthority: msg.turnAuthority,
    agentCallDepth: agentMeta?.depth,
    agentCallMetadata: agentMeta,
    stateBuffer: ctx.stateBuffer,
    stateInPromptEnabled: ctx.instanceConfig.stateInPromptEnabled,
    datetimeInjectionEnabled: ctx.instanceConfig.datetimeInjectionEnabled,
    datetime: ctx.instanceConfig.datetime,
    cacheConfig: ctx.instanceConfig.cacheConfig,
    intermediateText: ctx.instanceConfig.intermediateText,
    debugEnabled: ctx.instanceConfig.debugEnabled,
    messageId: ctx.messageId,
    // Conversational entry point: a real user behind a stable, reused
    // conversationId — safe to attempt MCP oauth servers (see SupervisorInput.allowOAuth).
    allowOAuth: true,
    mcpServers: pre.mcpServers,
    optoutHint:
      ctx.instanceConfig.optout.enabled && ctx.instanceConfig.optout.injectPromptHint
        ? { stopKeywords: ctx.instanceConfig.optout.stopKeywords, resumeKeywords: ctx.instanceConfig.optout.resumeKeywords }
        : undefined,
  };
}

/**
 * Run a turn from an already-computed `runPipelinePre` result: pre-LLM halt
 * short-circuit, else supervise + runPipelinePost (non-streamed). Shared by
 * `handleMessage` and the streaming handler's declare-and-buffer branch, so
 * the supervise+post logic (and `runPipelinePre`) is never duplicated.
 */
export async function runBufferedTurn(
  msg: IncomingMessage,
  pre: PipelinePreResult,
  abortSignal?: AbortSignal,
  assistantMessageId?: string,
): Promise<TurnResult> {
  const { ctx, contextPrepMs, messageText } = pre;

  // Pre-LLM hook halt: skip the LLM entirely and persist the canned reply as
  // the assistant message (full turn — runPipelinePost runs post-LLM hooks +
  // memory/summary and respects the abort/commit gate).
  if (pre.shortCircuit) {
    const { finalText, outcome } = await runPipelinePost({
      ctx,
      contextPrepMs,
      messageText,
      channel: msg.channelType,
      resultText: pre.shortCircuit.text,
      assistantMessageId,
      usage: { promptTokens: 0, completionTokens: 0 },
      durationMs: 0,
      toolBuildingMs: 0,
      isStreaming: false,
      abortSignal,
      persist: pre.shortCircuit.persist,
      provenance: hookProvenance(pre.hookExecutions),
    });
    return { text: finalText, outcome };
  }

  // Phase 3: Supervisor (LLM call + tool building), with response_generated
  // replay: a hook may discard the output and ask to re-run the real turn.
  const superviseArgs = { ...superviseInputFrom(msg, pre, abortSignal), toolObserver: msg.toolObserver };

  // Replay runs supervise up to MAX_REGENERATIONS+1×; accumulate the true spend
  // across every pass so pipeline_traces reflects the whole turn, not just the
  // delivered pass (each pass already logs to ai_logs on its own).
  let spend = EMPTY_SPEND;
  let replay;
  // One record for the whole turn: a pass that writes the reply again knows
  // which tool calls the earlier passes made, and runs none.
  const turnJournal = openTurnJournal({ instanceId: ctx.instanceId, conversationId: ctx.conversationId });
  try {
    replay = await generateWithReplay({
      generate: async () => {
        const r = await supervise({ ...superviseArgs, turnJournal });
        spend = addPassSpend(spend, r);
        return r;
      },
      evaluate: (text, regen) => runResponseGeneratedHooks(ctx, messageText, text, regen, abortSignal),
      maxRegenerations: MAX_REGENERATIONS,
      abortSignal,
      journal: turnJournal,
    });
  } catch (err) {
    if (isMissingApiKeyError(err)) {
      pipelineLog.response(ctx.instanceId, Date.now() - ctx.pipelineStart);
      return missingKeyOutgoing();
    }
    throw err;
  }
  const { result, finalText: replayText, outcome } = replay;
  const reply = {
    outcome: result.outcome,
    toolCalls: result.toolCallTraces?.map((t) => ({ name: t.name, durationMs: t.duration_ms })),
    usage: { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens },
  };

  // Only a genuine cap exhaustion warrants this warning: a mid-loop abort also
  // leaves `outcome.regenerate` set, but there the run is being cancelled (and
  // runPipelinePost's abort gate skips persistence), not hitting the cap.
  if (outcome.regenerate && !abortSignal?.aborted) {
    log.warn(
      "pipeline",
      `${ctx.conversationId}: regenerate still requested after MAX_REGENERATIONS=${MAX_REGENERATIONS} — delivering last output`,
    );
  }

  // Phase 4+5: Trace + afterResponse (skipped on abort). Pass the pre-computed
  // response_generated outcome so runPipelinePost neither re-runs those hooks
  // nor re-applies replace (replayText already reflects it).
  const post = await runPipelinePost({
    ctx,
    contextPrepMs,
    messageText,
    channel: msg.channelType,
    outcome: result.outcome,
    resultText: replayText,
    responseGenerated: outcome,
    steps: result.steps,
    reasoning: result.reasoning,
    exactTurn: result.exactTurn,
    assistantMessageId,
    toolCallTraces: result.toolCallTraces,
    // Spend fields are the SUM across replay passes; content fields (steps, tools,
    // reasoning, model…) are the delivered (last) pass.
    usage: {
      promptTokens: spend.promptTokens,
      completionTokens: spend.completionTokens,
      cachedInputTokens: spend.cachedInputTokens,
      cacheCreationInputTokens: spend.cacheCreationInputTokens,
      cacheCreation5mInputTokens: spend.cacheCreation5mInputTokens,
    },
    model: result.model,
    provider: result.provider,
    cost: spend.cost,
    thinking: result.thinking,
    temperature: result.temperature,
    durationMs: spend.llmCallMs,
    toolBuildingMs: spend.toolBuildingMs,
    isStreaming: false,
    abortSignal,
  });

  return { ...reply, text: post.finalText, outcome: post.outcome };
}
