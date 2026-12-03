// SPDX-License-Identifier: AGPL-3.0-or-later

import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Put } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { UsersService } from "./users.service.js";
import { CurrentUser } from "../auth/decorators/current-user.decorator.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import { TenantService } from "../organizations/tenant.service.js";
import { AuthenticatedOnly } from "../authz/index.js";
import { AllowsPendingPasswordChange } from "../auth/decorators/allows-pending-password-change.decorator.js";
import { sharedThrottleKey } from "../server/shared-throttle.js";

@Controller("api/me")
export class MeController {
  constructor(
    @Inject(UsersService) private readonly users: UsersService,
    @Inject(TenantService) private readonly tenant: TenantService,
  ) {}

  /**
   * The caller's own tenancy, used by the admin panel to build and validate
   * tenant-scoped URLs.
   *
   * `@AuthenticatedOnly()`, not a permission: reading YOUR OWN tenancy authorizes
   * on identity, and `ORG_READ` — which this declared — resolves against an
   * organization binding, so the one caller who most needs this route (a user
   * holding no binding yet) got a 403 instead of the empty tenancy that tells the
   * panel to show them nothing. A declaration is still REQUIRED, not optional:
   * PermissionGuard denies any route that declares no permission.
   *
   * `@AuthenticatedOnly()` short-circuits BEFORE scope resolution, so unlike a
   * `@RequirePermission` route this one is reachable by a principal carrying no
   * `orgId`. That is the point — but it also means `TenantService` must decide
   * what such a caller sees, and it answers `organization: null` rather than
   * falling back to the default org.
   */
  @AuthenticatedOnly()
  @AllowsPendingPasswordChange()
  @Get()
  async context(@CurrentUser() actor: AuthenticatedUser) {
    const [tenancy, onboarding] = await Promise.all([
      this.tenant.getContextFor(actor),
      this.users.getOwnOnboarding(actor),
    ]);
    return { ...tenancy, onboarding };
  }

  /**
   * Record the caller's own first-access guidance state (wizard, interface tour,
   * agent tour, wizard steps). Identity is the whole check, like the password
   * route: the row written is the authenticated user's, and only the four known
   * keys with their listed values are accepted.
   */
  @AuthenticatedOnly()
  @Patch("onboarding")
  async updateOnboarding(@CurrentUser() actor: AuthenticatedUser, @Body() body: unknown) {
    return { onboarding: await this.users.updateOwnOnboarding(actor, body) };
  }

  /**
   * The agents the caller starred. Identity is the whole check, like onboarding:
   * every row read or written is the authenticated user's, and the agent id in
   * the path is the only input. A star grants nothing — the panel shows it only
   * for an agent the caller may already list.
   */
  @AuthenticatedOnly()
  @Get("favorite-agents")
  async favoriteAgents(@CurrentUser() actor: AuthenticatedUser) {
    return { agentIds: await this.users.listOwnFavoriteAgents(actor) };
  }

  @AuthenticatedOnly()
  @Put("favorite-agents/:agentId")
  async addFavoriteAgent(@CurrentUser() actor: AuthenticatedUser, @Param("agentId") agentId: string) {
    return { agentIds: await this.users.addOwnFavoriteAgent(actor, agentId) };
  }

  @AuthenticatedOnly()
  @Delete("favorite-agents/:agentId")
  async removeFavoriteAgent(@CurrentUser() actor: AuthenticatedUser, @Param("agentId") agentId: string) {
    return { agentIds: await this.users.removeOwnFavoriteAgent(actor, agentId) };
  }

  /**
   * Rotating your own password authorizes on identity alone, so it declares
   * `@AuthenticatedOnly()` instead of a permission: no RBAC permission fits
   * "change my own password", but the route still needs a HUMAN principal — an
   * API key must not rotate a user's credentials. Without a declaration this
   * route would be denied as undeclared, which would brick the
   * forced-password-change flow the initial admin lands in on first boot.
   * For the same reason it is the one write a user who still has to change
   * their password may make (`@AllowsPendingPasswordChange()`).
   */
  @AuthenticatedOnly()
  @AllowsPendingPasswordChange()
  // It checks the current password: its limit (the platform's default) is counted
  // across every engine process.
  @Throttle({ default: { generateKey: sharedThrottleKey } })
  @Post("password")
  async changePassword(
    @CurrentUser() actor: AuthenticatedUser,
    @Body() body: { currentPassword?: string; newPassword?: string },
  ) {
    await this.users.changeOwnPassword(actor, body);
    return { ok: true };
  }
}
