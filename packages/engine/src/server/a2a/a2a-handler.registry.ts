// SPDX-License-Identifier: AGPL-3.0-or-later

import { Injectable, NotFoundException } from "@nestjs/common";
import { DefaultExecutionEventBusManager, DefaultRequestHandler, type ServerCallContext } from "@a2a-js/sdk/server";
import type { CancelTaskRequest, Task } from "@a2a-js/sdk";

import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { TtlCache } from "../../utils/ttl-cache.js";
import { findInstanceBySlug } from "../../instances/store.js";
import type { InstanceSlug } from "../../instances/identifiers.js";
import type { StreamMessageHandler } from "../../channels/types.js";
import { createLogger } from "../../utils/create-logger.js";
import { PostgresTaskStore, listTasksRefused, refuseMessageToRunningTask, type TaskLiveness } from "./postgres-task.store.js";
import { buildAgentCard } from "./agent-card.builder.js";
import { createPolyantExecutor } from "./polyant-agent.executor.js";

const log = createLogger();

/**
 * Where a cancel answered here goes when the task's turn does not run here.
 * None by default: a task whose turn is not running here is not running at
 * all, and the SDK's cancel marks it canceled. A deployment that runs turns
 * elsewhere registers one at boot, and hands the cancels it receives to
 * {@link A2aHandlerRegistry.receiveCancel}.
 */
export interface A2aCancelRelay {
  announce(taskId: string): Promise<void>;
}

/**
 * Lazily builds and TTL-caches one DefaultRequestHandler per instance slug (the
 * Agent Card is per-instance). The 30s TTL matches config-resolver, so card
 * edits (name/description) propagate without a restart.
 *
 * One task store is shared across slugs, and it is a bounded
 * `PostgresTaskStore` (NOT the SDK's never-evicting `InMemoryTaskStore`): the
 * handler cache bounds HANDLERS, not tasks, and each saved task carries its
 * message history, so an unbounded store is an exhaustion vector for a
 * `@Public()` endpoint. Being in Postgres, a task survives a restart.
 *
 * The store is shared for that cap alone — each handler gets a `viewFor(slug)`
 * so tasks stay isolated per agent: the SDK's own tenant/owner scoping
 * degenerates to a constant under the `noAuthentication` user builder the
 * controller mounts. For the same reason `ListTasks` is refused: within one
 * agent nothing tells one caller's tasks from another's.
 */
@Injectable()
export class A2aHandlerRegistry {
  private streamHandler?: StreamMessageHandler;
  private readonly taskStore = new PostgresTaskStore();
  private readonly cache = new TtlCache<string, DefaultRequestHandler>({ maxSize: 200, ttlMs: 30_000 });
  /**
   * taskId -> the AbortController of its in-flight turn, OUTSIDE the handler
   * cache on purpose. Held in the executor's closure it died with the cached
   * handler after 30s, so `tasks/cancel` on any longer-running task aborted
   * nothing and still answered success. Each `execute` deletes its own entry
   * when it finishes.
   */
  private readonly aborts = new Map<string, AbortController>();
  /**
   * taskId -> the event bus of its running turn, shared by every handler for
   * the same reason as `aborts`. The SDK looks a running task up here for
   * `tasks/cancel` and `tasks/resubscribe`; with one manager per cached handler
   * a task that outlived its handler was unreachable, so cancel marked it
   * canceled without stopping the turn and resubscribe got no events. Task ids
   * are unique and every lookup first loads the task through the agent's own
   * store view, so sharing it across slugs exposes nothing.
   */
  private readonly eventBuses = new DefaultExecutionEventBusManager();

  private cancelRelay: A2aCancelRelay | null = null;

  setStreamMessageHandler(handler: StreamMessageHandler): void {
    this.streamHandler = handler;
  }

  /** Sets (or, with null, removes) where the cancels of turns not running here go. */
  setCancelRelay(relay: A2aCancelRelay | null): void {
    this.cancelRelay = relay;
  }

  /** Sets how a task left working by a turn not running here is told from one still running. */
  setTaskLiveness(liveness: TaskLiveness): void {
    this.taskStore.setLiveness(liveness);
  }

  /** The tasks whose turn runs here, by agent slug and task id. */
  runningTasks(): Array<{ slug: string; taskId: string }> {
    return this.taskStore.runningTasks().filter(({ taskId }) => this.aborts.has(taskId));
  }

  /**
   * A cancel recorded for a task whose turn runs here: the turn is aborted, and
   * the task is read from the table from now on, which says it is canceled.
   */
  receiveCancel(taskId: string): void {
    this.taskStore.forgetRunning(taskId);
    this.aborts.get(taskId)?.abort();
  }

  /**
   * After the SDK canceled a task whose turn does not run here, hand the
   * cancel to the relay. The SDK has already loaded the task through the
   * agent's own store view and marked it canceled, so a cancel for an unknown,
   * foreign or finished task throws before anything is sent.
   */
  private async cancelTask(
    handler: DefaultRequestHandler,
    cancel: (params: CancelTaskRequest, context: ServerCallContext) => Promise<Task>,
    params: CancelTaskRequest,
    context: ServerCallContext,
  ): Promise<Task> {
    const runsHere = this.aborts.has(params.id);
    const task = await cancel.call(handler, params, context);
    if (!runsHere && this.cancelRelay) {
      await this.cancelRelay.announce(params.id).catch((err: unknown) =>
        log.error("A2A", `could not announce the cancel of task "${params.id}"`, err),
      );
    }
    return task;
  }

  async getHandler(slug: InstanceSlug): Promise<DefaultRequestHandler> {
    const cached = this.cache.get(slug);
    if (cached) return cached;
    if (!this.streamHandler) throw new Error("A2aHandlerRegistry: stream message handler not set");

    const instance = await findInstanceBySlug(slug);
    if (!instance) throw new NotFoundException(`Instance "${slug}" not found`);

    const { baseUrl } = await resolvePlatformSettings();
    const card = buildAgentCard(instance, baseUrl);
    const executor = createPolyantExecutor(slug, this.streamHandler, this.aborts);
    const store = this.taskStore.viewFor(slug);
    const handler = new DefaultRequestHandler(card, store, executor, this.eventBuses);
    const cancel = handler.cancelTask;
    handler.cancelTask = (params, context) => this.cancelTask(handler, cancel, params, context);
    handler.listTasks = () => Promise.reject(listTasksRefused());
    // One turn per task: a message to a task whose turn runs is refused before the SDK starts another.
    const send = handler.sendMessage;
    handler.sendMessage = async (params, context) => {
      await refuseMessageToRunningTask(store, params.message?.taskId, context);
      return send.call(handler, params, context);
    };
    const sendStream = handler.sendMessageStream;
    handler.sendMessageStream = async function* (params, context) {
      await refuseMessageToRunningTask(store, params.message?.taskId, context);
      yield* sendStream.call(handler, params, context);
    };

    this.cache.set(slug, handler);
    return handler;
  }
}
