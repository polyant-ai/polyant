// SPDX-License-Identifier: AGPL-3.0-or-later

import { contactConversationId } from "../channels/outbound-conversation.js";
import { TtlCache } from "../utils/ttl-cache.js";

/** How long a contact's reply keeps going to the conversation a trigger opened. */
export const TRIGGER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Where the routing of a contact's replies to a webhook trigger's conversation is
 * kept, by the contact's conversation key. The default keeps it in this process;
 * a deployment that runs several engine processes replaces it with a store they
 * share, so a reply reaches the trigger's conversation whichever process takes it.
 */
export interface ActiveTriggerStore {
  register(contactKey: string, conversationId: string, ttlMs: number): Promise<void>;
  get(contactKey: string): Promise<string | null>;
}

// A contact who never replies leaves an entry nobody reads again; the cache's
// own sweep and size bound are what remove it.
const triggers = new TtlCache<string, string>({ maxSize: 10_000, ttlMs: TRIGGER_TTL_MS });

export const localActiveTriggerStore: ActiveTriggerStore = {
  async register(contactKey, conversationId) {
    triggers.set(contactKey, conversationId);
  },
  async get(contactKey) {
    return triggers.get(contactKey) ?? null;
  },
};

let store: ActiveTriggerStore = localActiveTriggerStore;

export function setActiveTriggerStore(next: ActiveTriggerStore): void {
  store = next;
}

export function registerTrigger(
  instanceId: string,
  channelType: string,
  channelId: string,
  conversationId: string,
): Promise<void> {
  return store.register(contactConversationId(instanceId, channelType, channelId), conversationId, TRIGGER_TTL_MS);
}

export function getActiveTrigger(instanceId: string, channelType: string, channelId: string): Promise<string | null> {
  return store.get(contactConversationId(instanceId, channelType, channelId));
}
