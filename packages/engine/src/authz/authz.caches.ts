// SPDX-License-Identifier: AGPL-3.0-or-later

import { TtlCache } from "../utils/ttl-cache.js";
import type { EffectiveBinding } from "./authz.store.js";
import { sharedCache } from "../database/cache-invalidation.js";

/**
 * RBAC in-memory caches (design §6.2), one copy per engine process. Every known
 * mutation flushes eagerly through a choke-point — `invalidateBindingCacheFor()`
 * for bindings, `invalidateSuperadminCache()` for the platform-admin flag — and
 * both announce the flush to every other engine process (`sharedCache`). Never
 * delete from these caches directly: that skips the other processes. The TTL is
 * the safety net for a signal that never arrives, not the contract.
 */

/** Effective bindings live 60 s — short enough that revocation is near-instant. */
export const BINDING_CACHE_TTL_MS = 60_000;

/** Platform-admin status lives 5 min — read rarely, changes very rarely. */
export const SUPERADMIN_CACHE_TTL_MS = 5 * 60_000;

/**
 * Keyed by `${userId}:${organizationId}` → the user's effective bindings in
 * that org. Bounded so a burst of distinct users cannot grow it unbounded, and
 * sized like the engine's other per-process caches: the oldest entry goes
 * first, so a bound below the active user count would evict on every request.
 */
export const bindingCache = new TtlCache<string, EffectiveBinding[]>({
  maxSize: 10_000,
  ttlMs: BINDING_CACHE_TTL_MS,
});

/** Keyed by `userId` → whether the user is a platform admin. */
export const platformAdminCache = new TtlCache<string, boolean>({
  maxSize: 10_000,
  ttlMs: SUPERADMIN_CACHE_TTL_MS,
});

/**
 * Drop the cached platform-admin flag for one user, so a revocation is honoured
 * on the very next request instead of up to SUPERADMIN_CACHE_TTL_MS later — the
 * bypass in `permission.guard.ts` skips every permission check, so a stale
 * `true` is a 5-minute authorization hole.
 *
 * Exported as a plain function rather than only as an `AuthorizationService`
 * method because the write side lives in `users.store.ts`, and NestJS DI is
 * confined to `server/` in this codebase — a store must not inject a service.
 * This module is already a DI-free singleton, so it is the natural seam; the
 * service keeps a thin delegate for guard-side (DI) callers, mirroring
 * `invalidateBindingCache`.
 */
export function invalidateSuperadminCache(userId: string): void {
  sharedPlatformAdmin.invalidate(userId);
}

const sharedPlatformAdmin = sharedCache("authz-platform-admin", {
  drop: (userId) => platformAdminCache.delete(userId),
  dropAll: () => platformAdminCache.clear(),
});

const sharedBindings = sharedCache("authz-bindings", {
  drop: (key) => bindingCache.delete(key),
  dropAll: () => bindingCache.clear(),
});

/** A user's platform-admin flag: cached, else read and cached unless a drop overtook the read. */
export async function cachedPlatformAdmin(userId: string, read: () => Promise<boolean>): Promise<boolean> {
  const cached = platformAdminCache.get(userId);
  if (cached !== undefined) return cached;
  return sharedPlatformAdmin.load(userId, read, (isAdmin) => platformAdminCache.set(userId, isAdmin));
}

/** A user's bindings in one org: cached, else read and cached unless a drop overtook the read. */
export async function cachedBindings(
  userId: string,
  organizationId: string,
  read: () => Promise<EffectiveBinding[]>,
): Promise<EffectiveBinding[]> {
  const key = bindingCacheKey(userId, organizationId);
  const cached = bindingCache.get(key);
  if (cached !== undefined) return cached;
  return sharedBindings.load(key, read, (bindings) => bindingCache.set(key, bindings));
}

/** Drop the cached bindings for one user+org, in every engine process. */
export function invalidateBindingCacheFor(userId: string, organizationId: string): void {
  sharedBindings.invalidate(bindingCacheKey(userId, organizationId));
}

/** Compose the binding-cache key from its parts (single source of the format). */
export function bindingCacheKey(userId: string, organizationId: string): string {
  return `${userId}:${organizationId}`;
}
