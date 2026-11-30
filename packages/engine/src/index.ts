// SPDX-License-Identifier: AGPL-3.0-or-later

import "reflect-metadata";
import { newTurn, runInTurn } from "./request-path/turn-scope.js";
import { installFileLogger, shutdownFileLogger } from "./utils/file-logger.js";
installFileLogger();

import { config } from "./config.js";
import { retiredEnvironmentWarnings } from "./config-retired.js";
import { db, queryClient } from "./database/client.js";
import { initAIGateway, shutdown as shutdownGateway } from "./ai-gateway/index.js";
import { initMemory } from "./memory/index.js";
import { startStuckDocumentSweep } from "./knowledge/stuck-document-sweep.js";
import { supervise, superviseStream } from "./agents/supervisor/index.js";
import { channelManager } from "./channels/channel-manager.js";
import { listAllInstances } from "./instances/store.js";
import { startServer } from "./server/main.js";
import { closeHttpServer, runShutdownSteps, HTTP_SHUTDOWN_GRACE_MS } from "./server/graceful-close.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import { closeActivityStreams } from "./activity-stream/activity-stream.controller.js";
import { type AgentCallMetadata, type IncomingMessage, type OutgoingMessage, type StreamOutgoingMessage } from "./channels/types.js";
import { pipelineLog } from "./utils/pipeline-logger.js";
import { loadAllTools, getToolRegistry } from "./agents/tools/registry.js";
import { loadAllHooks } from "./hooks/hook-loader.js";
import { syncToolsToDb } from "./agents/tools/tools-sync.js";
import { initializeBufferedInsertQueues, shutdownBufferedInsertQueues } from "./utils/buffered-insert-queue.js";
import { seedInitialAdmin } from "./users/seed.js";
import { schedulerService } from "./scheduled-tasks/scheduler.service.js";
import { roomScheduler } from "./room/room-scheduler.js";
import { getRoomBySlug, type RoomConfig } from "./room/room.store.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { getActiveTrigger } from "./webhooks/active-triggers.js";
import { TtlCache } from "./utils/ttl-cache.js";
import {
  isMissingApiKeyError,
  missingKeyOutgoing,
  missingKeyStream,
  runPipelinePre,
  runPipelinePost,
  hasResponseMutatingHook,
  runResponseGeneratedHooks,
  type PipelinePreResult,
} from "./pipeline.js";
import { generateWithReplay, MAX_REGENERATIONS, EMPTY_SPEND, addPassSpend } from "./hooks/response-replay.js";
import { hookProvenance } from "./hooks/hook-runner.js";
import { streamBufferedTurn } from "./buffered-turn-stream.js";
import { runOptoutGate } from "./optout/index.js";
import { closeMcpClientPool } from "./agents/tools/mcp/mcp-client-pool.js";
import { createLogger } from "./utils/create-logger.js";
import { startCacheInvalidation } from "./database/cache-invalidation.js";
import { useArtifactStore } from "./agents/tools/artifact-store.js";
import { PostgresArtifactStore } from "./agents/tools/postgres-artifact.store.js";
import { startHandoffSweep } from "./background/handoff-sweep.js";

const log = createLogger();

// ---------------------------------------------------------------------------
// Module-level caches (kept in index.ts — they depend on DB lookups)
// ---------------------------------------------------------------------------

// Cached room lookup to avoid 2 DB queries per incoming message
const roomCache = new TtlCache<string, RoomConfig | null>({ maxSize: 500, ttlMs: 30_000 });

async function getCachedRoom(slug: string): Promise<RoomConfig | null> {
  if (roomCache.has(slug)) return roomCache.get(slug)!;
  const room = await getRoomBySlug(asInstanceSlug(slug));
  roomCache.set(slug, room);
  return room;
}

/**
 * Format `postgresql://user:password@host:port/db` as `db @ host:port (user)`
 * for the boot summary. The password is NEVER included. Falls back to the
 * raw URL with the password masked if parsing fails.
 */
function formatDbTarget(databaseUrl: string): string {
  try {
    const u = new URL(databaseUrl);
    const dbName = u.pathname.replace(/^\//, "") || "(default)";
    const port = u.port || "5432";
    const user = u.username ? ` (${decodeURIComponent(u.username)})` : "";
    return `${dbName} @ ${u.hostname}:${port}${user}`;
  } catch {
    // Last-resort masking — never let a raw password reach stdout.
    return databaseUrl.replace(/:\/\/([^:]+):[^@]+@/, "://$1:****@");
  }
}

/** Run a boot step whose failure must not stop the boot: log it and carry on. */
async function nonFatal(label: string, run: () => Promise<unknown>, withStack = false): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (withStack) console.error(label, fatalDetail(err));
    else log.error("boot", label, err);
  }
}

