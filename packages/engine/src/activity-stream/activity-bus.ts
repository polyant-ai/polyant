// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-process pub/sub bus for live activity events.
 *
 * Producers (the AI-gateway tap, the non-streaming batch emitter, the
 * per-category emitters under `emitters/`) call `emitEvent()`. Consumers
 * (the SSE controller and, if we ever want them, other in-process
 * listeners like analytics aggregators) call `subscribe()` and receive
 * every event from then on.
 *
 * Design choices:
 *   - One optional relay (`setRelay`) receives every event emitted here, and
 *     `receive()` takes an event the relay brought in: it is buffered and
 *     delivered to the subscribers, never handed back to the relay. With no
 *     relay installed the bus is purely in-memory.
 *   - Bounded ring buffer (last `BUFFER_SIZE` events). When a new
 *     subscriber connects, the buffered events are replayed synchronously
 *     before any future emit reaches them — so the activity panel always
 *     has something to show on first paint, even when traffic is quiet.
 *     Buffer size is tuned for ~6–8 minutes of typical agent activity at
 *     a few events per turn (well under the SSE controller's 200-event
 *     per-client backpressure cap).
 *   - Synchronous emit. Listeners run inline on the producer's microtask;
 *     producers MUST treat emission as fire-and-forget (any thrown error
 *     in a listener bubbles back to the producer otherwise). The SSE
 *     controller wraps writes in try/catch + drops on backpressure.
 *   - `setMaxListeners(0)` disables Node's "possible memory leak" warning,
 *     which fires above 10 listeners by default. The activity panel may
 *     legitimately have a handful of admins connected.
 */

import { EventEmitter } from "node:events";
import { sharedCache } from "../database/cache-invalidation.js";
import type { FeedEvent } from "./activity-stream.types.js";

const EVENT_NAME = "event";

/**
 * How many recent events to keep in memory for replay on new subscribers.
 * 100 covers ~6–8 minutes of activity at the typical 5–15 events per
 * agent turn, fits in a few hundred KB of RAM and replays in a few ms
 * even on the slowest client. Bumping it higher only makes the panel
 * boot up with more legacy noise — keep it tight.
 */
const BUFFER_SIZE = 100;

/** Receives every event emitted on the bus. It must not throw and must not block. */
export type ActivityRelay = (evt: FeedEvent) => void;

class ActivityBus {
  private readonly emitter = new EventEmitter();
  private buffer: FeedEvent[] = [];
  private relay: ActivityRelay | null = null;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  /**
   * Publish a single event. Always recorded into the ring buffer. If no
   * subscribers are attached the event is still buffered and will be
   * replayed when the next subscriber connects.
   */
  emitEvent(evt: FeedEvent): void {
    if (this.relay) {
      try {
        this.relay(evt);
      } catch {
        // The relay is best-effort; the subscribers here still get the event.
      }
    }
    this.deliver(evt);
  }

  /**
   * Take an event a relay brought in: buffered and delivered like an emitted
   * one, but never handed to the relay again.
   */
  receive(evt: FeedEvent): void {
    this.deliver(evt);
  }

  /** Install the relay that receives every emitted event, or remove it with `null`. */
  setRelay(relay: ActivityRelay | null): void {
    this.relay = relay;
  }

  private deliver(evt: FeedEvent): void {
    this.buffer.push(evt);
    if (this.buffer.length > BUFFER_SIZE) {
      this.buffer = this.buffer.slice(-BUFFER_SIZE);
    }
    this.emitter.emit(EVENT_NAME, evt);
  }

  /** Drop the replayed history of one agent: its slug can be taken by another. */
  forgetAgent(slug: string): void {
    this.buffer = this.buffer.filter((evt) =>
      ![evt.instance, evt.handoff?.fromInstance, evt.handoff?.toInstance].some((agent) => agent?.slug === slug));
  }

  /**
   * Register a listener. The buffered history (most recent
   * `BUFFER_SIZE` events) is replayed synchronously to the new listener
   * before live events start flowing. Returns an unsubscribe function —
   * callers MUST call it when they tear down (request close, component
   * unmount, …) to avoid leaking listeners across reconnects.
   */
  subscribe(handler: (evt: FeedEvent) => void): () => void {
    // Replay buffered history first. Failures in the handler abort the
    // replay loop but don't propagate — we keep going with the live
    // subscription so a single bad event doesn't break the connection.
    for (const evt of this.buffer) {
      try {
        handler(evt);
      } catch {
        // listener mis-behaved; continue
      }
    }
    this.emitter.on(EVENT_NAME, handler);
    return () => {
      this.emitter.off(EVENT_NAME, handler);
    };
  }

  /** Test/diagnostic helper. */
  listenerCount(): number {
    return this.emitter.listenerCount(EVENT_NAME);
  }

  /** Test/diagnostic helper. */
  bufferSize(): number {
    return this.buffer.length;
  }

  /** Drop the whole buffer. */
  __clearBuffer(): void {
    this.buffer = [];
  }
}

export const activityBus = new ActivityBus();

// The buffer is per process: a deletion is announced to every one of them.
const replay = sharedCache("activity-replay", {
  drop: (slug) => activityBus.forgetAgent(slug),
  dropAll: () => activityBus.__clearBuffer(),
});

export function forgetAgentActivity(slug: string): void {
  replay.invalidate(slug);
}
