// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, lte, sql } from "drizzle-orm";

import { db } from "../../database/client.js";
import { toolArtifacts } from "./tool-artifacts.schema.js";
import {
  DEFAULT_TTL_MS,
  assertArtifactAccepted,
  assertArtifactFits,
  newArtifactHandle,
  type ArtifactPayload,
  type ArtifactStorePort,
} from "./artifact-store.js";

/**
 * `ctx.artifacts` in Postgres, for a deployment of several engine processes:
 * a handle put by a tool on one process is taken by a tool on another, in a
 * later turn of the same conversation.
 *
 * Same contract and limits as the in-memory store: 10 MB and 10 minutes per
 * artifact, 20 handles or 25 MB per conversation, 100 MB or 1,000 handles in
 * all, here counted across every process. A put runs under one advisory lock,
 * so two concurrent puts cannot both pass a limit; expired rows are deleted
 * there too. A take deletes its row in the same statement that reads it, so a
 * handle is taken once.
 */
export class PostgresArtifactStore implements ArtifactStorePort {
  async put(payload: ArtifactPayload, binding: string, ttlMs: number = DEFAULT_TTL_MS): Promise<string> {
    assertArtifactAccepted(payload, ttlMs);
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('tool-artifacts', 0::bigint))`);
      await tx.delete(toolArtifacts).where(lte(toolArtifacts.expiresAt, sql`now()`));
      const [usage] = await tx
        .select({
          entries: sql<number>`count(*)::int`,
          bytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}), 0)::float8`,
          bindingEntries: sql<number>`(count(*) filter (where ${toolArtifacts.binding} = ${binding}))::int`,
          bindingBytes: sql<number>`coalesce(sum(${toolArtifacts.sizeBytes}) filter (where ${toolArtifacts.binding} = ${binding}), 0)::float8`,
        })
        .from(toolArtifacts);
      assertArtifactFits(usage!, payload.buffer.byteLength);
      const handle = newArtifactHandle();
      await tx.insert(toolArtifacts).values({
        handle,
        binding,
        filename: payload.filename,
        mime: payload.mime,
        bytes: payload.buffer,
        sizeBytes: payload.buffer.byteLength,
        expiresAt: sql`now() + ${ttlMs} * interval '1 millisecond'`,
      });
      return handle;
    });
  }

  async take(handle: string, binding: string): Promise<ArtifactPayload | null> {
    const [row] = await db
      .delete(toolArtifacts)
      .where(and(eq(toolArtifacts.handle, handle), eq(toolArtifacts.binding, binding)))
      .returning({
        filename: toolArtifacts.filename,
        mime: toolArtifacts.mime,
        bytes: toolArtifacts.bytes,
        live: sql<boolean>`${toolArtifacts.expiresAt} > now()`,
      });
    if (!row?.live) return null;
    return { buffer: Buffer.from(row.bytes), filename: row.filename, mime: row.mime };
  }
}
