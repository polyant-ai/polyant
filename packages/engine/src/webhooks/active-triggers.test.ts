// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { registerTrigger, getActiveTrigger, setActiveTriggerStore, localActiveTriggerStore, type ActiveTriggerStore } from './active-triggers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('active-triggers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should return conversationId after registering a trigger', async () => {
    await registerTrigger('inst-1', 'telegram', 'chat-42', 'conv-abc');

    const result = await getActiveTrigger('inst-1', 'telegram', 'chat-42');
    expect(result).toBe('conv-abc');
  });

  it('should return null for an unknown key', async () => {
    const result = await getActiveTrigger('inst-unknown', 'slack', 'chan-99');
    expect(result).toBeNull();
  });

  it('should return null when trigger has expired', async () => {
    await registerTrigger('inst-1', 'telegram', 'chat-expiring', 'conv-abc');

    // Still valid just before expiry
    vi.advanceTimersByTime(DAY_MS - 1);
    expect(await getActiveTrigger('inst-1', 'telegram', 'chat-expiring')).toBe('conv-abc');

    // Expired at exactly the TTL
    vi.advanceTimersByTime(1);
    expect(await getActiveTrigger('inst-1', 'telegram', 'chat-expiring')).toBeNull();
  });

  it('should overwrite an existing trigger for the same key', async () => {
    await registerTrigger('inst-1', 'telegram', 'chat-42', 'conv-first');
    await registerTrigger('inst-1', 'telegram', 'chat-42', 'conv-second');

    const result = await getActiveTrigger('inst-1', 'telegram', 'chat-42');
    expect(result).toBe('conv-second');
  });

  it('should store multiple independent triggers', async () => {
    await registerTrigger('inst-1', 'telegram', 'chat-1', 'conv-a');
    await registerTrigger('inst-1', 'slack', 'chan-2', 'conv-b');
    await registerTrigger('inst-2', 'telegram', 'chat-1', 'conv-c');

    expect(await getActiveTrigger('inst-1', 'telegram', 'chat-1')).toBe('conv-a');
    expect(await getActiveTrigger('inst-1', 'slack', 'chan-2')).toBe('conv-b');
    expect(await getActiveTrigger('inst-2', 'telegram', 'chat-1')).toBe('conv-c');
  });

  it('keeps the routing in the store a deployment sets, keyed by the contact\'s conversation', async () => {
    const kept = new Map<string, string>();
    const shared: ActiveTriggerStore = {
      register: async (key, conversationId) => void kept.set(key, conversationId),
      get: async (key) => kept.get(key) ?? null,
    };
    setActiveTriggerStore(shared);
    try {
      await registerTrigger('inst-1', 'whatsapp', '+39123', 'conv-trigger');
      expect(kept.get('inst-1:whatsapp:+39123')).toBe('conv-trigger');
      expect(await getActiveTrigger('inst-1', 'whatsapp', '+39123')).toBe('conv-trigger');
    } finally {
      setActiveTriggerStore(localActiveTriggerStore);
    }
  });
});
