// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";

import { AgentEvent, type AgentExecutor, type RequestContext, type ExecutionEventBus } from "@a2a-js/sdk/server";
import { TaskState, Role, type Task, type TaskStatus, type Message, type Part } from "@a2a-js/sdk";

import type { LeaseHold } from "../../background/work-lease.js";
import type { IncomingMessage, StreamMessageHandler, StreamOutgoingMessage } from "../../channels/types.js";
import type { InstanceSlug } from "../../instances/identifiers.js";
import type { ConfigRef } from "../../instances/config-source/config-source.js";
import { extractText } from "./a2a-context.js";
import { createLogger } from "../../utils/create-logger.js";

const a2aLog = createLogger();

function textPart(value: string): Part {
  return { content: { $case: "text", value }, metadata: undefined, filename: "", mediaType: "text/plain" };
}

function statusOf(state: TaskState, message?: Message): TaskStatus {
  return { state, message, timestamp: new Date().toISOString() };
}

function freshTask(ctx: RequestContext): Task {
  return {
    id: ctx.taskId,
    contextId: ctx.contextId,
    status: statusOf(TaskState.TASK_STATE_SUBMITTED),
    artifacts: [],
    history: [ctx.userMessage],
    metadata: undefined,
  };
}

function buildIncomingMessage(slug: InstanceSlug, ctx: RequestContext, configRef: ConfigRef | undefined): IncomingMessage {
  return {
    channelType: "agent",
    // ponytail: encode the A2A contextId into channelId so the pipeline's own
    // conversationId template (`${slug}:agent:${channelId}`) yields ONE
    // conversation per A2A context. The pipeline never reads
    // metadata.conversationId (only server-resolved overrides), so a constant
    // channelId would have collapsed all A2A traffic into a single conversation
    // per instance. ctx.contextId is always populated (SDK generates one when
    // the client omits it → a fresh conversation).
    channelId: `a2a:${ctx.contextId}`,
    instanceId: slug,
    userName: "a2a",
    text: extractText(ctx.userMessage),
    metadata: { source: "a2a" },
    ...(configRef ? { configRef } : {}),
  };
}

function buildReplyMessage(ctx: RequestContext, text: string): Message {
  return {
    messageId: randomUUID(),
    contextId: ctx.contextId,
    taskId: ctx.taskId,
    role: Role.ROLE_AGENT,
    parts: [textPart(text)],
    metadata: undefined,
    extensions: [],
    referenceTaskIds: [],
  };
}

function publishStatus(bus: ExecutionEventBus, ctx: RequestContext, state: TaskState, message?: Message): void {
  bus.publish(
    AgentEvent.statusUpdate({
      taskId: ctx.taskId,
      contextId: ctx.contextId,
      status: statusOf(state, message),
      metadata: undefined,
    }),
  );
}

/** Publishes one artifact-update event per non-empty text-delta chunk; stops early on abort. */
async function publishArtifactChunks(
  bus: ExecutionEventBus,
  ctx: RequestContext,
  stream: StreamOutgoingMessage,
  abort: AbortController,
): Promise<void> {
  let first = true;
  for await (const part of stream.fullStream as AsyncIterable<{ type: string; text?: string }>) {
    if (abort.signal.aborted) return;
    if (part.type === "text-delta" && part.text) {
      bus.publish(
        AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "response",
            name: "response",
            description: "",
            parts: [textPart(part.text)],
            metadata: undefined,
            extensions: [],
          },
          append: !first,
          lastChunk: false,
          metadata: undefined,
        }),
      );
      first = false;
    }
  }
}

export interface ActiveTurn {
  slug: InstanceSlug;
  controller: AbortController;
}

/**
 * Bridge the A2A execution seam to the Polyant streaming pipeline. One code
 * path serves both message/send and message/stream: the DefaultRequestHandler
 * collapses the published event stream into a Task for the non-streaming call.
 * Tasks are ephemeral — the pipeline is synchronous single-turn.
 *
 * `turns` maps a taskId to the slug and AbortController of its in-flight `execute`, so
 * `cancelTask` can interrupt it. It is passed IN rather than owned here: the
 * handler that holds this executor lives in a 30s TTL cache, and a closure map
 * would go with it — `tasks/cancel` on a task older than that found an empty
 * map and answered success while the turn kept running, which an LLM turn
 * regularly outlives.
 */
export function createPolyantExecutor(
  slug: InstanceSlug,
  streamHandler: StreamMessageHandler,
  turns: Map<string, ActiveTurn> = new Map(),
  holdLease?: (ctx: RequestContext) => LeaseHold,
  /** The configuration the agent's A2A traffic is served by: every turn reads it. Absent, the live one. */
  configRef?: ConfigRef,
): AgentExecutor {
  return {
    async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
      const abort = new AbortController();
      const lease = holdLease?.(ctx);
      lease?.signal.addEventListener("abort", () => abort.abort(), { once: true });
      turns.set(ctx.taskId, { slug, controller: abort });

      try {
        // Every execute() call MUST publish a task (or message) event FIRST —
        // including follow-up turns where ctx.task is already set — or the
        // server rejects the stream.
        bus.publish(AgentEvent.task(ctx.task ?? freshTask(ctx)));
        publishStatus(bus, ctx, TaskState.TASK_STATE_WORKING);

        const stream = await streamHandler(buildIncomingMessage(slug, ctx, configRef), abort.signal);
        // Cancellation or a failed reader can end execution before we await completion.
        stream.completed.catch(() => {});
        await publishArtifactChunks(bus, ctx, stream, abort);

        abort.signal.throwIfAborted();
        const { text, outcome } = await stream.completed;
        abort.signal.throwIfAborted();
        const state = {
          answered: TaskState.TASK_STATE_COMPLETED,
          refused: TaskState.TASK_STATE_REJECTED,
          failed: TaskState.TASK_STATE_FAILED,
        }[outcome.kind];
        const message = outcome.kind === "answered" ? text : text || outcome.reason;
        publishStatus(bus, ctx, state, buildReplyMessage(ctx, message));
      } catch (err) {
        const canceled = abort.signal.aborted;
        if (!canceled) {
          // Without this the A2A caller sees TASK_STATE_FAILED and the server
          // side is blank. Only the error message + routing identifiers are
          // logged — never the user message text or any secret.
          a2aLog.error("A2A", `execute failed (agent="${slug}" task="${ctx.taskId}")`, err);
        }
        publishStatus(bus, ctx, canceled ? TaskState.TASK_STATE_CANCELED : TaskState.TASK_STATE_FAILED);
      } finally {
        lease?.stop();
        turns.delete(ctx.taskId);
        bus.finished();
      }
    },

    async cancelTask(taskId: string, _bus: ExecutionEventBus): Promise<void> {
      turns.get(taskId)?.controller.abort();
    },
  };
}
