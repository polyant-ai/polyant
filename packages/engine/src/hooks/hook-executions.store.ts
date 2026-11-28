// SPDX-License-Identifier: AGPL-3.0-or-later

import { asc, eq, sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { hookExecutions } from "./hooks.schema.js";
import { notifyConversationChanged } from "../conversations/live-updates.js";
import type { InstanceSlug } from "../instances/identifiers.js";
import type { HookActionType, HookEvent } from "./hook-types.js";

/** One hook execution outcome, as persisted for the conversation UI. */
export interface HookExecutionRow {
  id: string;
  instanceId: string;
  conversationId: string;
  hookId: string;
  event: HookEvent;
  actionType: HookActionType;
  toolName: string;
  success: boolean;
  error: string | null;
  durationMs: number;
  /** The event data the hook was given. Same exposure class as message `steps`. */
  args: Record<string, unknown> | null;
  /** What the hook returned, JSON-stringified and truncated. */
  result: string | null;
  /** When the hook started; null on rows written before the column existed. */
  startedAt: Date | null;
  /** When the row was written, after the hook ended (the write is fire-and-forget). */
  createdAt: Date;
}

export interface RecordHookExecutionInput {
  instanceId: InstanceSlug;
  conversationId: string;
  hookId: string;
  event: HookEvent;
  actionType: HookActionType;
  toolName: string;
  success: boolean;
  error?: string;
  durationMs: number;
  args?: Record<string, unknown>;
  result?: string;
  /** Set up front so a model call the hook made can point at this run (request path). */
  id?: string;
  messageId?: string;
  startedAt?: Date;
}

function toRow(r: typeof hookExecutions.$inferSelect): HookExecutionRow {
  return {
    id: r.id,
    instanceId: r.instanceId,
    conversationId: r.conversationId,
    hookId: r.hookId,
    event: r.event as HookEvent,
    actionType: r.actionType as HookActionType,
    toolName: r.toolName,
    success: r.success,
    error: r.error,
    durationMs: r.durationMs,
    args: r.args,
    result: r.result,
    startedAt: r.startedAt,
    createdAt: r.createdAt,
  };
}

/** Insert one execution record. The runner calls this fire-and-forget. */
export async function recordHookExecution(input: RecordHookExecutionInput): Promise<void> {
  await db.insert(hookExecutions).values({
    ...(input.id ? { id: input.id } : {}),
    messageId: input.messageId ?? null,
    startedAt: input.startedAt ?? null,
    instanceId: input.instanceId,
    conversationId: input.conversationId,
    hookId: input.hookId,
    event: input.event,
    actionType: input.actionType,
    toolName: input.toolName,
    success: input.success,
    error: input.error ?? null,
    durationMs: input.durationMs,
    args: input.args ?? null,
    result: input.result ?? null,
  });
  notifyConversationChanged(input.conversationId);
}

/**
 * When a run started, for ordering: the row is written after the hook ends and
 * without waiting, so its write time does not follow the order the hooks ran in.
 */
export const hookStartedAt = () =>
  sql<Date>`coalesce(${hookExecutions.startedAt}, ${hookExecutions.createdAt})`.mapWith(hookExecutions.startedAt);

/** Executions for one conversation, in the order they started (timeline order). */
export async function listHookExecutions(
  conversationId: string,
  limit = 200,
): Promise<HookExecutionRow[]> {
  const rows = await db
    .select()
    .from(hookExecutions)
    .where(eq(hookExecutions.conversationId, conversationId))
    .orderBy(asc(hookStartedAt()))
    .limit(limit);
  return rows.map(toRow);
}
