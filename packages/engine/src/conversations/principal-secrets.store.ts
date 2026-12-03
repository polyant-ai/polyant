// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray, sql } from "drizzle-orm";
import { db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { principalSecrets } from "./principal-secrets.schema.js";
import { encrypt, decrypt } from "../crypto/index.js";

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
 * Encrypt and overwrite secrets of one conversation, only while every `guard`
 * secret still holds the ciphertext the caller read, in the caller's transaction.
 * Returns how many were written; none when a guard changed or is gone. A refresh
 * writes with this: a reconnection, a disconnect or the deletion of the agent or
 * conversation that landed while the provider answered wins, and the refresh
 * never brings back credentials deleted meanwhile. Only a connection (the OAuth
 * callback) creates them, with `setPrincipalSecrets`.
 */
export async function updatePrincipalSecretsIfUnchanged(
  scopeKey: string,
  guards: ReadonlyArray<{ key: string; cipher: string }>,
  entries: ReadonlyArray<{ key: string; value: string; expiresAt: Date | null }>,
  transaction: DbTransaction,
): Promise<number> {
  // Locked until the transaction ends (milliseconds): a write in between waits, then lands after this one.
  const held = await transaction
    .select({ key: principalSecrets.key, value: principalSecrets.value })
    .from(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        inArray(principalSecrets.key, guards.map((g) => g.key)),
      ),
    )
    .for("update");
  const unchanged = guards.every((g) => held.some((row) => row.key === g.key && row.value === g.cipher));
  if (!unchanged) return 0;
  let written = 0;
  for (const e of entries) {
    const rows = await transaction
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

/** Get + decrypt a single secret, with its expiry. */
export async function getPrincipalSecret(scopeKey: string, key: string): Promise<PrincipalSecret | undefined> {
  const stored = await getStoredPrincipalSecret(scopeKey, key);
  return stored && { value: stored.value, expiresAt: stored.expiresAt };
}

/**
 * A single secret decrypted, with the ciphertext it was read from: the guard a
 * refresh passes to `updatePrincipalSecretsIfUnchanged`.
 */
export async function getStoredPrincipalSecret(
  scopeKey: string,
  key: string,
): Promise<(PrincipalSecret & { cipher: string }) | undefined> {
  const rows = await db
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
  return { value: decrypt(rows[0].value), expiresAt: rows[0].expiresAt, cipher: rows[0].value };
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
