// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../database/client.js";
import { sqlState } from "../../utils/db-errors.js";
import { createLogger } from "../../utils/create-logger.js";
import type { InstanceUuid } from "../../instances/identifiers.js";
import { toolArtifacts } from "./tool-artifacts.schema.js";

/**
 * Short-lived handoff of a generated binary between two tools of the same
 * conversation.
 *
 * It exists because the producer and the consumer are no longer in the same
 * codebase: a PDF is rendered by one plugin and uploaded by another, and two
 * plugins cannot import each other's module. They exchange a handle instead,
 * and the engine owns the bytes — which is also the only place that can bind
 * the handle to the conversation that produced it.
 *
 * The bytes live in Postgres (`tool_artifacts`), so a handle put in one turn is
 * taken in a later turn on whichever engine process serves it.
 *
 * Not a cache and not storage: one `take` consumes the entry, and everything
 * expires. Anything that must outlive the turn belongs in durable storage, such
 * as the extra plugin's `extra:fileUpload` tool.
 */

const log = createLogger();

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_STORED_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 1_000;
/**
 * What one binding — one agent's conversation, or one agent's turns without a
 * conversation — may hold at a time. The store is shared by every tenant, so
 * without it one producer (a plugin stuck in a loop, a dev session pushing
 * frames) filled the whole store and every other conversation's handoff failed
 * until the entries expired.
 */
const MAX_ENTRIES_PER_BINDING = 20;
const MAX_BYTES_PER_BINDING = 25 * 1024 * 1024;
/** How long a put waits for the store-wide lock before it gives up. */
const PUT_LOCK_TIMEOUT_MS = 5_000;

export interface ArtifactPayload {
  buffer: Buffer;
  filename: string;
  mime: string;
}

/** Who may take an artifact back: the agent and the conversation that produced it. */
export interface ArtifactOwner {
  instanceId: InstanceUuid;
  /** Null for a turn without a conversation. */
  conversationId: string | null;
}

/**
 * `ctx.artifacts` as a tool sees it: the plugin SDK's contract, under which
 * either method may answer asynchronously. Callers always `await` both.
 */
export interface ToolArtifactApi {
  put(payload: ArtifactPayload, ttlMs?: number): string | Promise<string>;
  /**
   * Consume a handle. Null when it is unknown, already taken, expired, or was
   * produced in a different conversation — the caller cannot tell which, on
   * purpose: a distinguishable "wrong conversation" answers whether a handle
   * exists.
   */
  take(handle: string): ArtifactPayload | null | Promise<ArtifactPayload | null>;
}

/** Thrown when the store-wide lock stayed busy for {@link PUT_LOCK_TIMEOUT_MS}. */
export class ArtifactStoreBusyError extends Error {
  constructor() {
    super("The artifact store is busy; try again in a moment");
    this.name = "ArtifactStoreBusyError";
  }
}

/** The limits a single artifact is held to before the database is asked anything. */
export function assertArtifactAccepted(payload: ArtifactPayload, ttlMs: number): void {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_TTL_MS) {
    throw new RangeError("Artifact TTL must be between 1 ms and 10 minutes");
  }
  if (payload.buffer.byteLength > MAX_ARTIFACT_BYTES) {
    throw new RangeError("Artifact exceeds the 10 MB limit");
  }
}

/**
 * Store bytes for `owner`, return the handle to hand to the model. The limits
 * (20 handles or 25 MB per conversation, 100 MB or 1,000 handles in all) are
 * counted across every engine process under one store-wide advisory lock, so two
 * concurrent puts cannot both pass one; a put waits for that lock at most
 * {@link PUT_LOCK_TIMEOUT_MS}. Every put first deletes the expired rows, so they
 * hold no capacity.
 */
export async function putArtifact(
  payload: ArtifactPayload,
  owner: ArtifactOwner,
  ttlMs: number = DEFAULT_TTL_MS,
): Promise<string> {
  assertArtifactAccepted(payload, ttlMs);
  return guarded("put", () =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local lock_timeout = '${PUT_LOCK_TIMEOUT_MS}ms'`));
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('polyant:tool-artifacts'))`);
      // One instant decides what has expired, for the delete and the count.
      const [{ now }] = (await tx.execute(sql`select clock_timestamp()::text as now`)) as unknown as Array<{ now: string }>;
      await tx.delete(toolArtifacts).where(sql`${toolArtifacts.expiresAt} <= ${now}::timestamptz`);
      const mine = and(eq(toolArtifacts.instanceId, owner.instanceId), sameConversation(owner.conversationId));
      const [usage] = await tx
        .select({
          entries: sql<number>`count(*)::int`,
          bytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}), 0)::float8`,
          bindingEntries: sql<number>`(count(*) filter (where ${mine}))::int`,
          bindingBytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}) filter (where ${mine}), 0)::float8`,
        })
        .from(toolArtifacts);
      const size = payload.buffer.byteLength;
      if (usage!.bindingEntries >= MAX_ENTRIES_PER_BINDING || usage!.bindingBytes + size > MAX_BYTES_PER_BINDING) {
        throw new RangeError(
          "This conversation already holds 20 artifacts or 25 MB that nothing has taken; take them or let them expire first",
        );
      }
      if (usage!.entries >= MAX_ENTRIES || usage!.bytes + size > MAX_STORED_BYTES) {
        throw new RangeError("Artifact store is full");
      }
      const handle = `artifact_${randomUUID()}`;
      await tx.insert(toolArtifacts).values({
        handle,
        instanceId: owner.instanceId,
        conversationId: owner.conversationId,
        filename: payload.filename,
        mime: payload.mime,
        bytes: payload.buffer,
        sizeBytes: size,
        // The clock at the insert, not at the start of a transaction that may have waited for the lock.
        expiresAt: sql`clock_timestamp() + ${ttlMs} * interval '1 millisecond'`,
      });
      return handle;
    }),
  );
}

/** Consume `handle` for `owner`: deleted in the statement that reads it, so it is taken once. */
export async function takeArtifact(handle: string, owner: ArtifactOwner): Promise<ArtifactPayload | null> {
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

/** Bind the store to one agent's conversation for one tool's `ctx`. */
export function artifactApiFor(instanceId: InstanceUuid, conversationId: string | null | undefined): ToolArtifactApi {
  const owner: ArtifactOwner = { instanceId, conversationId: conversationId ?? null };
  return {
    put: (payload, ttlMs) => putArtifact(payload, owner, ttlMs),
    take: (handle) => takeArtifact(handle, owner),
  };
}

function sameConversation(conversationId: string | null) {
  return conversationId === null ? isNull(toolArtifacts.conversationId) : eq(toolArtifacts.conversationId, conversationId);
}

/**
 * A database error reaches the tool as a message and its SQLSTATE: the driver's
 * own error would carry the query's parameters, the bytes among them.
 */
async function guarded<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    // The limits are the tool's to read; they carry no data.
    if (err instanceof RangeError) throw err;
    const code = sqlState(err);
    if (code === "55P03") throw new ArtifactStoreBusyError();
    const message = `Artifact store ${step} failed${code ? ` (SQLSTATE ${code})` : ""}`;
    log.error("artifacts", message);
    // eslint-disable-next-line preserve-caught-error -- the driver's error carries the query's parameters, the bytes among them
    throw new Error(message);
  }
}
