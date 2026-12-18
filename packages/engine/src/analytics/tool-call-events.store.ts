// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";
import { db } from "../database/client.js";
import { ensurePartitionsSerialized } from "./partitions.js";
import { toolCallsFromStepsSql } from "./tool-calls-from-steps.js";

/**
 * Fills `tool_call_events` from the tool calls persisted in assistant messages.
 * Idempotent: a call's key is (message, call index, called_at), all derived from
 * the stored message, so a second pass inserts nothing.
 *
 * Deleting a conversation removes its events, renaming it moves them, deleting an
 * agent removes the agent's (`ConversationStore.changeConversationLinks`,
 * `deleteInstance`).
 *
 * Race with deletion: the insert must not leave rows for a conversation deleted
 * at the same time. Each pass first takes `FOR KEY SHARE` on the conversation
 * rows its messages belong to and returns their ids, then reads the live
 * messages in a second statement restricted to those conversations (the two
 * statements take separate snapshots, so without the restriction the insert could
 * see a message of a conversation the first one did not lock, which a concurrent
 * delete then removes, leaving orphan events). Delete and rename take the conversation row `FOR UPDATE` (a delete,
 * or an update of the unique `conversation_id`, is a key change), which conflicts
 * with `FOR KEY SHARE`: either the delete commits first, and the insert's
 * statement, which starts after the lock, no longer finds the conversation or its
 * messages; or the insert commits first, and the delete, which waits for the lock,
 * removes the events too. `FOR KEY SHARE` and not `FOR SHARE`: appending messages
 * updates the row without touching its key and need not wait for a recording.
 * (`FOR SHARE` cannot go on the insert itself: the extraction uses a window
 * function.) Locks are taken in conversation id order.
 *
 * Partitions: the insert runs first; when it is refused for a month without a
 * partition (SQLSTATE 23514) the months the extraction spans are created and the
 * pass is retried once. The happy path pays no DDL.
 */

const ID_CHUNK = 1000;
const NO_PARTITION = "23514";

/** The SQLSTATE of a database error; Drizzle wraps the driver's error, so it sits on `cause`. */
export function sqlState(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === "string" ? code : undefined;
}

async function attempt(messageWhere: SQL): Promise<number> {
  return db.transaction(async (tx) => {
    const locked = (await tx.execute(sql`
      SELECT lc.id FROM conversations lc
      WHERE lc.id IN (
        SELECT c.id
        FROM conversation_messages cm
        JOIN conversations c ON c.conversation_id = cm.conversation_id
        WHERE cm.role = 'assistant' AND ${messageWhere}
      )
      ORDER BY lc.id
      FOR KEY SHARE OF lc
    `)) as unknown as Array<{ id: string }>;
    if (locked.length === 0) return 0;
    const ids = sql.join(locked.map((r) => sql`${r.id}::uuid`), sql`, `);
    const inserted = await tx.execute(sql`
      INSERT INTO tool_call_events (agent_id, conversation_id, message_id, call_index, tool, outcome, duration_ms, called_at)
      ${toolCallsFromStepsSql(sql`${messageWhere} AND c.id IN (${ids})`)}
      ON CONFLICT DO NOTHING
    `);
    return (inserted as unknown as { count: number }).count;
  });
}

async function ensureSpannedPartitions(messageWhere: SQL): Promise<void> {
  const [span] = (await db.execute(sql`
    SELECT min(called_at) AS first, max(called_at) AS last FROM (${toolCallsFromStepsSql(messageWhere)}) e
  `)) as unknown as Array<{ first: Date | string | null; last: Date | string | null }>;
  if (!span?.first || !span.last) return;
  await ensurePartitionsSerialized(["tool_call_events"], new Date(span.first), new Date(span.last));
}

async function record(messageWhere: SQL): Promise<number> {
  try {
    return await attempt(messageWhere);
  } catch (err) {
    if (sqlState(err) !== NO_PARTITION) throw err;
    await ensureSpannedPartitions(messageWhere);
    return attempt(messageWhere);
  }
}

/** Record the tool calls of these assistant messages. Returns the rows inserted. */
export async function recordToolCallEvents(messageIds: readonly string[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < messageIds.length; i += ID_CHUNK) {
    const ids = sql.join(messageIds.slice(i, i + ID_CHUNK).map((id) => sql`${id}::uuid`), sql`, `);
    inserted += await record(sql`cm.id IN (${ids})`);
  }
  return inserted;
}

/** Record the tool calls of every assistant message created at or after `since`. Returns the rows inserted. */
export async function recordToolCallEventsSince(since: Date): Promise<number> {
  return record(sql`cm.created_at >= ${since.toISOString()}::timestamptz`);
}

/**
 * Record the tool calls of every assistant message created in `[from, to)`. Returns the rows inserted.
 * The backfill records one UTC day at a time with it.
 */
export async function recordToolCallEventsBetween(from: Date, to: Date): Promise<number> {
  return record(
    sql`cm.created_at >= ${from.toISOString()}::timestamptz AND cm.created_at < ${to.toISOString()}::timestamptz`,
  );
}
