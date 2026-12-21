// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { preparedRead } from "../database/prepared-read.js";
import { contactConversationId } from "../channels/outbound-conversation.js";
import { activeTriggers } from "./active-triggers.schema.js";

/** How long a contact's reply keeps going to the conversation a trigger opened. */
export const TRIGGER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Route the contact's replies to `conversationId` for the next day. Awaited
 * before the trigger's message leaves, so the reply finds it whenever it
 * arrives, after a restart too. A newer trigger to the same contact replaces the routing.
 */
export async function registerTrigger(
  instanceId: string,
  channelType: string,
  channelId: string,
  conversationId: string,
): Promise<void> {
  const expiresAt = sql`now() + ${TRIGGER_TTL_MS} * interval '1 millisecond'`;
  await db
    .insert(activeTriggers)
    .values({ contactKey: contactConversationId(instanceId, channelType, channelId), conversationId, expiresAt })
    .onConflictDoUpdate({ target: activeTriggers.contactKey, set: { conversationId, expiresAt } });
}

/** Read on every inbound channel message: built once. */
const liveTriggerQuery = preparedRead("active_trigger", () =>
  db
    .select({ conversationId: activeTriggers.conversationId })
    .from(activeTriggers)
    .where(and(eq(activeTriggers.contactKey, sql.placeholder("contactKey")), gt(activeTriggers.expiresAt, sql`now()`)))
    .limit(1));

/** The conversation a live trigger routes the contact's reply to, or null. One primary-key read. */
export async function getActiveTrigger(
  instanceId: string,
  channelType: string,
  channelId: string,
): Promise<string | null> {
  const [row] = await liveTriggerQuery().execute({ contactKey: contactConversationId(instanceId, channelType, channelId) });
  return row?.conversationId ?? null;
}
