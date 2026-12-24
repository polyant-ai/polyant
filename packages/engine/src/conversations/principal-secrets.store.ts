// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray, sql } from "drizzle-orm";
import { db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { principalSecrets } from "./principal-secrets.schema.js";
import { encrypt, decrypt } from "../crypto/index.js";
import { conversationRefreshClaimKey, underRefreshClaim } from "../server/oauth/refresh-claim.js";

// Only scope in use today; the column exists for a future per-principal tier.
const CONVERSATION_SCOPE = "conversation";

export interface PrincipalSecret {
  value: string;
  expiresAt: Date | null;
}

/** Encrypt and upsert one independent secret, such as a PKCE verifier. */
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
 * Replace the named secrets together. A null value removes that key.
 * Lock both writes and removals in the same order as a refresh's save.
 */
export async function setPrincipalSecrets(
  scopeKey: string,
  instanceId: string | null,
  entries: ReadonlyArray<{ key: string; value: string | null; expiresAt: Date | null }>,
): Promise<void> {
  if (entries.length === 0) return;
  const ordered = [...entries].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  await db.transaction(async (tx) => {
    await lockPrincipalSecrets(scopeKey, ordered.map((e) => e.key), tx);
    const writes = ordered.flatMap((e) => e.value === null ? [] : [{
      scope: CONVERSATION_SCOPE,
      scopeKey,
      instanceId,
      key: e.key,
      value: encrypt(e.value),
      expiresAt: e.expiresAt,
    }]);
    if (writes.length) {
      await tx
        .insert(principalSecrets)
        .values(writes)
        .onConflictDoUpdate({
          target: [principalSecrets.scope, principalSecrets.scopeKey, principalSecrets.key],
          set: { value: sql`excluded.value`, expiresAt: sql`excluded.expires_at`, updatedAt: new Date() },
        });
    }
    // Even on first connection, the access upsert serializes competing grants before deletion.
    for (const entry of ordered) {
      if (entry.value === null) await deletePrincipalSecret(scopeKey, entry.key, tx);
    }
  });
}

/**
 * Lock the stored rows of these secrets of one conversation until the caller's
 * transaction ends, and return their ciphertexts. Every writer that touches more
 * than one secret of a conversation takes its locks here first, in one statement
 * and in key order, so two of them never hold one row each while waiting for the
 * other's (a refresh's save and a reconnection's write cannot deadlock).
 */
export async function lockPrincipalSecrets(
  scopeKey: string,
  keys: ReadonlyArray<string>,
  transaction: DbTransaction,
): Promise<Map<string, string>> {
  const rows = await transaction
    .select({ key: principalSecrets.key, value: principalSecrets.value })
    .from(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        inArray(principalSecrets.key, [...keys]),
      ),
    )
    .orderBy(principalSecrets.key)
    .for("update");
  return new Map(rows.map((row) => [row.key, row.value]));
}

/**
 * Encrypt and overwrite secrets of one conversation, only while every `guards`
 * secret still holds the ciphertext the caller read, in the caller's transaction.
 * Returns how many were written; none when a guard changed or is gone. A
 * refresh writes with this, guarded by the refresh token it spent: a
 * reconnection that replaced it, a disconnect, or the deletion of the agent or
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
  const held = await lockPrincipalSecrets(scopeKey, [...guards.map((g) => g.key), ...entries.map((e) => e.key)], transaction);
  if (guards.some((g) => held.get(g.key) !== g.cipher)) return 0;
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

/**
 * Several secrets of one conversation decrypted, with their ciphertexts, read in
 * one statement: one snapshot, so a write that lands in between cannot pair an
 * old secret with a new one.
 */
export async function getStoredPrincipalSecrets(
  scopeKey: string,
  keys: ReadonlyArray<string>,
): Promise<Map<string, PrincipalSecret & { cipher: string }>> {
  const rows = await db
    .select({ key: principalSecrets.key, value: principalSecrets.value, expiresAt: principalSecrets.expiresAt })
    .from(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        inArray(principalSecrets.key, [...keys]),
      ),
    );
  return new Map(rows.map((row) => [row.key, { value: decrypt(row.value), expiresAt: row.expiresAt, cipher: row.value }]));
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

export async function deletePrincipalSecret(scopeKey: string, key: string, executor: DbExecutor = db): Promise<void> {
  await executor
    .delete(principalSecrets)
    .where(
      and(
        eq(principalSecrets.scope, CONVERSATION_SCOPE),
        eq(principalSecrets.scopeKey, scopeKey),
        eq(principalSecrets.key, key),
      ),
    );
}

/**
 * Remove the OAuth tokens stored under `key` after their refresh was refused,
 * only while they are still the pair that was refused: tokens another process
 * stored meanwhile stay. The check and the removal hold the account's refresh
 * claim; while a refresh holds it, the tokens are left to that refresh.
 * Returns whether it removed them.
 */
export async function clearPrincipalTokens(
  scopeKey: string,
  key: string,
  refused: { access_token: string; refresh_token?: string },
): Promise<boolean> {
  const cleared = await underRefreshClaim(conversationRefreshClaimKey(scopeKey, key), async (tx) => {
    const cipher = (await lockPrincipalSecrets(scopeKey, [key], tx)).get(key);
    if (!cipher) return false;
    const stored = JSON.parse(decrypt(cipher)) as { access_token?: string; refresh_token?: string };
    if (stored.access_token !== refused.access_token || stored.refresh_token !== refused.refresh_token) return false;
    await deletePrincipalSecret(scopeKey, key, tx);
    return true;
  });
  return cleared ?? false;
}
