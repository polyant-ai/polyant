// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, sql, desc } from "drizzle-orm";
import { db, type DbTransaction } from "../database/client.js";
import { users, sessions } from "../auth/users.schema.js";
import { invalidateSuperadminCache } from "../authz/authz.caches.js";
import { invalidatePasswordChangePending } from "../auth/password-change-gate.js";
import {
  applyOnboardingPatch,
  normalizeOnboarding,
  type OnboardingPatch,
  type OnboardingState,
} from "./onboarding.js";

export interface UserRow {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  /**
   * The column `PermissionGuard` actually enforces, and the only source of
   * platform-admin standing now that `role` has left this API. A DIRECT field —
   * no longer derived from a role at write time.
   */
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
  hasPassword: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface UserWithSecret extends UserRow {
  passwordHash: string | null;
}

function mapRow(row: typeof users.$inferSelect): UserWithSecret {
  return {
    id: row.id,
    email: row.email,
    name: row.name ?? null,
    image: row.image ?? null,
    isPlatformAdmin: row.isPlatformAdmin,
    mustChangePassword: row.mustChangePassword,
    hasPassword: row.passwordHash !== null,
    passwordHash: row.passwordHash ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function stripSecret(row: UserWithSecret): UserRow {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    image: row.image,
    isPlatformAdmin: row.isPlatformAdmin,
    mustChangePassword: row.mustChangePassword,
    hasPassword: row.hasPassword,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface ListUsersQuery {
  readonly limit: number;
  readonly offset: number;
}

export interface UserList {
  readonly users: UserRow[];
  readonly total: number;
}

/**
 * One page of installation accounts, plus the total.
 *
 * PAGINATED because it was not: the previous form selected the whole `users`
 * table with no LIMIT, so the response grew with the installation and the panel
 * rendered every row it was sent.
 *
 * Ordered platform-admins-first, then by email, rather than by creation date:
 * the flag is the reason to open this list, and burying admins among the
 * accounts created around them defeats its purpose.
 */
export async function listUsers(query: ListUsersQuery): Promise<UserList> {
  const [rows, totalRows] = await Promise.all([
    db
      .select()
      .from(users)
      .orderBy(desc(users.isPlatformAdmin), users.email)
      .limit(query.limit)
      .offset(query.offset),
    db.select({ count: sql<number>`count(*)::int` }).from(users),
  ]);
  return {
    users: rows.map((r) => stripSecret(mapRow(r))),
    total: totalRows[0]?.count ?? 0,
  };
}

export { stripSecret };

export async function getUserById(id: string): Promise<UserWithSecret | null> {
  const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return row ? mapRow(row) : null;
}

export async function getUserByEmail(email: string): Promise<UserWithSecret | null> {
  const normalized = email.trim().toLowerCase();
  const [row] = await db.select().from(users).where(eq(users.email, normalized)).limit(1);
  return row ? mapRow(row) : null;
}

export async function countUsers(): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users);
  return count ?? 0;
}

/** The write would leave the deployment without a platform admin. */
export class LastPlatformAdminError extends Error {}

/**
 * Refuse, inside the transaction that demotes or deletes `id`, to take away the
 * last platform admin. Every such write takes the same lock first, so two of
 * them at once are counted one after the other.
 */
async function assertAnotherPlatformAdmin(tx: DbTransaction, id: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('polyant:platform-admins'))`);
  const admins = await tx.select({ id: users.id }).from(users).where(eq(users.isPlatformAdmin, true)).limit(2);
  if (admins.length === 1 && admins[0].id === id) throw new LastPlatformAdminError();
}

export interface CreateUserInput {
  email: string;
  name?: string | null;
  passwordHash: string | null;
  isPlatformAdmin: boolean;
  mustChangePassword: boolean;
}

function newUserRow(input: CreateUserInput) {
  return {
    email: input.email.trim().toLowerCase(),
    name: input.name?.trim() || null,
    passwordHash: input.passwordHash,
    isPlatformAdmin: input.isPlatformAdmin,
    mustChangePassword: input.mustChangePassword,
  };
}

/**
 * Insert the first account, only while the users table is empty: the boot seed.
 * Seeds that run together race for the empty table, so the check and the insert
 * run under one transaction-scoped advisory lock: one creates the account, the
 * others find it. Null when the table already
 * held an account.
 */
export async function insertFirstUser(input: CreateUserInput): Promise<UserWithSecret | null> {
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('polyant:first-user'))`);
    const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(users);
    if (count > 0) return null;
    const [inserted] = await tx.insert(users).values(newUserRow(input)).returning();
    return inserted;
  });
  if (!row) return null;
  invalidateSuperadminCache(row.id);
  return mapRow(row);
}

