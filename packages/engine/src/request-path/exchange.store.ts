// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { InstanceUuid } from "../instances/identifiers.js";
import { db } from "../database/client.js";
import { BufferedInsertQueue, isDataError } from "../utils/buffered-insert-queue.js";
import type { ModelExchange } from "../ai-gateway/providers/call-trace.js";
import { modelExchangeBlobs, modelExchanges } from "./exchanges.schema.js";
import { createLogger } from "../utils/create-logger.js";
import { redactDeep } from "../utils/secret-redaction.js";
import { extractBlobs, type ExtractedBlob } from "./exchange-blobs.js";

/**
 * A row plus what the write needs, none of it a column (drizzle inserts only the table's
 * columns). `extraction` is set while the row still holds its raw request and is cleared once
 * `prepareRow` has run, so a retried batch never extracts twice. `blobs` are the blobs the row
 * references: written first.
 */
type ExchangeRow = typeof modelExchanges.$inferInsert & {
  blobs?: ExtractedBlob[];
  extraction?: { system: string | undefined };
};

/**
 * Take the prompt and tool definitions out of the row's request, once. A failure leaves the
 * row whole: it is stored inline rather than blocking its batch.
 */
function prepareRow(row: ExchangeRow): void {
  const pending = row.extraction;
  if (!pending) return;
  row.extraction = undefined;
  try {
    const extracted = extractBlobs(row.request ?? null, pending.system);
    if (extracted.refs.length === 0) return;
    row.request = extracted.request;
    row.requestBlobs = extracted.refs;
    row.blobs = extracted.blobs;
  } catch (err) {
    log.warn("exchanges", "Could not split a model exchange, keeping it inline", err);
  }
}

const log = createLogger();

/** A hot blob costs one update an hour: the write touches it only when `last_used_at` is older. */
const REFRESH_AFTER = sql`interval '1 hour'`;

async function upsertBlobs(rows: ExchangeRow[]): Promise<void> {
  for (const row of rows) prepareRow(row);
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
  const dedupe = Boolean(call.agentId) && call.dedupe !== false;
  for (const ex of exchanges) {
    // The raw request goes in as it is: splitting it happens in the queue's write, off the call path.
    queue.push({
      aiLogId,
      messageId: call.messageId ?? null,
      conversationId: call.conversationId ?? null,
      agentId: call.agentId ?? null,
      stepIndex: ex.stepIndex,
      attempt: ex.attempt,
      status: ex.status,
      // A tool's own `ctx.ai` call may carry a secret put into its arguments:
      // this runs inside that call, so it goes back to the placeholder.
      request: redactDeep(ex.request ?? null),
      requestBlobs: null,
      response: redactDeep(ex.response ?? null),
      ...(dedupe ? { extraction: { system: call.system } } : {}),
    });
  }
}
