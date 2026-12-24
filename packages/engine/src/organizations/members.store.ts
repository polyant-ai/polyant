// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { users } from "../auth/users.schema.js";
import { organizations, organizationMemberships } from "./organization.schema.js";
import { roles } from "../authz/role.schema.js";
import { newestBindingFirst, roleBindings, type ScopeType } from "../authz/role-binding.schema.js";
import type { SystemRoleKey } from "../authz/permissions.js";

/** The system Owner role is the one whose loss must be guarded against. */
const OWNER_ROLE_KEY: SystemRoleKey = "owner";

/** Membership management operates only on org-level bindings. */
const ORG_SCOPE: ScopeType = "organization";

/**
 * The organization role in force of each member of the organizations `where`
 * selects: one row per (user, organization), the newest binding.
 */
export function orgRolesInForce(where: SQL, executor: DbExecutor = db) {
  return executor
    .selectDistinctOn([roleBindings.userId, roleBindings.organizationId], {
      userId: roleBindings.userId,
      organizationId: roleBindings.organizationId,
      roleId: roleBindings.roleId,
    })
    .from(roleBindings)
    .where(and(eq(roleBindings.scopeType, ORG_SCOPE), where))
    .orderBy(roleBindings.userId, roleBindings.organizationId, ...newestBindingFirst)
    .as("org_roles_in_force");
}

/** A member of an organization with the key of their org-scope system role. */
export interface OrganizationMember {
  readonly userId: string;
  readonly email: string;
  readonly name: string | null;
  /** Org-scope system role key (owner/admin/member/viewer), or null if unbound. */
  readonly roleKey: string | null;
}

/** Resolve the UUID of an organization by its slug, or null when unknown. */
export async function resolveOrgIdBySlug(slug: string): Promise<string | null> {
  const [row] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.slug, slug))
    .limit(1);
  return row?.id ?? null;
}

/** A seeded system role by key (e.g. "owner"), or null when the catalog lacks it. */
export async function getSystemRoleByKey(
  roleKey: string,
  executor: DbExecutor,
): Promise<{ id: string } | null> {
  const [row] = await executor
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.key, roleKey), eq(roles.isSystem, true)))
    .limit(1);
  return row ?? null;
}

/**
 * The org-scope system role key a user currently holds in an organization, or
 * null when they have no organization-scope binding there. Used to decide
 * whether a mutation would touch the last remaining Owner.
 */
export async function getOrgScopeRoleKey(
  organizationId: string,
  userId: string,
  executor: DbExecutor,
): Promise<string | null> {
  const [row] = await executor
    .select({ roleKey: roles.key })
    .from(roleBindings)
    .innerJoin(roles, eq(roleBindings.roleId, roles.id))
    .where(
      and(
        eq(roleBindings.userId, userId),
        eq(roleBindings.organizationId, organizationId),
        eq(roleBindings.scopeType, ORG_SCOPE),
      ),
    )
    .orderBy(...newestBindingFirst)
    .limit(1);
  return row?.roleKey ?? null;
}

/** Count the users whose organization role is Owner. */
export async function countOwnerBindings(
  organizationId: string,
  executor: DbExecutor,
): Promise<number> {
  const held = orgRolesInForce(eq(roleBindings.organizationId, organizationId), executor);
  const [row] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(held)
    .innerJoin(roles, eq(held.roleId, roles.id))
    .where(and(eq(roles.key, OWNER_ROLE_KEY), eq(roles.isSystem, true)));
  return row?.count ?? 0;
}

/**
 * Serialize every membership mutation for one organization until its checks and
 * writes commit. The 64-bit hash is deterministic; a collision only serializes
 * unrelated organizations and cannot weaken the owner-last invariant.
 */
