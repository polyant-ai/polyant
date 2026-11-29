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
 * processes, so two caches never share one.
 */
export function sharedCache(kind: string, cache: LocalCache): SharedCache {
  if (caches.has(kind)) throw new Error(`cache invalidation kind "${kind}" is registered twice`);
  caches.set(kind, cache);
  return {
    invalidate(key) {
      cache.drop(key);
      announce({ origin, kind, key });
    },
    invalidateAll() {
      cache.dropAll();
      announce({ origin, kind });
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
