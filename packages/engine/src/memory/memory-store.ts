// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, desc, sql, and, ilike, isNotNull, count as drizzleCount } from "drizzle-orm";
import { cosineDistance } from "drizzle-orm/sql/functions";
import { db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { memories } from "./schema.js";
import { conversations } from "../conversations/schema.js";
import { DEFAULT_DEDUP_SIMILARITY_THRESHOLD } from "../instances/agent-settings.js";
import { asInstanceSlug, type InstanceSlug } from "../instances/identifiers.js";
import type { EmbeddingDim, EmbeddingProvider } from "../embeddings-gateway/types.js";
import { vectorColumnValues } from "../embeddings-gateway/dim-columns.js";
import { tenantScopedAgentCondition, type TenantScope } from "../authz/scope-filter.js";
import { completeVectorScanSetting } from "../database/vector-scan.js";

// ---- Types ----

export interface MemoryRecord {
  id: string;
  instanceId: InstanceSlug;
  content: string;
  category: string;
  importance: number;
  sourceConversationId: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface InsertMemoryInput {
  instanceId: InstanceSlug;
  content: string;
  category?: string;
  importance?: number;
  /**
   * The conversation the fact comes from, by `conversations.id`. The memory gets
   * the address that conversation has when it is saved; if it was deleted
   * meanwhile, nothing is saved (`SourceConversationGoneError`).
   */
  sourceConversationRowId?: string;
  embedding: number[];
  /** Dimension of `embedding` — chooses DB column. */
  dimensions: EmbeddingDim;
  /** Provider that produced the embedding. Stored as `embedding_provider`. */
  provider: EmbeddingProvider;
  /**
   * Cosine similarity above which an existing memory is the SAME fact. Absent
   * means the deployment default: this is a property of an agent's memory, so
   * the caller that knows the agent resolves it (`instances/agent-settings.ts`)
   * and the callers that do not — the save-memory tool, the panel's manual
   * write — get the default.
   */
  dedupSimilarityThreshold?: number;
}

export type MemoryEvent = "ADD" | "UPDATE";

export interface UpsertResult {
  id: string;
  content: string;
  event: MemoryEvent;
}

/** The conversation a fact comes from was deleted before the fact was saved. */
export class SourceConversationGoneError extends Error {
  constructor() {
    super("The conversation this memory comes from no longer exists");
    this.name = "SourceConversationGoneError";
  }
}

// ---- Helpers ----

/**
 * The conversation's current address, held until the save commits: a rename or a
 * delete waits, and then finds the memory among the conversation's own.
 */
async function lockSourceAddress(tx: DbTransaction, rowId: string): Promise<string> {
  const [row] = await tx
    .select({ conversationId: conversations.conversationId })
    .from(conversations)
    .where(eq(conversations.id, rowId))
    .for("key share");
  if (!row) throw new SourceConversationGoneError();
  return row.conversationId;
}

/** Escape special LIKE pattern characters so user input is treated as literal text. */
function escapeLikePattern(input: string): string {
  return input.replace(/[%_\\]/g, (ch) => `\\${ch}`);
}

/** Pick the active Drizzle column based on dim. */
function activeEmbeddingColumn(dim: EmbeddingDim) {
  return dim === 1024 ? memories.embedding1024 : memories.embedding;
}

// ---- Constants ----

// ---- Store functions ----

/**
 * Insert a new memory, or update an existing one if a near-duplicate is found.
 * Deduplication: if any memory for this user has cosine similarity > threshold,
 * the closest match is updated (content replaced, updatedAt refreshed).
 *
 * Saves of one agent run one at a time, under an advisory lock on the agent: two
 * concurrent saves of one fact cannot both miss the similarity check and both
 * insert. Saves of different agents do not wait for each other.
 */
export async function upsertMemory(input: InsertMemoryInput): Promise<UpsertResult> {
  const completeScan = await completeVectorScanSetting();
  // READ COMMITTED, so the similarity read below, a later statement than the lock,
  // sees what the save that held the lock before has committed.
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-memory:${input.instanceId}`}, 0::bigint))`);
    const sourceConversationId = input.sourceConversationRowId
      ? await lockSourceAddress(tx, input.sourceConversationRowId)
      : null;
    const activeCol = activeEmbeddingColumn(input.dimensions);
    const vectorCols = vectorColumnValues(input.dimensions, input.embedding);
    const distance = cosineDistance(activeCol, input.embedding);

    // The agent's nearest memory, compared with the threshold here rather than in
    // the query: as a filter, the threshold would keep an index scan walking past
    // every other agent's rows whenever the agent holds no duplicate.
    await tx.execute(completeScan);
    const [nearest] = await tx
      .select({
        id: memories.id,
        content: memories.content,
        distance: sql<number>`${distance}`,
      })
      .from(memories)
      .where(and(eq(memories.instanceId, input.instanceId), isNotNull(activeCol)))
      .orderBy(distance)
      .limit(1);
    const threshold = input.dedupSimilarityThreshold ?? DEFAULT_DEDUP_SIMILARITY_THRESHOLD;
    const closest = nearest && 1 - nearest.distance > threshold ? nearest : undefined;

    if (closest) {
      // Update existing memory
      await tx
        .update(memories)
        .set({
          content: input.content,
          category: input.category ?? "general",
          importance: input.importance ?? 5,
          ...vectorCols,
          embeddingProvider: input.provider,
          updatedAt: new Date(),
        })
        .where(eq(memories.id, closest.id));

      return { id: closest.id, content: input.content, event: "UPDATE" as const };
    }

    // No duplicate found: insert new
    const [inserted] = await tx
      .insert(memories)
      .values({
        instanceId: input.instanceId,
        content: input.content,
        category: input.category ?? "general",
        importance: input.importance ?? 5,
        sourceConversationId,
        ...vectorCols,
        embeddingProvider: input.provider,
      })
      .returning({ id: memories.id });

    return { id: inserted.id, content: input.content, event: "ADD" as const };
  }, { isolationLevel: "read committed" });
}

