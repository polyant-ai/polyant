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
import {
  TaskState,
  type AgentCard,
  type CancelTaskRequest,
  type Message,
  type SendMessageRequest,
  type StreamResponse,
  type Task,
} from "@a2a-js/sdk";
import { A2AError, TaskNotCancelableError } from "@a2a-js/sdk/errors";

import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { TtlCache } from "../../utils/ttl-cache.js";
import { findInstanceById } from "../../instances/store.js";
import type { InstanceSlug, InstanceUuid } from "../../instances/identifiers.js";
import type { StreamMessageHandler } from "../../channels/types.js";
import { BoundedTaskStore } from "./bounded-task.store.js";
import { buildAgentCard } from "./agent-card.builder.js";
import { createPolyantExecutor, type RunningTurns } from "./polyant-agent.executor.js";
import { A2aCancelRelay, type A2aCancelBus } from "./a2a-cancel-relay.js";
import { TERMINAL_STATES, type A2aTaskView } from "./postgres-task.store.js";

/** A store that hands each agent (by id) its own view of the tasks. */
export interface A2aTaskStores {
  viewFor(instanceId: string): TaskStore & Partial<Pick<A2aTaskView, "ownership">>;
  /** A turn of the task starts or ends in this process (the shared store claims the task meanwhile). */
  hold?(instanceId: string, taskId: string, onLost?: () => void): void;
  /** Claim an existing task for a follow-up turn, atomically (see `PostgresTaskStore.claim`). */
  claim?(instanceId: string, taskId: string, context: ServerCallContext): Promise<"claimed" | "busy">;
  /** Release a follow-up's claim if its turn never started (see `PostgresTaskStore.abandonClaim`). */
  abandonClaim?(instanceId: string, taskId: string): void;
  release?(instanceId: string, taskId: string): void;
  stop?(): void;
}

