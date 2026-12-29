// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { users } from "../auth/users.schema.js";
import {
  organizations,
  organizationMemberships,
  workspaces,
} from "./organization.schema.js";
import { roles } from "../authz/role.schema.js";
import { roleBindings } from "../authz/role-binding.schema.js";
import { invalidateBindingCacheFor } from "../authz/authz.caches.js";

/** The single default organization seeded by migration 0051, if present. */
export async function findDefaultOrganization(): Promise<OrganizationIdentity | null> {
  const [row] = await db
    .select({
      id: organizations.id,
      slug: organizations.slug,
      name: organizations.name,
    })
    .from(organizations)
    .where(eq(organizations.isDefault, true))
    .limit(1);
  return row ?? null;
}

/**
 * Complete the tenancy bootstrap for an ALREADY privileged identity: the account
 * `INITIAL_ADMIN_*` created, made Owner of the default organization so the
 * installation is administrable at all. The whole write path is transactional —
 * a caller never observes a platform admin without the membership and binding
 * that make the standing usable.
 *
 * It cannot elevate anyone: the transaction below acts only when the row is
 * already a platform admin. The variant that DID promote existed for
 * `PLATFORM_ADMIN_EMAIL`, a second configured identity that could appear after
 * boot through a federated sign-in; with no federated provider left there is
 * nothing for it to recognise, and a function that can promote an arbitrary
 * address by configuration is not worth keeping for a case that cannot arise.
 *
 * Email comparisons are normalized on both sides. Auth.js normally stores
 * normalized email already, but this also handles legacy rows created before
 * that invariant was enforced.
 */
export async function ensureExistingPlatformAdminOwner(
  email: string,
): Promise<string | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return null;

  const bootstrap = await db.transaction(async (tx) => {
    const [defaultOrg] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.isDefault, true))
      .limit(1);
    if (!defaultOrg) return null;

    const [ownerRole] = await tx
      .select({ id: roles.id })
      .from(roles)
      .where(and(eq(roles.key, "owner"), eq(roles.isSystem, true)))
      .limit(1);
    if (!ownerRole) return null;

    const [user] = await tx
      .select({ id: users.id, isPlatformAdmin: users.isPlatformAdmin })
      .from(users)
      .where(sql`lower(${users.email}) = ${normalizedEmail}`)
      .limit(1);
    if (!user || !user.isPlatformAdmin) return null;

    await tx
      .insert(organizationMemberships)
      .values({ organizationId: defaultOrg.id, userId: user.id })
      .onConflictDoNothing({
        target: [
          organizationMemberships.organizationId,
          organizationMemberships.userId,
        ],
      });

    // Owner is the canonical bootstrap role, not an additional org-level grant.
    // Removing all org-scope bindings first prevents a previously assigned
    // admin/member/custom role from surviving alongside it. Workspace-scoped
    // bindings remain untouched: this bootstrap establishes organization
    // ownership, it does not rewrite workspace policy.
    await tx
      .delete(roleBindings)
      .where(
        and(
          eq(roleBindings.userId, user.id),
          eq(roleBindings.organizationId, defaultOrg.id),
          eq(roleBindings.scopeType, "organization"),
        ),
      );

    await tx
      .insert(roleBindings)
      .values({
        userId: user.id,
        roleId: ownerRole.id,
        scopeType: "organization",
        scopeId: defaultOrg.id,
        organizationId: defaultOrg.id,
      })
      .onConflictDoNothing({
        target: [
          roleBindings.userId,
          roleBindings.roleId,
          roleBindings.scopeType,
          roleBindings.scopeId,
          roleBindings.organizationId,
        ],
      });

    return { userId: user.id, organizationId: defaultOrg.id };
  });

  if (!bootstrap) return null;

  // Only invalidate after the transaction commits; otherwise a concurrent read
  // can repopulate the cache from the old state. The platform-admin cache needs
  // no invalidation here: this path never changes that flag.
  invalidateBindingCacheFor(bootstrap.userId, bootstrap.organizationId);
  return bootstrap.organizationId;
}

/** An organization as the management plane and the frontend URLs address it. */
export interface OrganizationIdentity {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
}

/** A workspace as the frontend addresses it in a tenant-scoped URL. */
export interface WorkspaceIdentity {
  readonly slug: string;
  readonly name: string;
  readonly isDefault: boolean;
}

/** Resolve an organization by UUID — the `orgId` the JWT carries. */
export async function findOrganizationById(
  organizationId: string,
): Promise<OrganizationIdentity | null> {
  const [row] = await db
    .select({
      id: organizations.id,
      slug: organizations.slug,
      name: organizations.name,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return row ?? null;
}

/** Whether a user still belongs to an organization. */
export async function isOrganizationMember(
  organizationId: string,
  userId: string,
): Promise<boolean> {
  const [membership] = await db
    .select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.organizationId, organizationId),
        eq(organizationMemberships.userId, userId),
      ),
    )
    .limit(1);
  return Boolean(membership);
}

/** Every workspace in an organization, slug-ordered so the list is stable. */
export async function listWorkspacesByOrganization(
  organizationId: string,
): Promise<WorkspaceIdentity[]> {
  return db
    .select({
      slug: workspaces.slug,
      name: workspaces.name,
      isDefault: workspaces.isDefault,
    })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(workspaces.slug);
}
