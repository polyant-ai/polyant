// SPDX-License-Identifier: AGPL-3.0-or-later

import { Injectable, NotFoundException } from "@nestjs/common";
import { DefaultExecutionEventBusManager, DefaultRequestHandler } from "@a2a-js/sdk/server";

import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { TtlCache } from "../../utils/ttl-cache.js";
import { findInstanceBySlug } from "../../instances/store.js";
import type { InstanceSlug } from "../../instances/identifiers.js";
import type { StreamMessageHandler } from "../../channels/types.js";
import { BoundedTaskStore } from "./bounded-task.store.js";
import { buildAgentCard } from "./agent-card.builder.js";
import { createPolyantExecutor } from "./polyant-agent.executor.js";

/**
 * Lazily builds and TTL-caches one DefaultRequestHandler per instance slug (the
 * Agent Card is per-instance). The 30s TTL matches config-resolver, so card
 * edits (name/description) propagate without a restart.
 *
 * One task store is shared across slugs, and it is a `BoundedTaskStore` (NOT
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
  private readonly taskStore = new BoundedTaskStore();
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

  async getHandler(slug: InstanceSlug): Promise<DefaultRequestHandler> {
    const cached = this.cache.get(slug);
    if (cached) return cached;
    if (!this.streamHandler) throw new Error("A2aHandlerRegistry: stream message handler not set");

    const instance = await findInstanceBySlug(slug);
    if (!instance) throw new NotFoundException(`Instance "${slug}" not found`);

    const { baseUrl } = await resolvePlatformSettings();
    const card = buildAgentCard(instance, baseUrl);
    const executor = createPolyantExecutor(slug, this.streamHandler, this.aborts);
    const handler = new DefaultRequestHandler(card, this.taskStore.viewFor(slug), executor, this.eventBuses);

    this.cache.set(slug, handler);
    return handler;
  }
}
