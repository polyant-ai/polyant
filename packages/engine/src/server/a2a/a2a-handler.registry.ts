// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { Injectable, NotFoundException } from "@nestjs/common";
import { DefaultExecutionEventBusManager, DefaultRequestHandler, type ServerCallContext } from "@a2a-js/sdk/server";
import type { CancelTaskRequest, Task } from "@a2a-js/sdk";

import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { TtlCache } from "../../utils/ttl-cache.js";
import { findInstanceBySlug } from "../../instances/store.js";
import type { InstanceSlug } from "../../instances/identifiers.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { LIVE_CONFIG, type ConfigRef } from "../../instances/config-source/config-source.js";
import type { StreamMessageHandler } from "../../channels/types.js";
import { createLogger } from "../../utils/create-logger.js";
import { PostgresTaskStore } from "./postgres-task.store.js";
import { buildAgentCard } from "./agent-card.builder.js";
import { createPolyantExecutor } from "./polyant-agent.executor.js";

const log = createLogger();

/** The Postgres notification channel that carries `tasks/cancel` to the process running the task. */
export const A2A_CANCEL_CHANNEL = "polyant_a2a_cancel";

/** What the engine's Postgres client offers: `LISTEN` on a dedicated connection, and `NOTIFY`. */
export interface A2aCancelBus {
  listen(channel: string, onNotify: (payload: string) => void): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): PromiseLike<unknown>;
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
 * `@Public()` endpoint. Being in Postgres, a task is found by every process.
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

  /** Tells this registry's own cancel signals apart from another process's. */
  private readonly origin = randomUUID();
  private cancelBus: A2aCancelBus | null = null;
  private stopListening: (() => Promise<void>) | null = null;

  setStreamMessageHandler(handler: StreamMessageHandler): void {
    this.streamHandler = handler;
  }

  /**
   * Follow the cancels other processes receive for tasks whose turn runs here.
   * The abort of a running turn exists only in the process running it, so a
   * `tasks/cancel` answered by another process marked the task canceled while
   * the turn went on. Call it before the process serves A2A requests.
   */
  async listenForCancels(bus: A2aCancelBus): Promise<void> {
    if (this.stopListening) return;
    const subscription = await bus.listen(A2A_CANCEL_CHANNEL, (payload) => this.onCancelSignal(payload));
    this.cancelBus = bus;
    this.stopListening = () => subscription.unlisten();
  }

  /** Stop following and sending cancels. Shutdown and tests. */
  async stopListeningForCancels(): Promise<void> {
    const stop = this.stopListening;
    this.stopListening = null;
    this.cancelBus = null;
    await stop?.();
  }

  /**
   * After the SDK canceled a task whose turn does not run here, ask the other
   * processes to abort it. The SDK has already loaded the task through the
   * agent's own store view and marked it canceled, so a cancel for an unknown,
   * foreign or finished task throws before anything is sent; one for a task no
   * process runs any more is a signal nobody acts on.
   */
  private async cancelTask(
    handler: DefaultRequestHandler,
    cancel: (params: CancelTaskRequest, context: ServerCallContext) => Promise<Task>,
    params: CancelTaskRequest,
    context: ServerCallContext,
  ): Promise<Task> {
    const runsHere = this.aborts.has(params.id);
    const task = await cancel.call(handler, params, context);
    if (!runsHere && this.cancelBus) {
      const payload = JSON.stringify({ origin: this.origin, taskId: params.id });
      await Promise.resolve(this.cancelBus.notify(A2A_CANCEL_CHANNEL, payload)).catch((err: unknown) =>
        log.error("A2A", `could not announce the cancel of task "${params.id}"`, err),
      );
    }
    return task;
  }

  private onCancelSignal(payload: string): void {
    let signal: { origin?: unknown; taskId?: unknown };
    try {
      signal = JSON.parse(payload) as typeof signal;
    } catch {
      return;
    }
    if (signal.origin === this.origin || typeof signal.taskId !== "string") return;
    this.aborts.get(signal.taskId)?.abort();
  }

  /**
   * The handler serving `slug` under `ref`, the configuration the request was
   * let in under: its card is read under it and its turns read it. Cached per
   * agent and ref, so a request never meets a card or turn of another one.
   */
  async getHandler(slug: InstanceSlug, ref: ConfigRef = LIVE_CONFIG): Promise<DefaultRequestHandler> {
    const key = ref.kind === "live" ? slug : `${slug}@${ref.id}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    if (!this.streamHandler) throw new Error("A2aHandlerRegistry: stream message handler not set");

    // The name and description are the agent's identity, on its row; whether the
    // card advertises a key is a setting, read under `ref`.
    const instance = await findInstanceBySlug(slug);
    if (!instance) throw new NotFoundException(`Instance "${slug}" not found`);
    const { authEnabled } = await resolveInstanceConfig(slug, ref);

    const { baseUrl } = await resolvePlatformSettings();
    const card = buildAgentCard({ slug: instance.slug, name: instance.name, description: instance.description, authEnabled }, baseUrl);
    const executor = createPolyantExecutor(slug, this.streamHandler, this.aborts, ref);
    const handler = new DefaultRequestHandler(card, this.taskStore.viewFor(slug), executor, this.eventBuses);
    const cancel = handler.cancelTask;
    handler.cancelTask = (params, context) => this.cancelTask(handler, cancel, params, context);

    this.cache.set(key, handler);
    return handler;
  }
}
