// SPDX-License-Identifier: AGPL-3.0-or-later

import { Injectable } from "@nestjs/common";
import {
  bindingCache,
  bindingCacheKey,
  invalidateBindingCacheFor,
  platformAdminCache,
} from "./authz.caches.js";
import {
  readAgentScope,
  readPlatformAdminFlag,
  readWorkspaceId,
  readUserBindings,
  type AgentScope,
  type EffectiveBinding,
} from "./authz.store.js";
import { effectivePermissions, resolvePermission } from "./authorization-strategy.js";
import type { PermissionKey } from "./permissions.js";

/**
 * Central authorization façade (design §6.1). Wraps `resolvePermission` with
 * the two RBAC caches and the DB store, exposing the four operations the guard
 * and the management plane need:
 *
 *   - `can()`              — most-specific-wins permission check for a scope.
 *   - `isPlatformAdmin()`  — DB-backed, cached platform-admin bypass check.
 *   - `resolveAgentScope()`— the single agent-slug → tenancy choke-point.
 *   - `invalidateBindingCache()` — eager flush after a binding mutation.
 *
 * It never reads the DB when a fresh cache entry exists, so the guard stays off
 * the hot path for repeated checks within a TTL window.
 */
@Injectable()
export class AuthorizationService {
  /** Whether `userId` may perform `permission` against the given agent scope. */
  async can(
    userId: string,
    scope: AgentScope,
    permission: PermissionKey,
  ): Promise<boolean> {
    const bindings = await this.loadBindings(userId, scope.organizationId);
    return resolvePermission(bindings, scope, permission);
  }

  /** Every permission `userId` holds against the given scope, from the cached bindings. */
  async permissionsIn(userId: string, scope: AgentScope): Promise<ReadonlySet<PermissionKey>> {
    return effectivePermissions(await this.loadBindings(userId, scope.organizationId), scope);
  }

  /** DB-backed, 5-minute-cached platform-admin check. */
  async isPlatformAdmin(userId: string): Promise<boolean> {
    const cached = platformAdminCache.get(userId);
    if (cached !== undefined) return cached;

    const isAdmin = await readPlatformAdminFlag(userId);
    platformAdminCache.set(userId, isAdmin);
    return isAdmin;
  }

  /** The single sanctioned agent-slug → tenancy scope translation. */
  async resolveAgentScope(agentSlug: string): Promise<AgentScope | null> {
    return readAgentScope(agentSlug);
  }

  /** Resolve an addressed workspace slug within one organization only. */
  async resolveWorkspaceId(
    organizationId: string,
    workspaceSlug: string,
  ): Promise<string | null> {
    return readWorkspaceId(organizationId, workspaceSlug);
  }

  /** Drop the cached bindings for a user+org (call after a binding mutation). */
  invalidateBindingCache(userId: string, organizationId: string): void {
    invalidateBindingCacheFor(userId, organizationId);
  }

  // -- internal ---------------------------------------------------------------

  private async loadBindings(
    userId: string,
    organizationId: string,
  ): Promise<EffectiveBinding[]> {
    const key = bindingCacheKey(userId, organizationId);
    const cached = bindingCache.get(key);
    if (cached !== undefined) return cached;

    const bindings = await readUserBindings(userId, organizationId);
    bindingCache.set(key, bindings);
    return bindings;
  }
}
