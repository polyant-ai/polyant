// SPDX-License-Identifier: AGPL-3.0-or-later

/** How a cache forgets: one entry, or all of them. */
export interface LocalCache {
  drop(key: string): void;
  dropAll(): void;
}

/** A cache whose invalidations also go through the registered transport, when there is one. */
export interface SharedCache {
  /** Forget `key` here at once, and announce it through the transport. */
  invalidate(key: string): void;
  /** Forget everything here at once, and announce it through the transport. */
  invalidateAll(): void;
}

/**
 * Where an invalidation is announced after the local drop. None by default: a
 * write drops the entry of the cache that made it, and the TTL of each cache
 * is the net for anything else. A deployment that keeps copies of these caches
 * elsewhere registers one at boot, and hands what it receives to
 * {@link receiveInvalidation}.
 */
export interface InvalidationTransport {
  /** `key` absent: every entry of the kind. */
  announce(kind: string, key?: string): void;
}

const caches = new Map<string, LocalCache>();
let transport: InvalidationTransport | null = null;

/**
 * Registers a cache under `kind`, so its invalidations are announced through
 * the transport, and an invalidation received for the kind drops the entry
 * here. Call it once per cache, at module load: the kind names the cache, so
 * two caches never share one.
 */
export function sharedCache(kind: string, cache: LocalCache): SharedCache {
  if (caches.has(kind)) throw new Error(`cache invalidation kind "${kind}" is registered twice`);
  caches.set(kind, cache);
  return {
    invalidate(key) {
      cache.drop(key);
      transport?.announce(kind, key);
    },
    invalidateAll() {
      cache.dropAll();
      transport?.announce(kind);
    },
  };
}

/** Sets (or, with null, removes) the transport the invalidations are announced through. */
export function setInvalidationTransport(next: InvalidationTransport | null): void {
  transport = next;
}

/** Drops what an invalidation received through the transport names; an unknown kind is ignored. */
export function receiveInvalidation(kind: string, key?: string): void {
  const cache = caches.get(kind);
  if (!cache) return;
  if (key === undefined) cache.dropAll();
  else cache.drop(key);
}

/** Drops every entry of every registered cache: for a transport that may have missed invalidations. */
export function dropEverySharedCache(): void {
  for (const cache of caches.values()) cache.dropAll();
}
