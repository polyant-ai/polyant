// SPDX-License-Identifier: AGPL-3.0-or-later

/** The conversational turn, streamed. Its buffered form is in `message-handler.ts`. */

import { newTurn, runInTurn } from "./request-path/turn-scope.js";
import { superviseStream } from "./agents/supervisor/index.js";
import { ANSWERED, type AgentCallMetadata, type IncomingMessage, type StreamOutgoingMessage } from "./channels/types.js";
import { pipelineLog } from "./utils/pipeline-logger.js";
import {
  isMissingApiKeyError,
  missingKeyStream,
  runPipelinePre,
  runPipelinePost,
  hasResponseMutatingHook,
} from "./pipeline.js";
import { hookProvenance } from "./hooks/hook-runner.js";
import { streamBufferedTurn } from "./buffered-turn-stream.js";
import { runOptoutGate } from "./optout/index.js";
import { runBufferedTurn } from "./message-handler.js";

// 3b. Streaming message handler (for OpenAI-compatible SSE)
export async function handleMessageStream(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<StreamOutgoingMessage> {
  return runInTurn(newTurn(), () => handleMessageStreamTurn(msg, abortSignal));
}

async function handleMessageStreamTurn(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<StreamOutgoingMessage> {
  // GDPR opt-out gate — same deterministic short-circuit as the sync path,
  // wrapped as a single-chunk stream (reusing the missing-key pattern below).
  const optoutGate = await runOptoutGate(msg);
  if (!optoutGate.proceed) {
    const reply = optoutGate.reply;
    async function* singleChunk() { if (reply) yield reply; }
    return {
      textStream: singleChunk(),
      fullStream: (async function* () { if (reply) yield { type: "text-delta", text: reply }; })(),
      completed: Promise.resolve({ text: reply, outcome: ANSWERED }),
    };
  }

  // Phase 1: Context preparation
  const pre = await runPipelinePre(msg, undefined, abortSignal);

  const { ctx, contextPrepMs, messageText } = pre;

  // Pre-LLM hook halt: emit the canned reply as a single-chunk stream and
  // persist it via runPipelinePost (post-LLM hooks + memory/summary run).
  if (pre.shortCircuit) {
    const canned = pre.shortCircuit.text;
    const haltMessageId = ctx.messageId;
    const completed = runPipelinePost({
      ctx,
      contextPrepMs,
      messageText,
      channel: msg.channelType,
      resultText: canned,
        assistantMessageId: haltMessageId,
      usage: { promptTokens: 0, completionTokens: 0 },
      durationMs: 0,
      toolBuildingMs: 0,
      isStreaming: true,
      abortSignal,
      persist: pre.shortCircuit.persist,
      provenance: hookProvenance(pre.hookExecutions),
    }).then(({ finalText, outcome, hookExecutions }) => ({ text: finalText, outcome, hookExecutions }));

    return {
      textStream: (async function* () { yield canned; })(),
      fullStream: (async function* () { yield { type: "text-delta", text: canned }; })(),
      completed,
      meta: { conversationId: ctx.conversationId, messageId: haltMessageId },
      hookExecutions: pre.hookExecutions,
    };
  }

  // Declare-and-buffer: an enabled response_generated hook whose function
  // declares mutatesResponse can replace the reply post-LLM, which cannot
  // coexist with streaming (tokens would already be sent). Serve the turn
  // non-streamed — runBufferedTurn supervises + applies any replaceResponse —
  // then emit the final text as a single chunk, after the turn's tool calls,
  // which stream as they happen. Reuses the computed `pre`, so
  // runPipelinePre (and its pre-LLM hooks) runs exactly once for the turn.
  if (await hasResponseMutatingHook(ctx.instanceId)) {
    // Pre-generate the persisted assistant id and thread it through so the
    // `meta` echoed in the SSE `done` event addresses the SAME row the debug
    // payload is stored on (parity with the halt + normal streaming paths).
    const bufferedMessageId = ctx.messageId;
    const buffered = await streamBufferedTurn((toolObserver) =>
      runBufferedTurn({ ...msg, toolObserver }, pre, abortSignal, bufferedMessageId));
    return {
      ...buffered,
      meta: { conversationId: ctx.conversationId, messageId: bufferedMessageId },
      hookExecutions: pre.hookExecutions,
    };
  }

  // Phase 3: Supervisor (LLM streaming + tool building)
  const agentMetaStream = msg.metadata?.agentCall as AgentCallMetadata | undefined;
  let stream;
  try {
    stream = await superviseStream({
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
      agentCallDepth: agentMetaStream?.depth,
      agentCallMetadata: agentMetaStream,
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
    });
  } catch (err) {
    if (isMissingApiKeyError(err)) {
      pipelineLog.response(ctx.instanceId, Date.now() - ctx.pipelineStart);
      return missingKeyStream();
    }
    throw err;
  }

  // Pre-generate the assistant message id so first-party SSE consumers can
  // echo it (with the conversationId) before persistence completes — used to
  // fetch the per-message debug payload without ordinal-matching.
  const assistantMessageId = ctx.messageId;

  // Phase 4+5: Deferred — runs after stream completes (skipped on abort)
  const completed = stream.completed.then(async (result) => {
    // The stream has ended: its last text is with the client.
    const replySentAt = Date.now();
    const { finalText, outcome, hookExecutions } = await runPipelinePost({
      replySentAt,
      ctx,
      contextPrepMs,
      messageText,
      channel: msg.channelType,
      outcome: result.outcome,
      resultText: result.text,
      steps: result.steps,
      reasoning: result.reasoning,
      exactTurn: result.exactTurn,
      assistantMessageId,
      toolCallTraces: result.toolCallTraces,
      usage: result.usage,
      model: result.model,
      provider: result.provider,
      cost: result.cost,
      thinking: result.thinking,
      temperature: result.temperature,
      durationMs: result.durationMs,
      toolBuildingMs: result.toolBuildingMs,
      ttfbMs: result.ttfbMs,
      isStreaming: true,
      abortSignal,
    });

    return { text: finalText, outcome, hookExecutions };
  });

  return {
    textStream: stream.textStream,
    fullStream: stream.fullStream,
    completed,
    meta: { conversationId: ctx.conversationId, messageId: assistantMessageId },
    hookExecutions: pre.hookExecutions,
  };
}
