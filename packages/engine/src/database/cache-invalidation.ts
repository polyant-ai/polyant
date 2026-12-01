// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger("cache-invalidation");

/** The Postgres notification channel every engine process listens on. */
export const CACHE_INVALIDATION_CHANNEL = "polyant_cache_invalidation";

/** Postgres refuses a NOTIFY payload of 8000 bytes or more; a longer key is sent as "drop everything". */
const MAX_PAYLOAD_BYTES = 7_000;

/** What the engine's Postgres client offers: `postgres.js` calls `onListen` on every (re)subscription. */
export interface InvalidationBus {
  listen(channel: string, onNotify: (payload: string) => void, onListen?: () => void): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): PromiseLike<unknown>;
}

/** How a process-local cache forgets: one entry, or all of them. */
export interface LocalCache {
  drop(key: string): void;
  dropAll(): void;
}

/** A cache whose invalidations reach every engine process. */
export interface SharedCache {
  /** Forget `key` here at once, and in the other processes when the signal arrives. */
  invalidate(key: string): void;
  /** Forget everything here at once, and in the other processes when the signal arrives. */
  invalidateAll(): void;
  /**
   * Forget `key` in this process only, for a caller whose other processes learn
   * of the change another way.
   */
  forget(key: string): void;
  /**
   * Reads `key` from its source and stores the result through `store`, unless
   * the key (or the whole cache) was dropped while the read was in flight. A
   * read that started before a write committed can return the old value after
   * the write's invalidation already arrived; storing it would serve that value
   * for a whole TTL. The caller gets the value either way.
   */
  load<V>(key: string, read: () => Promise<V>, store: (value: V) => void): Promise<V>;
}

/**
 * The drops each cache saw while one of its reads was in flight. A per-key
 * generation exists only while a read of that key is pending, so memory follows
 * the reads in flight rather than the keys ever cached; a drop of everything
 * moves one epoch.
 */
class Generations {
  private epoch = 0;
  private readonly inFlight = new Map<string, { generation: number; readers: number }>();

  dropped(key: string): void {
    const entry = this.inFlight.get(key);
    if (entry) entry.generation++;
  }

  droppedAll(): void {
    this.epoch++;
  }

  async load<V>(key: string, read: () => Promise<V>, store: (value: V) => void): Promise<V> {
    let entry = this.inFlight.get(key);
    if (!entry) {
      entry = { generation: 0, readers: 0 };
      this.inFlight.set(key, entry);
    }
    entry.readers++;
    const generation = entry.generation;
    const epoch = this.epoch;
    try {
      const value = await read();
      if (entry.generation === generation && this.epoch === epoch) store(value);
      return value;
    } finally {
      if (--entry.readers === 0) this.inFlight.delete(key);
    }
  }
}

interface Signal {
  origin: string;
  kind: string;
  /** Absent: every entry of the kind. */
  key?: string;
}

/** Tells this process's own signals apart from another process's. */
const origin = randomUUID();
const caches = new Map<string, LocalCache>();
let bus: InvalidationBus | null = null;
let subscription: { unlisten(): Promise<void> } | null = null;

/**
 * Registers a process-local cache under `kind`, so a write made in any engine
 * process drops the stale entry in every other one. Each process caches what it
 * read, and an invalidation used to reach only the process that made the write:
 * the others served the old value until their TTL. The TTL stays as the net
 * for a signal that never arrives.
 *
 * Call it once per cache, at module load: the kind names the cache across
 * processes, so two caches never share one. The cache fills itself through
 * `load`, so a read that an invalidation overtook is not stored.
 */
export function sharedCache(kind: string, cache: LocalCache): SharedCache {
  if (caches.has(kind)) throw new Error(`cache invalidation kind "${kind}" is registered twice`);
  const generations = new Generations();
  // Every drop, local or from another process, passes here, so a read in flight sees it.
  const guarded: LocalCache = {
    drop(key) {
      generations.dropped(key);
      cache.drop(key);
    },
    dropAll() {
      generations.droppedAll();
      cache.dropAll();
    },
  };
  caches.set(kind, guarded);
  return {
    invalidate(key) {
      guarded.drop(key);
      announce({ origin, kind, key });
    },
    invalidateAll() {
      guarded.dropAll();
      announce({ origin, kind });
    },
    forget(key) {
      guarded.drop(key);
    },
    load(key, read, store) {
      return generations.load(key, read, store);
    },
  };
}

/**
 * Starts following the other processes' invalidations. Call it at boot, before
 * the engine serves requests. A signal sent while the listening connection was
 * down is lost, so on every reconnection this process drops all its shared
 * caches: it cannot know what changed meanwhile.
 */
export async function startCacheInvalidation(target: InvalidationBus): Promise<void> {
  if (subscription) return;
  let subscribed = false;
  subscription = await target.listen(CACHE_INVALIDATION_CHANNEL, onSignal, () => {
    if (subscribed) {
      log.warn("bus", "listening again after a lost connection: dropping every shared cache");
      for (const cache of caches.values()) cache.dropAll();
    }
    subscribed = true;
  });
  bus = target;
}

/** Stops listening and sending. Shutdown and tests. */
export async function stopCacheInvalidation(): Promise<void> {
  const current = subscription;
  subscription = null;
  bus = null;
  await current?.unlisten();
}

function announce(signal: Signal): void {
  if (!bus) return;
  let payload = JSON.stringify(signal);
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) payload = JSON.stringify({ origin: signal.origin, kind: signal.kind });
  Promise.resolve(bus.notify(CACHE_INVALIDATION_CHANNEL, payload)).catch((err: unknown) =>
    log.error("bus", `could not announce a "${signal.kind}" invalidation`, err),
  );
}

function onSignal(payload: string): void {
  let signal: Partial<Signal>;
  try {
    signal = JSON.parse(payload) as Partial<Signal>;
  } catch {
    return;
  }
  if (signal.origin === origin || typeof signal.kind !== "string") return;
  const cache = caches.get(signal.kind);
  if (!cache) return;
  if (typeof signal.key === "string") cache.drop(signal.key);
  else cache.dropAll();
}
