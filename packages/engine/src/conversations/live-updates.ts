// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-process signal that a conversation's stored transcript changed.
 *
 * Raised after a message or hook-execution write commits, so a subscriber that
 * re-reads the conversation on this signal sees the new rows. It carries only
 * the conversation id: readers fetch through the normal, tenant-checked read
 * paths instead of trusting a payload.
 *
 * Like the activity bus, it takes one optional relay: it receives every signal
 * raised here, and `receiveConversationChanged` delivers a signal the relay
 * brought in without handing it back.
 */

import { EventEmitter } from "node:events";

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

/** Receives every signal raised here. It must not throw and must not block. */
export type ConversationChangeRelay = (conversationId: string) => void;

let relay: ConversationChangeRelay | null = null;

/** Install the relay that receives every raised signal, or remove it with `null`. */
export function setConversationChangeRelay(next: ConversationChangeRelay | null): void {
  relay = next;
}

/** Announce a committed write. Never throws back into the writer. */
export function notifyConversationChanged(conversationId: string): void {
  if (relay) {
    try {
      relay(conversationId);
    } catch {
      // The relay is best-effort; the listeners here still hear the write.
    }
  }
  receiveConversationChanged(conversationId);
}

/** Deliver a signal a relay brought in to the listeners here, without relaying it again. */
export function receiveConversationChanged(conversationId: string): void {
  try {
    emitter.emit(conversationId);
  } catch {
    // A misbehaving listener must not fail the write that already committed.
  }
}

/** Listen for committed writes to one conversation. Returns the unsubscribe. */
export function subscribeConversationChanges(conversationId: string, listener: () => void): () => void {
  emitter.on(conversationId, listener);
  return () => {
    emitter.off(conversationId, listener);
  };
}
