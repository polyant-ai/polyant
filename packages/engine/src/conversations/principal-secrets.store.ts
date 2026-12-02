// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, sql } from "drizzle-orm";
import { db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { principalSecrets } from "./principal-secrets.schema.js";
import { encrypt, decrypt } from "../crypto/index.js";
import { KeyedSerial } from "../utils/keyed-serial.js";

// Only scope in use today; the column exists for a future per-principal tier.
const CONVERSATION_SCOPE = "conversation";

export interface PrincipalSecret {
  value: string;
  expiresAt: Date | null;
}

/** Encrypt and upsert a per-conversation secret (direct write — used by the OAuth
 *  callback and refresh, both outside a pipeline turn, so no commit-on-success
 *  buffering: a fresher token is harmless even if a later turn aborts). */
export async function setPrincipalSecret(
  scopeKey: string,
  instanceId: string | null,
  key: string,
  value: string,
  expiresAt: Date | null = null,
): Promise<void> {
  const encrypted = encrypt(value);
  await db
    .insert(principalSecrets)
    .values({ scope: CONVERSATION_SCOPE, scopeKey, instanceId, key, value: encrypted, expiresAt })
    .onConflictDoUpdate({
      target: [principalSecrets.scope, principalSecrets.scopeKey, principalSecrets.key],
      set: { value: encrypted, expiresAt, updatedAt: new Date() },
    });
}

/**
 * Encrypt and upsert several secrets of one conversation in a single statement,
 * so they are written together or not at all (an OAuth refresh saves the access
 * token, its expiry and the rotated refresh token as one write).
 */
export async function setPrincipalSecrets(
  scopeKey: string,
  instanceId: string | null,
  entries: ReadonlyArray<{ key: string; value: string; expiresAt: Date | null }>,
  executor: DbExecutor = db,
): Promise<void> {
  if (entries.length === 0) return;
  await executor
    .insert(principalSecrets)
    .values(entries.map((e) => ({
      scope: CONVERSATION_SCOPE,
      scopeKey,
      instanceId,
      key: e.key,
      value: encrypt(e.value),
      expiresAt: e.expiresAt,
    })))
    .onConflictDoUpdate({
      target: [principalSecrets.scope, principalSecrets.scopeKey, principalSecrets.key],
      set: { value: sql`excluded.value`, expiresAt: sql`excluded.expires_at`, updatedAt: new Date() },
    });
}

/**
 * Encrypt and overwrite secrets of one conversation that are still stored, in the
 * caller's transaction; a secret no longer there stays absent. Returns how many
 * were written. A refresh writes with this: it must not bring back the
 * credentials of an agent or a conversation deleted while it ran. Only a
 * connection (the OAuth callback) creates them, with `setPrincipalSecrets`.
 */
export async function updatePrincipalSecrets(
  scopeKey: string,
  entries: ReadonlyArray<{ key: string; value: string; expiresAt: Date | null }>,
  executor: DbExecutor,
): Promise<number> {
  let written = 0;
  for (const e of entries) {
    const rows = await executor
      .update(principalSecrets)
      .set({ value: encrypt(e.value), expiresAt: e.expiresAt, updatedAt: new Date() })
      .where(
        and(
          eq(principalSecrets.scope, CONVERSATION_SCOPE),
          eq(principalSecrets.scopeKey, scopeKey),
          eq(principalSecrets.key, e.key),
        ),
      )
      .returning({ key: principalSecrets.key });
    written += rows.length;
  }
  return written;
}

/**
 * Run `work` in a transaction holding a lock on one secret of one conversation,
 * so two processes renewing the same OAuth account take turns. The lock is
 * transaction-scoped: it is released on commit or rollback. The key is a 64-bit
 * hash of the conversation and the secret's key; a collision only makes two
 * unrelated renewals wait for each other. Callers in this process take turns in
 * memory first, so at most one of them holds a pool connection waiting on it.
 */
export async function withPrincipalSecretLock<T>(
  scopeKey: string,
  key: string,
  work: (transaction: DbTransaction) => Promise<T>,
): Promise<T> {
  const lockKey = `principal-secret:${CONVERSATION_SCOPE}:${scopeKey}:${key}`;
  return principalSecretLocks.run(lockKey, () =>
    db.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))`);
      return work(transaction);
    }),
  );
}

const principalSecretLocks = new KeyedSerial();

/** How many callers in this process hold or wait for one secret's lock. */
export function principalSecretLockPending(scopeKey: string, key: string): number {
  return principalSecretLocks.pending(`principal-secret:${CONVERSATION_SCOPE}:${scopeKey}:${key}`);
}

/** Get + decrypt a single secret, with its expiry. */
export async function getPrincipalSecret(
  scopeKey: string,
  key: string,
  executor: DbExecutor = db,
): Promise<PrincipalSecret | undefined> {
  const rows = await executor
    .select({ value: principalSecrets.value, expiresAt: principalSecrets.expiresAt })
    .from(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        eq(principalSecrets.key, key),
      ),
    )
    .limit(1);
  if (!rows[0]) return undefined;
  return { value: decrypt(rows[0].value), expiresAt: rows[0].expiresAt };
}

export async function deletePrincipalSecret(scopeKey: string, key: string): Promise<void> {
  await db
    .delete(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        eq(principalSecrets.key, key),
      ),
    );
}

/** Keys + expiry for a scope. NEVER returns the (decrypted) values. */
export async function listPrincipalSecretKeys(
  scopeKey: string,
): Promise<Array<{ key: string; expiresAt: Date | null }>> {
  return db
    .select({ key: principalSecrets.key, expiresAt: principalSecrets.expiresAt })
    .from(principalSecrets)
    .where(and(eq(principalSecrets.scope, CONVERSATION_SCOPE), eq(principalSecrets.scopeKey, scopeKey)));
}
