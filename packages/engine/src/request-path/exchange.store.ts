// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { InstanceUuid } from "../instances/identifiers.js";
import { db } from "../database/client.js";
import { BufferedInsertQueue, isDataError } from "../utils/buffered-insert-queue.js";
import type { ModelExchange } from "../ai-gateway/providers/call-trace.js";
import { modelExchangeBlobs, modelExchanges } from "./exchanges.schema.js";
import { extractBlobs, type ExtractedBlob } from "./exchange-blobs.js";

/** A row plus the blobs it references: written first, never a column. */
type ExchangeRow = typeof modelExchanges.$inferInsert & { blobs?: ExtractedBlob[] };

/** A hot blob costs one update an hour: the write touches it only when `last_used_at` is older. */
const REFRESH_AFTER = sql`interval '1 hour'`;

async function upsertBlobs(rows: ExchangeRow[]): Promise<void> {
  const wanted = new Map<string, typeof modelExchangeBlobs.$inferInsert>();
  for (const row of rows) {
    if (!row.agentId) continue;
    for (const b of row.blobs ?? []) {
      wanted.set(`${row.agentId}:${b.hash}`, { agentId: row.agentId, hash: b.hash, content: b.content });
    }
  }
  if (wanted.size === 0) return;
  const write = (values: (typeof modelExchangeBlobs.$inferInsert)[]) =>
    db
      .insert(modelExchangeBlobs)
      .values(values)
      .onConflictDoUpdate({
        target: [modelExchangeBlobs.agentId, modelExchangeBlobs.hash],
        set: { lastUsedAt: sql`now()` },
        setWhere: sql`${modelExchangeBlobs.lastUsedAt} < now() - ${REFRESH_AFTER}`,
      });
  try {
    await write([...wanted.values()]);
  } catch (err) {
    if (!isDataError(err)) throw err;
    // One agent's blob was refused (the agent is gone): the others still go in. The
    // rows of the refused agent are refused by their own foreign key.
    for (const value of wanted.values()) {
      try {
        await write([value]);
      } catch (e) {
        if (!isDataError(e)) throw e;
      }
    }
  }
}

// Started with every other log queue at boot (initializeBufferedInsertQueues).
const queue = new BufferedInsertQueue<ExchangeRow>({
  table: modelExchanges,
  label: "model exchanges",
  // Bodies are large: a smaller buffer, written as soon as a turn's few rows arrive.
  maxBuffer: 200,
  batchAt: 4,
  // The blobs a row references are durable before the row is inserted.
  beforeWrite: upsertBlobs,
});

/**
 * Record the exchanges of one gateway call, under its ai_logs row. With the
 * agent known, its system prompt (`call.system`) and tool definitions are kept
 * once per agent and each row keeps only a reference. Without `dedupe` (a
 * service call, whose prompt may hold conversation data) the row keeps it all.
 */
export function recordExchanges(
  aiLogId: string,
  call: { messageId?: string; conversationId?: string; agentId?: InstanceUuid; system?: string; dedupe?: boolean },
  exchanges: readonly ModelExchange[],
): void {
  for (const ex of exchanges) {
    const extracted = call.agentId && call.dedupe !== false ? extractBlobs(ex.request ?? null, call.system) : undefined;
    const split = extracted && extracted.refs.length > 0 ? extracted : undefined;
    queue.push({
      aiLogId,
      messageId: call.messageId ?? null,
      conversationId: call.conversationId ?? null,
      agentId: call.agentId ?? null,
      stepIndex: ex.stepIndex,
      attempt: ex.attempt,
      status: ex.status,
      request: split ? split.request : (ex.request ?? null),
      requestBlobs: split ? split.refs : null,
      response: ex.response ?? null,
      ...(split ? { blobs: split.blobs } : {}),
    });
  }
}
