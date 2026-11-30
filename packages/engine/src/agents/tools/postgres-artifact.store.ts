// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, isNull, sql } from "drizzle-orm";

import { db } from "../../database/client.js";
import { createLogger } from "../../utils/create-logger.js";
import { toolArtifacts } from "./tool-artifacts.schema.js";
import {
  DEFAULT_TTL_MS,
  assertArtifactAccepted,
  assertArtifactFits,
  newArtifactHandle,
  type ArtifactOwner,
  type ArtifactPayload,
  type ArtifactStorePort,
} from "./artifact-store.js";

const log = createLogger();

/** How long a put waits for the store-wide lock before it gives up. */
const PUT_LOCK_TIMEOUT_MS = 5_000;

/** Thrown when the store-wide lock stayed busy for {@link PUT_LOCK_TIMEOUT_MS}. */
export class ArtifactStoreBusyError extends Error {
  constructor() {
    super("The artifact store is busy; try again in a moment");
    this.name = "ArtifactStoreBusyError";
  }
}

/**
 * `ctx.artifacts` in Postgres, for a deployment of several engine processes:
 * a handle put by a tool on one process is taken by a tool on another, in a
 * later turn of the same conversation of the same agent.
 *
 * Same contract and limits as the in-memory store: 10 MB and 10 minutes per
 * artifact, 20 handles or 25 MB per conversation, 100 MB or 1,000 handles in
 * all, here counted across every process. A put runs under one store-wide
 * advisory lock, so two concurrent puts cannot both pass a limit; it waits for
 * that lock at most {@link PUT_LOCK_TIMEOUT_MS} and then fails with
 * {@link ArtifactStoreBusyError}. A take deletes its row in the statement that
 * reads it, so a handle is taken once, by its own agent and conversation.
 * Expired rows are deleted by every put, before it counts, and by
 * `sweepExpiredHandoffs`.
 *
 * Known limit: `lock_timeout` bounds the wait for the lock, not the wait for a
 * pool connection before it.
 *
 * A database error reaches the tool as a message and its SQLSTATE: the
 * driver's own error would carry the query's parameters, the bytes among them.
 */
export class PostgresArtifactStore implements ArtifactStorePort {
  constructor(private readonly lockTimeoutMs: number = PUT_LOCK_TIMEOUT_MS) {}

  async put(payload: ArtifactPayload, owner: ArtifactOwner, ttlMs: number = DEFAULT_TTL_MS): Promise<string> {
    assertArtifactAccepted(payload, ttlMs);
    return guarded("put", () =>
      db.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local lock_timeout = '${Math.trunc(this.lockTimeoutMs)}ms'`));
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('tool-artifacts', 0::bigint))`);
        // lock_timeout stays on: the delete below may wait for a row another
        // transaction is deleting, and must not hold the store's lock unbounded.
        // One instant decides what has expired, for the delete and the count.
        const [{ now }] = (await tx.execute(sql`select clock_timestamp()::text as now`)) as unknown as Array<{ now: string }>;
        // Expired rows hold no capacity: delete them before counting, so the
        // table never holds more than the limits between two sweeps.
        await tx.delete(toolArtifacts).where(sql`${toolArtifacts.expiresAt} <= ${now}::timestamptz`);
        const mine = and(eq(toolArtifacts.instanceId, owner.instanceId), sameConversation(owner.conversationId));
        const [usage] = await tx
          .select({
            entries: sql<number>`count(*)::int`,
            bytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}), 0)::float8`,
            bindingEntries: sql<number>`(count(*) filter (where ${mine}))::int`,
            bindingBytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}) filter (where ${mine}), 0)::float8`,
          })
          .from(toolArtifacts)
          .where(sql`${toolArtifacts.expiresAt} > ${now}::timestamptz`);
        assertArtifactFits(usage!, payload.buffer.byteLength);
        const handle = newArtifactHandle();
        await tx.insert(toolArtifacts).values({
          handle,
          instanceId: owner.instanceId,
          conversationId: owner.conversationId,
          filename: payload.filename,
          mime: payload.mime,
          bytes: payload.buffer,
          sizeBytes: payload.buffer.byteLength,
          // The clock at the insert, not at the start of a transaction that may have waited for the lock.
          expiresAt: sql`clock_timestamp() + ${ttlMs} * interval '1 millisecond'`,
        });
        return handle;
      }),
    );
  }

  async take(handle: string, owner: ArtifactOwner): Promise<ArtifactPayload | null> {
    const [row] = await guarded("take", () =>
      db
        .delete(toolArtifacts)
        .where(
          and(
            eq(toolArtifacts.handle, handle),
            eq(toolArtifacts.instanceId, owner.instanceId),
            sameConversation(owner.conversationId),
          ),
        )
        .returning({
          filename: toolArtifacts.filename,
          mime: toolArtifacts.mime,
          bytes: toolArtifacts.bytes,
          live: sql<boolean>`${toolArtifacts.expiresAt} > clock_timestamp()`,
        }),
    );
    if (!row?.live) return null;
    return { buffer: Buffer.from(row.bytes), filename: row.filename, mime: row.mime };
  }
}

function sameConversation(conversationId: string | null) {
  return conversationId === null ? isNull(toolArtifacts.conversationId) : eq(toolArtifacts.conversationId, conversationId);
}

async function guarded<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    // The limits are the tool's to read; they carry no data.
    if (err instanceof RangeError) throw err;
    const code = sqlStateOf(err);
    if (code === "55P03") throw new ArtifactStoreBusyError();
    const message = `Artifact store ${step} failed${code ? ` (SQLSTATE ${code})` : ""}`;
    log.error("artifacts", message);
    // eslint-disable-next-line preserve-caught-error -- the driver's error carries the query's parameters, the bytes among them
    throw new Error(message);
  }
}

function sqlStateOf(err: unknown): string | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}
