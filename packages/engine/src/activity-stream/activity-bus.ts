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
 *   - One process only. It is the default behind the `ActivityFeed` port
 *     (`activity-feed.ts`); a deployment running several engine processes
 *     sets a feed they share instead.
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
 *   - Every buffered event has a cursor: this bus's random epoch plus a
 *     sequence number. A subscriber that passes the cursor of the last event
 *     it saw gets only what came after it; a cursor this bus cannot place
 *     (older than the buffer, from before a restart, malformed) replays the
 *     whole buffer, as a new subscriber gets.
 *   - `setMaxListeners(0)` disables Node's "possible memory leak" warning,
 *     which fires above 10 listeners by default. The activity panel may
 *     legitimately have a handful of admins connected.
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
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

interface Buffered {
  evt: FeedEvent;
  seq: number;
}

/** What {@link ActivityBus.subscribeFrom} answers besides the events it delivers. */
export interface BusSubscription {
  unsubscribe: () => void;
  /** The cursor given could not be placed, so the whole buffer was replayed. */
  cursorTooOld: boolean;
}

class ActivityBus {
  private readonly emitter = new EventEmitter();
  private buffer: Buffered[] = [];
  /** Changes with each process, so a cursor from before a restart is not trusted. */
  private readonly epoch = randomUUID().slice(0, 8);
  private lastSeq = 0;

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  /**
   * Publish a single event. Always recorded into the ring buffer. If no
   * subscribers are attached the event is still buffered and will be
   * replayed when the next subscriber connects.
   */
  emitEvent(evt: FeedEvent): void {
    const seq = ++this.lastSeq;
    this.buffer.push({ evt, seq });
    if (this.buffer.length > BUFFER_SIZE) {
      this.buffer = this.buffer.slice(-BUFFER_SIZE);
    }
    this.emitter.emit(EVENT_NAME, evt, this.cursorOf(seq));
  }

  private cursorOf(seq: number): string {
    return `${this.epoch}.${seq}`;
  }

  /**
   * The sequence number after which `cursor` asks to resume, or null when this
   * bus cannot place it: malformed, from another epoch, ahead of the last event,
   * or older than the buffer so events after it are gone.
   */
  private resumeAfter(cursor: string): number | null {
    const dot = cursor.lastIndexOf(".");
    if (dot === -1 || cursor.slice(0, dot) !== this.epoch) return null;
    const tail = cursor.slice(dot + 1);
    if (!/^\d+$/.test(tail)) return null;
    const seq = Number(tail);
    const oldest = this.buffer[0]?.seq ?? this.lastSeq + 1;
    if (seq > this.lastSeq || seq < oldest - 1) return null;
    return seq;
  }

  /**
   * Register a listener. The buffered history (most recent
   * `BUFFER_SIZE` events) is replayed synchronously to the new listener
   * before live events start flowing. Returns an unsubscribe function —
   * callers MUST call it when they tear down (request close, component
   * unmount, …) to avoid leaking listeners across reconnects.
   */
  subscribe(handler: (evt: FeedEvent) => void): () => void {
    return this.subscribeFrom(undefined, (evt) => handler(evt)).unsubscribe;
  }

  /**
   * Like {@link subscribe}, resuming after `fromCursor` and handing each event
   * its cursor. Without a cursor, or with one this bus cannot place, the whole
   * buffer is replayed; `cursorTooOld` says which happened for a given cursor.
   */
  subscribeFrom(fromCursor: string | undefined, handler: (evt: FeedEvent, cursor: string) => void): BusSubscription {
    const after = fromCursor === undefined ? null : this.resumeAfter(fromCursor);
    // Replay buffered history first. Failures in the handler abort the
    // replay loop but don't propagate — we keep going with the live
    // subscription so a single bad event doesn't break the connection.
    for (const { evt, seq } of this.buffer) {
      if (after !== null && seq <= after) continue;
      try {
        handler(evt, this.cursorOf(seq));
      } catch {
        // listener mis-behaved; continue
      }
    }
    this.emitter.on(EVENT_NAME, handler);
    return {
      unsubscribe: () => {
        this.emitter.off(EVENT_NAME, handler);
      },
      cursorTooOld: fromCursor !== undefined && after === null,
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

  /** Test-only: drop the buffer. */
  __clearBuffer(): void {
    this.buffer = [];
  }
}

export const activityBus = new ActivityBus();
