// SPDX-License-Identifier: AGPL-3.0-or-later

import { activityBus } from "./activity-bus.js";
import type { FeedEvent } from "./activity-stream.types.js";

/** What {@link ActivityFeed.subscribe} answers once the subscription is live. */
export interface ActivityFeedSubscription {
  /** Stop delivering. Safe to call more than once. */
  unsubscribe: () => void;
  /**
   * The cursor given could not be resumed from (older than what the feed keeps,
   * or one it does not recognise), so the feed replayed everything it still
   * keeps, as it does for a subscriber with no cursor.
   */
  cursorTooOld: boolean;
}

/**
 * Where live activity events are published and read from. Producers publish
 * every event; the activity stream subscribes and filters per caller.
 *
 * The default keeps the events in this process (the activity bus). A deployment
 * running several engine processes sets a feed they share, so a caller connected
 * to one process sees the activity of all of them.
 *
 * Contract for an implementation:
 *   - `publish` is fire-and-forget: it must not throw back into the producer nor
 *     make it wait.
 *   - Each event is delivered with a cursor, sent to the client as the SSE
 *     event id and handed back as `fromCursor` when the client reconnects. A
 *     cursor matches {@link CURSOR_PATTERN} (the stream drops the id of one that
 *     does not, and ignores such a `Last-Event-ID`), and it must not reveal the
 *     event's position in the feed: a client sees only the events it may see,
 *     and counting the gap between two cursors would tell it how many it did
 *     not.
 *   - `subscribe` replays the events after `fromCursor` (all the events it keeps
 *     when there is none, or when it cannot resume from it), then delivers live
 *     ones, in order and without a gap between the two.
 *   - Events can be large and no size limit is assumed; an implementation may
 *     store a large payload by reference, as long as `onEvent` receives the
 *     whole event.
 *   - Events reach every subscriber unfiltered: who may see what is decided by
 *     the subscriber, for replayed and live events alike.
 *   - `signal` aborts when the subscriber leaves while `subscribe` is still
 *     pending: the implementation stops setting up and releases what it holds,
 *     and may reject. A subscription that resolves anyway is unsubscribed by
 *     the caller.
 *   - `onReset` is called when the feed can no longer deliver every event in
 *     order to this subscriber (it lost or skipped one), during the replay or
 *     after it. The subscriber stops trusting its continuity: the activity
 *     stream ends, and the client reconnects from the last cursor it received.
 *     A feed that never loses an event never calls it.
 */
export interface ActivityFeed {
  publish(event: FeedEvent): void;
  subscribe(
    fromCursor: string | undefined,
    onEvent: (event: FeedEvent, cursor: string) => void,
    signal?: AbortSignal,
    onReset?: () => void,
  ): Promise<ActivityFeedSubscription>;
}

/** What a cursor may look like: a short URL-safe ASCII token, never empty. */
export const CURSOR_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;

export const localActivityFeed: ActivityFeed = {
  publish(event) {
    activityBus.emitEvent(event);
  },
  async subscribe(fromCursor, onEvent) {
    return activityBus.subscribeFrom(fromCursor, onEvent);
  },
};

let feed: ActivityFeed = localActivityFeed;

export function setActivityFeed(next: ActivityFeed): void {
  feed = next;
}

export function activityFeed(): ActivityFeed {
  return feed;
}
