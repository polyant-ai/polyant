// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Signal that a conversation's stored transcript changed.
 *
 * Raised after a message or hook-execution write commits, so a subscriber that
 * re-reads the conversation on this signal sees the new rows. It carries only
 * the conversation id: readers fetch through the normal, tenant-checked read
 * paths instead of trusting a payload.
 */

import { EventEmitter } from "node:events";

/**
 * Where the signal travels. The default keeps it in this process; a deployment
 * running several engine processes sets a feed they share, so a write handled
 * by one process reaches subscribers connected to another.
 *
 * `publish` must not throw back into the writer. `subscribe` returns the
 * unsubscribe, which is safe to call more than once.
 */
export interface ConversationChangeFeed {
  publish(conversationId: string): void;
  subscribe(conversationId: string, onChange: () => void): () => void;
}

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export const localConversationChangeFeed: ConversationChangeFeed = {
  publish(conversationId) {
    emitter.emit(conversationId);
  },
  subscribe(conversationId, onChange) {
    emitter.on(conversationId, onChange);
    return () => {
      emitter.off(conversationId, onChange);
    };
  },
};

let feed: ConversationChangeFeed = localConversationChangeFeed;

export function setConversationChangeFeed(next: ConversationChangeFeed): void {
  feed = next;
}

/** Announce a committed write. Never throws back into the writer. */
export function notifyConversationChanged(conversationId: string): void {
  try {
    feed.publish(conversationId);
  } catch {
    // A misbehaving listener must not fail the write that already committed.
  }
}

/** Listen for committed writes to one conversation. Returns the unsubscribe. */
export function subscribeConversationChanges(conversationId: string, listener: () => void): () => void {
  return feed.subscribe(conversationId, listener);
}