/**
 * Semantic search: find the N closest memories by cosine similarity. Runs in a
 * transaction so the scan stays complete on the shared HNSW index
 * (`completeVectorScanSetting`).
 */
export async function searchByVector(
  queryEmbedding: number[],
  instanceId: InstanceSlug,
  limit = 10,
  dimensions: EmbeddingDim,
): Promise<Array<MemoryRecord & { similarity: number }>> {
  const activeCol = activeEmbeddingColumn(dimensions);
  const distance = cosineDistance(activeCol, queryEmbedding);
  const completeScan = await completeVectorScanSetting();

  const rows = await db.transaction(async (tx) => {
    await tx.execute(completeScan);
    return await tx
      .select({
        id: memories.id,
        instanceId: memories.instanceId,
        content: memories.content,
        category: memories.category,
        importance: memories.importance,
        sourceConversationId: memories.sourceConversationId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
        distance: sql<number>`${distance}`,
      })
      .from(memories)
      // Exclude rows whose active vector column is NULL: their cosine distance is
      // NULL → `1 - NULL` = NaN, which would otherwise leak into search results
      // (and to the model via the memory tools) when fewer than `limit` rows match.
      .where(and(eq(memories.instanceId, instanceId), isNotNull(activeCol)))
      .orderBy(distance)
      .limit(limit);
  });

  return rows.map((r) => ({
    id: r.id,
    instanceId: asInstanceSlug(r.instanceId),
    content: r.content,
    category: r.category,
    importance: r.importance,
    sourceConversationId: r.sourceConversationId,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    similarity: 1 - r.distance,
  }));
}

/**
 * Search memories with pagination, text filtering (ILIKE), and category filtering.
 */
export async function searchMemories(
  instanceId: InstanceSlug,
  opts: { scope: TenantScope; search?: string; category?: string; limit?: number; offset?: number },
): Promise<{ memories: MemoryRecord[]; total: number }> {
  const limit = opts.limit ?? 20;
  const offset = opts.offset ?? 0;

  const conditions = [eq(memories.instanceId, instanceId)];
  if (opts.search) conditions.push(ilike(memories.content, `%${escapeLikePattern(opts.search)}%`));
  if (opts.category) conditions.push(eq(memories.category, opts.category));
  // Cross-tenant gate: even with a valid-looking instanceId, only return rows
  // whose agent belongs to the caller's tenant (closes param-IDOR at the store
  // layer). Applied unconditionally — the scope is required, so there is no
  // absent branch that silently drops the predicate.
  conditions.push(tenantScopedAgentCondition(opts.scope));

  const where = and(...conditions);

  const [[totalRow], rows] = await Promise.all([
    db.select({ count: drizzleCount() }).from(memories).where(where),
    db
      .select({
        id: memories.id,
        instanceId: memories.instanceId,
        content: memories.content,
        category: memories.category,
        importance: memories.importance,
        sourceConversationId: memories.sourceConversationId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
      })
      .from(memories)
      .where(where)
      .orderBy(desc(memories.updatedAt))
      .limit(limit)
      .offset(offset),
  ]);

  return {
    memories: rows.map((r) => ({ ...r, instanceId: asInstanceSlug(r.instanceId) })),
    total: Number(totalRow.count),
  };
}

/**
 * Delete a memory by ID only if it belongs to the specified instance.
 * Returns true when a row was deleted, false when not found or owned by another instance.
 */
export async function deleteMemoryForInstance(
  memoryId: string,
  instanceId: InstanceSlug,
  scope: TenantScope,
): Promise<boolean> {
  const conditions = [eq(memories.id, memoryId), eq(memories.instanceId, instanceId)];
  // Cross-tenant gate: a foreign-org instanceId never matches the tenant
  // subquery, so an Org-A caller cannot delete an Org-B memory by id. This used
  // to be `if (orgId) conditions.push(...)`: a caller that passed nothing
  // deleted by id alone, across every tenant.
  conditions.push(tenantScopedAgentCondition(scope));
  const result = await db
    .delete(memories)
    .where(and(...conditions))
    .returning({ id: memories.id });
  return result.length > 0;
}

/**
 * Delete all memories for an agent. Returns the number of rows removed. Accepts
 * an executor (transaction) so the destructive embedding reset can wipe
 * memories + knowledge + realign embedding_dim atomically, and a REQUIRED
 * `scope` so an Org-A caller cannot wipe an Org-B agent's memories via a
 * foreign-org instanceId (param-IDOR closed at the store layer).
 *
 * The scope used to be optional, and the predicate `if (orgId)`: the one
 * non-request caller passed `undefined` on purpose, which made a deliberate
 * cross-tenant wipe indistinguishable from a forgotten argument — on a DELETE.
 */
export async function deleteAllMemories(
  instanceId: InstanceSlug,
  scope: TenantScope,
  executor: DbExecutor,
): Promise<number> {
  const conditions = [eq(memories.instanceId, instanceId)];
  conditions.push(tenantScopedAgentCondition(scope));
  const deleted = await executor
    .delete(memories)
    .where(and(...conditions))
    .returning({ id: memories.id });
  return deleted.length;
}

/** Count memories owned by an instance. */
export async function countMemories(instanceId: string): Promise<number> {
  const [row] = await db
    .select({ count: drizzleCount() })
    .from(memories)
    .where(eq(memories.instanceId, instanceId));
  return Number(row.count);
}
