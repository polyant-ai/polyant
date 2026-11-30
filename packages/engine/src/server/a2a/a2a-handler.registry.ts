// SPDX-License-Identifier: AGPL-3.0-or-later

import { Injectable, NotFoundException } from "@nestjs/common";
import {
  DefaultExecutionEventBusManager,
  DefaultRequestHandler,
  type AgentExecutor,
  type ExecutionEventBusManager,
  type ServerCallContext,
  type TaskStore,
} from "@a2a-js/sdk/server";
import { TaskState, type AgentCard, type CancelTaskRequest, type Task } from "@a2a-js/sdk";
import { TaskNotCancelableError } from "@a2a-js/sdk/errors";

import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { TtlCache } from "../../utils/ttl-cache.js";
import { findInstanceBySlug } from "../../instances/store.js";
import type { InstanceSlug } from "../../instances/identifiers.js";
import type { StreamMessageHandler } from "../../channels/types.js";
import { BoundedTaskStore } from "./bounded-task.store.js";
import { buildAgentCard } from "./agent-card.builder.js";
import { createPolyantExecutor } from "./polyant-agent.executor.js";
import { A2aCancelRelay, type A2aCancelBus } from "./a2a-cancel-relay.js";

/** A store that hands each agent its own view of the tasks. */
export interface A2aTaskStores {
  viewFor(slug: string): TaskStore;
}

/** How long a cancel answered elsewhere waits for the stopped turn to be saved as canceled. */
const CANCELED_SAVE_TIMEOUT_MS = 10_000;
const CANCELED_SAVE_POLL_MS = 100;

const TERMINAL_STATES: ReadonlySet<TaskState> = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

/**
 * Lazily builds and TTL-caches one DefaultRequestHandler per instance slug (the
 * Agent Card is per-instance). The 30s TTL matches config-resolver, so card
 * edits (name/description) propagate without a restart.
 *
 * The running engine keeps tasks in Postgres (`PostgresTaskStore`, wired by
 * `shareAcrossProcesses` at boot), so any engine process answers for any task.
 * Until then, and in tests, they stay in this process's memory.
 *
 * One task store is shared across slugs, and in memory it is a `BoundedTaskStore` (NOT
 * the SDK's never-evicting `InMemoryTaskStore`): the handler cache bounds
 * HANDLERS, not tasks, and each saved task carries its message history, so an
 * unbounded store is a heap-exhaustion vector for a `@Public()` endpoint.
 *
 * The store is shared for that cap alone — each handler gets a `viewFor(slug)`
 * so tasks stay isolated per agent. Handing the raw store to every handler
 * would make `ListTasks` on one agent return every other agent's tasks: the
 * SDK's own tenant/owner scoping degenerates to a constant under the
 * `noAuthentication` user builder the controller mounts.
 */
@Injectable()
export class A2aHandlerRegistry {
  private streamHandler?: StreamMessageHandler;
  private taskStore: A2aTaskStores = new BoundedTaskStore();
  private cancelRelay?: A2aCancelRelay;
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

  setStreamMessageHandler(handler: StreamMessageHandler): void {
    this.streamHandler = handler;
  }

  /**
   * Share tasks and cancels with the other engine processes: tasks in `taskStore`
   * (Postgres) instead of this process's memory, and a cancel answered here for
   * a turn running elsewhere carried there through `bus`. Without it the
   * registry keeps one process's behaviour. Call it before serving requests.
   */
  async shareAcrossProcesses(options: { taskStore: A2aTaskStores; bus: A2aCancelBus }): Promise<void> {
    const relay = new A2aCancelRelay(options.bus, this.aborts);
    await relay.start();
    this.taskStore = options.taskStore;
    this.cancelRelay = relay;
    this.cache.clear();
  }

  /** Stop answering other processes' cancels (shutdown and tests). */
  async stop(): Promise<void> {
    await this.cancelRelay?.stop();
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
    const handler = new RelayingRequestHandler(card, this.taskStore.viewFor(slug), executor, this.eventBuses, this.cancelRelay);

    this.cache.set(slug, handler);
    return handler;
  }
}

/**
 * The SDK's handler, with a cancel that reaches a turn running in another
 * process. The SDK finds a running turn through this process's event buses
 * only; for a task it does not find there it marks the task canceled in the
 * store and answers success, while the turn elsewhere kept running.
 *
 * Here a task still running and unknown to this process is canceled through
 * the relay, and the answer waits until the stopped turn has been saved as
 * canceled. Only when no process holds the task does the SDK mark it canceled
 * itself: nothing is running it any more.
 */
class RelayingRequestHandler extends DefaultRequestHandler {
  constructor(
    card: AgentCard,
    private readonly tasks: TaskStore,
    executor: AgentExecutor,
    private readonly buses: ExecutionEventBusManager,
    private readonly relay: A2aCancelRelay | undefined,
  ) {
    super(card, tasks, executor, buses);
  }

  override async cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    if (!this.relay || this.buses.getByTaskId(params.id, context)) return super.cancelTask(params, context);
    const task = await this.tasks.load(params.id, context);
    if (!task || TERMINAL_STATES.has(task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED)) {
      return super.cancelTask(params, context);
    }
    if (!(await this.relay.requestCancel(params.id))) return super.cancelTask(params, context);

    const deadline = Date.now() + CANCELED_SAVE_TIMEOUT_MS;
    for (;;) {
      const latest = await this.tasks.load(params.id, context);
      const state = latest?.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
      if (latest && state === TaskState.TASK_STATE_CANCELED) return latest;
      if (TERMINAL_STATES.has(state) || Date.now() >= deadline) {
        throw new TaskNotCancelableError(`Task not cancelable: ${params.id}`);
      }
      await new Promise((resolve) => setTimeout(resolve, CANCELED_SAVE_POLL_MS));
    }
  }
}
