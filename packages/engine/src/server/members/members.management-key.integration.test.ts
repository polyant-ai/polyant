// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a management API key may do to the members of its organization, over
 * real HTTP on a real Postgres: the real guards, key row, members service and
 * role rules. Only the session decoding is replaced (a bearer token names a
 * user). A key manages Members and Viewers; a role that can manage membership
 * takes a signed-in person. Self-skips without a database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../auth/auth-user.service.js", () => ({
  validateSessionToken: async (userId: string) => ({ userId, email: `${userId}@itest.local`, principalType: "user", orgId: sessionOrg }),
}));
vi.mock("../../auth/password-change-gate.js", () => ({ passwordChangePending: async () => false }));

import "reflect-metadata";
import { Module, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory, Reflector } from "@nestjs/core";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { queryClient } from "../../database/client.js";
import { AuthGuard } from "../../auth/auth.guard.js";
import { PermissionGuard } from "../../authz/permission.guard.js";
import { AuthorizationService } from "../../authz/authorization.service.js";
import { ENTITLEMENT_SERVICE } from "../../authz/entitlement.service.js";
import { bindingCache, platformAdminCache } from "../../authz/authz.caches.js";
import { RoleBindingService } from "../../authz/role-binding.service.js";
import { SYSTEM_ROLE_PERMISSIONS, type SystemRoleKey } from "../../authz/permissions.js";
import { createManagementApiKey } from "../../auth/management-api-keys.store.js";
import { getOrgScopeRoleKey, upsertOrganizationMemberRole } from "../../organizations/members.store.js";
import { db } from "../../database/client.js";
import { MembersController } from "./members.controller.js";
import { MembersService } from "./members.service.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();

let sessionOrg = "";

@Module({
  controllers: [MembersController],
  providers: [
    Reflector,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    AuthorizationService,
    { provide: ENTITLEMENT_SERVICE, useValue: { isAvailable: () => false } },
    RoleBindingService,
    MembersService,
  ],
})
class MembersTestModule {}

describe.skipIf(!DB_AVAILABLE)("members API with a management key", () => {
  const slug = `itest-mkey-${Date.now()}`;
  const otherSlug = `${slug}-other`;
  let app: INestApplication;
  let baseUrl: string;
  let token: string;
  let userSeq = 0;

  async function createOrg(orgSlug: string): Promise<string> {
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${orgSlug}, ${orgSlug}, false) RETURNING id`;
    return id;
  }

  async function createUser(role?: SystemRoleKey): Promise<string> {
    const email = `${slug}-${++userSeq}@itest.local`;
    const [{ id }] = await queryClient<{ id: string }[]>`INSERT INTO users (email) VALUES (${email}) RETURNING id`;
    if (role) {
      const [{ id: roleId }] = await queryClient<{ id: string }[]>`SELECT id FROM roles WHERE key = ${role} AND is_system`;
      await upsertOrganizationMemberRole({ organizationId: sessionOrg, userId: id, roleId });
    }
    return id;
  }

  const roleOf = (userId: string) => getOrgScopeRoleKey(sessionOrg, userId, db);

  async function call(method: string, userId: string, opts: { role?: string; as?: string; org?: string } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.as) headers.authorization = `Bearer ${opts.as}`;
    else headers["x-polyant-key"] = token;
    const res = await fetch(`${baseUrl}/api/organizations/${opts.org ?? slug}/members/${userId}`, {
      method,
      headers,
      body: opts.role ? JSON.stringify({ roleKey: opts.role }) : undefined,
    });
    return res.status;
  }

  let owner: string;
  let secondOwner: string;

  beforeAll(async () => {
    sessionOrg = await createOrg(slug);
    await createOrg(otherSlug);
    owner = await createUser("owner");
    secondOwner = await createUser("owner");
    ({ token } = await createManagementApiKey({
      organizationId: sessionOrg,
      name: "itest",
      permissions: SYSTEM_ROLE_PERMISSIONS.owner,
      expiresAt: null,
    }));
    app = await NestFactory.create(MembersTestModule, { logger: false });
    await app.listen(0);
    baseUrl = (await app.getUrl()).replace("[::1]", "127.0.0.1");
  });

  beforeEach(() => {
    bindingCache.clear();
    platformAdminCache.clear();
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each(["owner", "admin"])("refuses to make anyone %s", async (role) => {
    const viewer = await createUser("viewer");
    const outsider = await createUser();

    expect(await call("PUT", viewer, { role })).toBe(403);
    expect(await call("PUT", outsider, { role })).toBe(403);
    expect(await roleOf(viewer)).toBe("viewer");
    expect(await roleOf(outsider)).toBeNull();
  });

  it.each(["owner", "admin"] as const)("refuses to change or remove an existing %s", async (role) => {
    const target = await createUser(role);

    expect(await call("PUT", target, { role: "viewer" })).toBe(403);
    expect(await call("DELETE", target)).toBe(403);
    expect(await roleOf(target)).toBe(role);
  });

  it("adds, changes and removes Members and Viewers", async () => {
    const user = await createUser();

    expect(await call("PUT", user, { role: "viewer" })).toBe(200);
    expect(await call("PUT", user, { role: "member" })).toBe(200);
    expect(await roleOf(user)).toBe("member");
    expect(await call("DELETE", user)).toBe(200);
    expect(await roleOf(user)).toBeNull();
  });

  it("is refused on another organization", async () => {
    const user = await createUser();

    expect(await call("PUT", user, { role: "viewer", org: otherSlug })).toBe(403);
  });

  it("leaves a signed-in Owner able to grant and take away Owner", async () => {
    const user = await createUser("viewer");

    expect(await call("PUT", user, { role: "owner", as: owner })).toBe(200);
    expect(await call("PUT", secondOwner, { role: "admin", as: owner })).toBe(200);
    expect(await roleOf(user)).toBe("owner");
    expect(await roleOf(secondOwner)).toBe("admin");
  });
});