export async function insertUser(input: CreateUserInput): Promise<UserWithSecret> {
  const [row] = await db
    .insert(users)
    .values(newUserRow(input))
    .returning();
  // A brand-new id cannot hold a stale entry, but pairing EVERY write of the
  // flag with an invalidation keeps the invariant grep-verifiable instead of
  // requiring each call site to re-prove the negative.
  invalidateSuperadminCache(row.id);
  return mapRow(row);
}

export interface UpdateUserInput {
  name?: string | null;
  isPlatformAdmin?: boolean;
}

/** Throws {@link LastPlatformAdminError} when it would demote the last platform admin. */
export async function updateUserMeta(
  id: string,
  input: UpdateUserInput,
): Promise<UserWithSecret | null> {
  const patch: Record<string, unknown> = { updatedAt: sql`now()` };
  if (input.name !== undefined) patch.name = input.name?.trim() || null;
  if (input.isPlatformAdmin !== undefined) patch.isPlatformAdmin = input.isPlatformAdmin;

  const row = await db.transaction(async (tx) => {
    if (input.isPlatformAdmin === false) await assertAnotherPlatformAdmin(tx, id);
    const [updated] = await tx.update(users).set(patch).where(eq(users.id, id)).returning();
    return updated;
  });
  // Flush AFTER the write commits: invalidating first would let a concurrent
  // read repopulate the cache with the pre-update value.
  if (input.isPlatformAdmin !== undefined) invalidateSuperadminCache(id);
  return row ? mapRow(row) : null;
}

export async function updateUserPassword(
  id: string,
  passwordHash: string,
  mustChangePassword: boolean,
): Promise<boolean> {
  const [row] = await db
    .update(users)
    .set({
      passwordHash,
      mustChangePassword,
      updatedAt: sql`now()`,
    })
    .where(eq(users.id, id))
    .returning({ id: users.id });
  // After the write, like the platform-admin flush: an admin reset must hold
  // the user from their very next request.
  invalidatePasswordChangePending(id);
  return !!row;
}

/** Throws {@link LastPlatformAdminError} when `id` is the last platform admin. */
export async function deleteUserById(id: string): Promise<boolean> {
  const row = await db.transaction(async (tx) => {
    await assertAnotherPlatformAdmin(tx, id);
    const [deleted] = await tx.delete(users).where(eq(users.id, id)).returning({ id: users.id });
    return deleted;
  });
  // Dropping the row clears the flag too. Without this a deleted platform admin
  // keeps the bypass for the rest of the TTL — their JWE outlives the row
  // (documented Auth.js trade-off), so the guard would still see a principal.
  invalidateSuperadminCache(id);
  return !!row;
}

/** Forces re-login by invalidating all DB-backed sessions for the user.
 * Note: with JWT session strategy in Auth.js the existing JWE remains valid
 * until expiry — this is documented in CLAUDE.md as a known trade-off. */
export async function deleteSessionsForUser(userId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

/** The user's guidance state, or null when no such user exists. */
export async function getOnboarding(userId: string): Promise<OnboardingState | null> {
  const [row] = await db
    .select({ onboarding: users.onboarding })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ? normalizeOnboarding(row.onboarding) : null;
}

/**
 * Merge a patch into ONE user's record. The row is locked for the read-modify-
 * write so two quick updates (the wizard marks a step while a tour marks itself
 * seen) cannot overwrite each other's `steps`. Keyed on the user id alone: there
 * is no way to name another user's row from here.
 */
export async function patchOnboarding(
  userId: string,
  patch: OnboardingPatch,
): Promise<OnboardingState | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ onboarding: users.onboarding })
      .from(users)
      .where(eq(users.id, userId))
      .for("update")
      .limit(1);
    if (!row) return null;
    const next = applyOnboardingPatch(normalizeOnboarding(row.onboarding), patch);
    await tx.update(users).set({ onboarding: next }).where(eq(users.id, userId));
    return next;
  });
}