export async function withOrganizationMemberLock<T>(
  organizationId: string,
  mutation: (transaction: DbTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (transaction) => {
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 0::bigint))`,
    );
    return mutation(transaction);
  });
}

/**
 * Persist a usable organization member: create its membership and set exactly
 * one org-scope role in the same transaction.
 */
export async function upsertOrganizationMemberRole(
  params: {
    organizationId: string;
    userId: string;
    roleId: string;
    actorId?: string;
  },
  executor?: DbExecutor,
): Promise<void> {
  const { organizationId, userId, roleId, actorId } = params;
  if (!executor) {
    return withOrganizationMemberLock(organizationId, (transaction) =>
      upsertOrganizationMemberRole(params, transaction),
    );
  }

  await executor
    .insert(organizationMemberships)
    .values({ organizationId, userId })
    .onConflictDoNothing({
      target: [organizationMemberships.organizationId, organizationMemberships.userId],
    });

  await executor
    .delete(roleBindings)
    .where(
      and(
        eq(roleBindings.userId, userId),
        eq(roleBindings.organizationId, organizationId),
        eq(roleBindings.scopeType, ORG_SCOPE),
      ),
    );
  await executor.insert(roleBindings).values({
    userId,
    roleId,
    scopeType: ORG_SCOPE,
    scopeId: organizationId,
    organizationId,
    createdBy: actorId,
  });
}

/**
 * Remove membership and every role binding the user holds in an organization,
 * including workspace-scoped bindings.
 */
export async function deleteOrganizationMember(
  organizationId: string,
  userId: string,
  executor?: DbExecutor,
): Promise<void> {
  if (!executor) {
    return withOrganizationMemberLock(organizationId, (transaction) =>
      deleteOrganizationMember(organizationId, userId, transaction),
    );
  }

  await executor
    .delete(roleBindings)
    .where(and(eq(roleBindings.userId, userId), eq(roleBindings.organizationId, organizationId)));
  await executor
    .delete(organizationMemberships)
    .where(
      and(
        eq(organizationMemberships.organizationId, organizationId),
        eq(organizationMemberships.userId, userId),
      ),
    );
}

/**
 * List the members of an organization with their org-scope role key. One query
 * (no N+1): memberships left-joined to each member's organization role in force.
 */
export async function listOrganizationMembers(
  organizationId: string,
): Promise<OrganizationMember[]> {
  const held = orgRolesInForce(eq(roleBindings.organizationId, organizationId));
  const rows = await db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      roleKey: roles.key,
    })
    .from(organizationMemberships)
    .innerJoin(users, eq(organizationMemberships.userId, users.id))
    .leftJoin(held, eq(held.userId, users.id))
    .leftJoin(roles, eq(held.roleId, roles.id))
    .where(eq(organizationMemberships.organizationId, organizationId))
    .orderBy(users.id);

  return rows.map((r) => ({
    userId: r.userId,
    email: r.email,
    name: r.name,
    roleKey: r.roleKey ?? null,
  }));
}

/**
 * Whether deleting `userId` would leave any organization without an Owner — the
 * user is the sole Owner of at least one org they own. Used by the user-delete
 * path to apply the same Owner-last guard the role-binding mutations enforce.
 *
 * One query: the Owners of every org the user has a role in, grouped by org,
 * keeping those whose only Owner is the user.
 */
export async function isLastOwnerOfAnyOrg(userId: string): Promise<boolean> {
  const own = alias(roleBindings, "own_binding");
  const held = orgRolesInForce(
    inArray(
      roleBindings.organizationId,
      db.select({ id: own.organizationId }).from(own).where(and(eq(own.userId, userId), eq(own.scopeType, ORG_SCOPE))),
    ),
  );
  const soleOwnerOrgs = await db
    .select({ organizationId: held.organizationId })
    .from(held)
    .innerJoin(roles, eq(held.roleId, roles.id))
    .where(and(eq(roles.key, OWNER_ROLE_KEY), eq(roles.isSystem, true)))
    .groupBy(held.organizationId)
    .having(sql`count(*) = 1 and bool_or(${held.userId} = ${userId})`)
    .limit(1);

  return soleOwnerOrgs.length > 0;
}