// ---------------------------------------------------------------------------
// main()
// ---------------------------------------------------------------------------

async function main() {
  console.log("Polyant starting...");
  for (const warning of retiredEnvironmentWarnings()) log.warn("boot", warning);

  // 1. Initialize AI Gateway (logging + LangSmith) + Trace Store
  initAIGateway(db);
  initializeBufferedInsertQueues(db);

  // 1b. Load tool registry (auto-discover *.tool.ts files)
  await loadAllTools();
  log.info("boot", "Tool registry loaded");

  // 1b-0. Load hook function registry (auto-discover *.hook.ts files)
  await loadAllHooks();
  log.info("boot", "Hook function registry loaded");


  // 1b-ii. Sync tool registry to DB
  await syncToolsToDb();
  log.info("boot", "Tool registry synced to DB");

  // The remaining boot steps touch the database independently of each other and of the
  // tool registry, so they run together.
  const [, pgvectorStatus, stopStuckDocumentSweep] = await Promise.all([
    // Seed initial platform admin if the users table is empty (idempotent), so the
    // system is "ready for first access" the moment the server is up.
    nonFatal("[users] Initial admin seed failed:", () => seedInitialAdmin(), true),
    // Initialize memory layer (pgvector).
    initMemory(),
    // Fail knowledge documents whose ingestion died with its process, now and
    // periodically after.
    startStuckDocumentSweep(),
    // Room events a dead process left in processing have no boot step: another
    // replica may be running their cycle right now. The room tick requeues them once
    // their lease has expired.
  ]);

  // --- Message handlers (sync + streaming) ---

  // Each turn runs in its own scope (request-path/turn-scope.ts): the id its
  // assistant message will be saved under, so every model call, hook run and
  // tool run of the turn points at it.
  // 3a. Synchronous message handler
  async function handleMessage(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<OutgoingMessage> {
    return runInTurn(newTurn(), () => handleMessageTurn(msg, abortSignal));
  }

  async function handleMessageTurn(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<OutgoingMessage> {
    // GDPR opt-out gate (deterministic, pre-LLM, before Room/task routing so
    // STOP/START are always honored first). Returns a short-circuit reply
    // (possibly empty = no outbound) or proceeds to the normal pipeline.
    const optoutGate = await runOptoutGate(msg);
    if (!optoutGate.proceed) {
      return {
        text: optoutGate.reply,
        optoutConfirmation: true,
        ...(optoutGate.saved ? { outcome: "saved" as const } : {}),
      };
    }

    const effectiveInstanceId = msg.instanceId;

    // Check if this is a reply to an active webhook-triggered conversation.
    // Active triggers take priority over Room interception.
    const activeTrigger = await getActiveTrigger(effectiveInstanceId, msg.channelType, msg.channelId);
    if (!activeTrigger) {
      // Check if this message is a human reply to a Room's outbound channel
      const roomCheck = await getCachedRoom(effectiveInstanceId);
      if (
        roomCheck?.enabled &&
        roomCheck.outboundChannel === msg.channelType &&
        roomCheck.outboundTarget === msg.channelId
      ) {
        // The cycle sends by itself; the channel's tool gate keeps a burst from queuing twice.
        // Keyed by the deliveries the run answers, when the ingress keeps them,
        // so a run replayed after a crash does not queue the message twice.
        const dedupeKey = msg.deliveryRefs?.length ? `deliveries:${msg.deliveryRefs.join(",")}` : undefined;
        await roomScheduler.triggerImmediate(roomCheck, effectiveInstanceId, msg.text, msg.toolGate, msg.authority, dedupeKey);
        return { text: "", outcome: "handed-off" };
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
   * Run a turn from an already-computed `runPipelinePre` result: pre-LLM halt
   * short-circuit, else supervise + runPipelinePost (non-streamed). Shared by
   * `handleMessage` and the streaming handler's declare-and-buffer branch, so
   * the supervise+post logic (and `runPipelinePre`) is never duplicated.
   */
  async function runBufferedTurn(
    msg: IncomingMessage,
    pre: PipelinePreResult,
    abortSignal?: AbortSignal,
    assistantMessageId?: string,
  ): Promise<OutgoingMessage> {
    const { ctx, contextPrepMs, messageText } = pre;

    // Pre-LLM hook halt: skip the LLM entirely and persist the canned reply as
    // the assistant message (full turn — runPipelinePost runs post-LLM hooks +
    // memory/summary and respects the abort/commit gate).
    if (pre.shortCircuit) {
      const { finalText, followUp, saved } = await runPipelinePost({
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
      return { text: finalText, ...(followUp ? { followUp } : {}), ...(saved ? { outcome: "saved" as const } : {}) };
    }

    // Phase 3: Supervisor (LLM call + tool building), with response_generated
    // replay: a hook may discard the output and ask to re-run the real turn.
    const agentMeta = msg.metadata?.agentCall as AgentCallMetadata | undefined;
    const superviseArgs = {
      message: messageText,
      conversationHistory: ctx.history,
      instanceId: ctx.instanceId,
      conversationId: ctx.conversationId,
      conversationSummary: ctx.conversationSummary,
      contextPrompt: ctx.contextPrompt,
      channelIdentity: ctx.channelIdentity,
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
      authority: msg.authority,
      toolObserver: msg.toolObserver,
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

    // Replay runs supervise up to MAX_REGENERATIONS+1×; accumulate the true spend
    // across every pass so pipeline_traces reflects the whole turn, not just the
    // delivered pass (each pass already logs to ai_logs on its own).
    let spend = EMPTY_SPEND;
    let replay;
    try {
      replay = await generateWithReplay({
        generate: async () => {
          const r = await supervise(superviseArgs);
          spend = addPassSpend(spend, r);
          return r;
        },
        evaluate: (text, regen) => runResponseGeneratedHooks(ctx, messageText, text, regen, abortSignal),
        maxRegenerations: MAX_REGENERATIONS,
        abortSignal,
      });
    } catch (err) {
      if (isMissingApiKeyError(err)) {
        pipelineLog.response(ctx.instanceId, Date.now() - ctx.pipelineStart);
        return missingKeyOutgoing();
      }
      throw err;
    }
    const { result, finalText: replayText, outcome } = replay;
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
    const { finalText, followUp, saved } = await runPipelinePost({
      ctx,
      contextPrepMs,
      messageText,
      channel: msg.channelType,
      resultText: replayText,
      responseGenerated: outcome,
      steps: result.steps,
      reasoning: result.reasoning,
      debugPayload: result.debugPayload,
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

    return {
      text: finalText,
      ...(followUp ? { followUp } : {}),
      ...(saved ? { outcome: "saved" as const } : {}),
      toolCalls: result.toolCallTraces?.map((t) => ({ name: t.name, durationMs: t.duration_ms })),
      usage: result.usage ? { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens } : undefined,
    };
  }

  // 3b. Streaming message handler (for OpenAI-compatible SSE)
  async function handleMessageStream(msg: IncomingMessage, abortSignal?: AbortSignal): Promise<StreamOutgoingMessage> {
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
        completed: Promise.resolve({ text: reply }),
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
      }).then(({ finalText, hookExecutions }) => ({ text: finalText, hookExecutions }));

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
      const completed = buffered.turn.then(({ text }) => ({ text, hookExecutions: [] }));
      // A failure after the first tool reaches the caller through the streams,
      // and a caller stopped by it never awaits `completed`.
      completed.catch(() => undefined);
      return {
        textStream: buffered.textStream,
        fullStream: buffered.fullStream,
        completed,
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
        authority: msg.authority,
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
      const { finalText, hookExecutions } = await runPipelinePost({
        replySentAt,
        ctx,
        contextPrepMs,
        messageText,
        channel: msg.channelType,
        resultText: result.text,
        steps: result.steps,
          reasoning: result.reasoning,
        debugPayload: result.debugPayload,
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

      return { text: finalText, hookExecutions };
    });

    return {
      textStream: stream.textStream,
      fullStream: stream.fullStream,
      completed,
      meta: { conversationId: ctx.conversationId, messageId: assistantMessageId },
      hookExecutions: pre.hookExecutions,
    };
  }

  // Follow the other processes' cache invalidations before serving any request.
  await startCacheInvalidation(queryClient);

  // Tool artifact handoffs in Postgres when several processes serve the same agents.
  if (config.artifacts.store === "postgres") useArtifactStore(new PostgresArtifactStore());
  // Expired A2A tasks and artifacts are deleted on a clock, by one process at a time.
  const stopHandoffSweep = startHandoffSweep();

  // 4. Start NestJS HTTP server (OpenAI-compatible API)
  const nestApp = await startServer(handleMessage, handleMessageStream);

  // 5. Start per-instance channel adapters from DB, following saves made
  // through another process from before the configs are read.
  channelManager.setMessageHandler(handleMessage);
  await channelManager.listenForChanges(queryClient);

  const allInstances = await listAllInstances();
  for (const inst of allInstances) {
    if (inst.status === "active") {
      channelManager.startAllForInstance(inst.slug).catch((err) => {
        log.error("boot", `Failed to start channels for instance "${inst.slug}" — skipping`, err);
      });
    }
  }

  // 6. Start scheduled task scheduler
  schedulerService.initialize(handleMessage);
  await schedulerService.start();

  // 7. Start room scheduler
  roomScheduler.start();

  const activeChannels = channelManager.getActiveChannels();

  // Build the boot summary. Keep it compact (5-7 lines) and STRIP any password
  // from the connection string before printing — config.postgres.databaseUrl
  // is the raw form `postgresql://user:password@host:port/db`.
  const dbTarget = formatDbTarget(config.postgres.databaseUrl);
  const allTools = Array.from(getToolRegistry().values());
  const harnessTools = allTools.filter((t) => t.harness).length;

  console.log("\nPolyant ready!");
  console.log(`Database:       ${dbTarget}`);
  console.log(`pgvector:       ${pgvectorStatus}`);
  console.log(`Tools registered: ${allTools.length} (${harnessTools} harness)`);
  console.log(`Active channels: ${activeChannels.length > 0 ? activeChannels.map((c) => `${c.instanceSlug}:${c.channelType}`).join(", ") : "none"}`);
  console.log(`HTTP API:       http://localhost:${config.server.port}/v1`);
  console.log(`Admin panel:    open the web package separately (default :3000)`);

  // Graceful shutdown. The steps run in order and each on its own (see
  // `runShutdownSteps`), so one that fails cannot keep the process alive.
  const shutdown = async () => {
    log.info("boot", "Shutting down...");
    let failed: string[] = [];
    try {
      failed = await runShutdownSteps([
        {
          // First: a tick during the HTTP grace period below would start a turn
          // nothing waits for, cut mid-run by the exit.
          name: "schedulers",
          run: () => {
            schedulerService.shutdown();
            roomScheduler.shutdown();
            stopStuckDocumentSweep();
          },
        },
        {
          // Activity streams never end on their own, so the HTTP server would wait
          // on them for good: end them first. Anything else still open (a turn
          // streaming its reply) gets a bounded grace period, so the flushes and
          // shutdowns below always run before the platform kills the process.
          // Turns a webhook already acknowledged (Telegram, Slack, Twilio, event
          // webhooks) are no longer open requests, and their sender will not retry
          // them; Room cycles and scheduled-task runs already started have no request
          // at all. Wait for those within the same grace period. One still running
          // after it is cut, and its lease lets another replica take it up.
          name: "HTTP server and background turns",
          run: async () => {
            const streams = closeActivityStreams();
            const [{ forced }, background] = await Promise.all([
              closeHttpServer(nestApp),
              drainBackgroundTurns(HTTP_SHUTDOWN_GRACE_MS),
            ]);
            log.info("boot", `HTTP server closed (${streams} activity stream(s) ended${forced ? ", in-flight requests cut after the grace period" : ""})`);
            if (background.pending > 0) {
              log.warn("boot", `${background.pending} background turn(s) still running after the grace period; they are cut off`);
            }
          },
        },
        { name: "handoff sweep", run: () => stopHandoffSweep() },
        { name: "channels", run: () => channelManager.shutdownAll() },
        { name: "MCP client pool", run: () => closeMcpClientPool() },
        { name: "buffered log writers", run: () => shutdownBufferedInsertQueues() },
        { name: "AI gateway", run: () => shutdownGateway() },
        { name: "file logger", run: () => shutdownFileLogger() },
      ]);
    } finally {
      process.exit(failed.length > 0 ? 1 : 0);
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Log an error's message + stack but NOT its custom fields: driver-level errors
// (pg, AWS SDK, fetch) routinely carry the connection string, config or headers on
// the error object, and these two handlers log whatever reaches the top of the process.
function fatalDetail(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

// Prevent unhandled rejections from crashing the process (e.g. async adapter failures)
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (non-fatal):", fatalDetail(reason));
});

main().catch((err) => {
  console.error("Fatal error:", fatalDetail(err));
  process.exit(1);
});