/** How long a cancel answered elsewhere waits for the stopped turn to be saved as canceled. */
const CANCELED_SAVE_TIMEOUT_MS = 10_000;
const CANCELED_SAVE_POLL_MS = 100;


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
  /** Handlers by agent id and slug: a slug can pass to another agent, its id never does. */
  private readonly cache = new TtlCache<string, DefaultRequestHandler>({ maxSize: 200, ttlMs: 30_000 });
  /**
   * taskId -> the AbortController of its in-flight turn, OUTSIDE the handler
   * cache on purpose. Held in the executor's closure it died with the cached
   * handler after 30s, so `tasks/cancel` on any longer-running task aborted
   * nothing and still answered success. Each `execute` deletes its own entry
   * when it finishes.
   */
  private readonly aborts = new Map<string, AbortController>();
  /** taskId -> the agent whose turn runs it here, so a relayed cancel stops only that agent's task. */
  private readonly agentOfTask = new Map<string, string>();
  /**
   * taskId -> the event bus of its running turn, shared by every handler for
   * the same reason as `aborts`. The SDK looks a running task up here for
   * `tasks/cancel` and `tasks/resubscribe`; with one manager per cached handler
   * a task that outlived its handler was unreachable, so cancel marked it
   * canceled without stopping the turn and resubscribe got no events. Task ids
   * are unique and every lookup first loads the task through the agent's own
   * store view, so sharing it across agents exposes nothing.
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
    const relay = new A2aCancelRelay(options.bus, (instanceId, taskId) =>
      this.agentOfTask.get(taskId) === instanceId ? this.aborts.get(taskId) : undefined,
    );
    await relay.start();
    this.taskStore = options.taskStore;
    this.cancelRelay = relay;
    this.cache.clear();
  }

  /** Stop answering other processes' cancels and claiming tasks (shutdown and tests). */
  async stop(): Promise<void> {
    this.taskStore.stop?.();
    await this.cancelRelay?.stop();
  }

  /**
   * The handler of agent `agentId`, the agent the request was authorized for,
   * reached under `slug`. The agent is read by its id, never by its slug: a slug
   * that passed to another agent since the check reaches neither that agent's
   * handler nor its tasks, and one that no longer names this agent is not found.
   * Handlers are cached by id and slug, so a renamed agent gets a fresh one.
   */
  async getHandler(agentId: InstanceUuid, slug: InstanceSlug): Promise<DefaultRequestHandler> {
    if (!this.streamHandler) throw new Error("A2aHandlerRegistry: stream message handler not set");
    const key = `${agentId}:${slug}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const instance = await findInstanceById(agentId);
    if (!instance || instance.slug !== slug) throw new NotFoundException(`Instance "${slug}" not found`);

    const { baseUrl } = await resolvePlatformSettings();
    const card = buildAgentCard(instance, baseUrl);
    const store = this.taskStore;
    const turns: RunningTurns = {
      started: (taskId, abort) => {
        this.agentOfTask.set(taskId, instance.id);
        store.hold?.(instance.id, taskId, () => abort.abort());
      },
      ended: (taskId) => {
        this.agentOfTask.delete(taskId);
        store.release?.(instance.id, taskId);
      },
    };
    const executor = createPolyantExecutor({ slug, agentId }, this.streamHandler, this.aborts, turns);
    const handler = new RelayingRequestHandler(card, store.viewFor(instance.id), executor, this.eventBuses, instance.id, this.cancelRelay, store);

    this.cache.set(key, handler);
    return handler;
  }
}

/**
 * The SDK's handler, with a cancel that reaches a turn running in another
 * process, and no second turn on a task another process is running.
 *
 * The SDK finds a running turn through this process's event buses only; for a
 * task it does not find there it marks the task canceled in the store and
 * answers success, while the turn elsewhere kept running. Here:
 *
 * - a task no live claim holds (its turn ended, or its process died and the
 *   claim lapsed) has no turn to stop: the SDK marks it canceled;
 * - a task another process claims is canceled through the relay, and the
 *   answer waits until the stopped turn has been saved as canceled;
 * - when that process does not answer, the cancel fails with an error the
 *   caller may retry. Silence is not proof that the turn stopped.
 */
class RelayingRequestHandler extends DefaultRequestHandler {
  constructor(
    card: AgentCard,
    private readonly tasks: TaskStore & Partial<Pick<A2aTaskView, "ownership">>,
    executor: AgentExecutor,
    private readonly buses: ExecutionEventBusManager,
    private readonly instanceId: string,
    private readonly relay: A2aCancelRelay | undefined,
    private readonly stores: A2aTaskStores,
  ) {
    super(card, tasks, executor, buses);
  }

  override async sendMessage(params: SendMessageRequest, context: ServerCallContext): Promise<Message | Task> {
    const claimed = await this.claimForFollowUp(params, context);
    try {
      return await super.sendMessage(params, context);
    } catch (err) {
      if (claimed) this.stores.abandonClaim?.(this.instanceId, claimed);
      throw err;
    }
  }

  override async *sendMessageStream(params: SendMessageRequest, context: ServerCallContext): AsyncGenerator<StreamResponse, void, undefined> {
    const claimed = await this.claimForFollowUp(params, context);
    try {
      yield* super.sendMessageStream(params, context);
    } catch (err) {
      if (claimed) this.stores.abandonClaim?.(this.instanceId, claimed);
      throw err;
    }
  }

  override async cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    if (!this.relay || !this.tasks.ownership || this.buses.getByTaskId(params.id, context)) {
      return super.cancelTask(params, context);
    }
    const owner = await this.tasks.ownership(params.id, context);
    if (!owner || TERMINAL_STATES.has(owner.state) || !owner.leaseLive) return super.cancelTask(params, context);
    if (!(await this.relay.requestCancel(this.instanceId, params.id))) {
      throw new A2AError({
        message: "Could not reach the engine process running this task; the task may still be running. Try the cancel again.",
        metadata: { retryable: "true" },
      });
    }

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

  /**
   * One turn per task at a time, across processes: a follow-up first claims
   * the task in the database, atomically, and is refused while another turn
   * holds it. Returns the claimed task id. When the request fails, the claim
   * is released only if the turn's executor never started; a started turn
   * keeps it until the turn ends.
   */
  private async claimForFollowUp(params: SendMessageRequest, context: ServerCallContext): Promise<string | undefined> {
    const taskId = params.message?.taskId;
    if (!this.relay || !this.stores.claim || !taskId) return undefined;
    if ((await this.stores.claim(this.instanceId, taskId, context)) === "busy") {
      throw new A2AError({
        message: "This task's turn is still running; send the follow-up once it has finished.",
        metadata: { retryable: "true" },
      });
    }
    return taskId;
  }
}
