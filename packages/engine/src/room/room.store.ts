// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { instanceRoom } from "./room.schema.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { asInstanceUuid, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { sharedCache } from "../database/cache-invalidation.js";
import { TtlCache } from "../utils/ttl-cache.js";

export interface RoomConfig {
  id: string;
  instanceId: InstanceUuid;
  enabled: boolean;
  prompt: string;
  outboundChannel: string | null;
  outboundTarget: string | null;
  conversationId: string | null;
}

export async function getRoomBySlug(slug: InstanceSlug): Promise<RoomConfig | null> {
  const instanceId = await resolveInstanceId(slug);
  if (!instanceId) return null;
  return getRoomByInstanceId(instanceId);
}

/**
 * The Room of each agent as the inbound path last read it, by agent slug: every
 * incoming message asks whether it answers a Room, and two reads per message
 * were the cost before. A save or delete drops the whole cache wherever it is
 * kept (the writes know the agent's id, the cache its slug; they are rare), so a
 * Room switched off or retargeted stops intercepting at once. The TTL is the net
 * for a signal that never arrives.
 */
const roomBySlug = new TtlCache<string, RoomConfig | null>({ maxSize: 500, ttlMs: 30_000 });
const sharedRooms = sharedCache("instance-room", {
  drop: (slug) => roomBySlug.delete(slug),
  dropAll: () => roomBySlug.clear(),
});

/** {@link getRoomBySlug} through the cache above. */
export async function getCachedRoomBySlug(slug: InstanceSlug): Promise<RoomConfig | null> {
  if (roomBySlug.has(slug)) return roomBySlug.get(slug)!;
  const room = await getRoomBySlug(slug);
  roomBySlug.set(slug, room);
  return room;
}

/** Drop an agent's cached Room: for a write inside someone else's transaction, called after it commits. */
export function invalidateRoom(slug: InstanceSlug): void {
  sharedRooms.invalidate(slug);
}

export async function getRoomByInstanceId(instanceId: InstanceUuid): Promise<RoomConfig | null> {
  const rows = await db
    .select()
    .from(instanceRoom)
    .where(eq(instanceRoom.instanceId, instanceId))
    .limit(1);

  if (!rows[0]) return null;
  return { ...rows[0], instanceId: asInstanceUuid(rows[0].instanceId) } as RoomConfig;
}

export async function upsertRoom(
  instanceId: InstanceUuid,
  data: {
    enabled?: boolean;
    prompt?: string;
    outboundChannel?: string | null;
    outboundTarget?: string | null;
  },
): Promise<void> {
  await db
    .insert(instanceRoom)
    .values({
      instanceId,
      enabled: data.enabled ?? false,
      prompt: data.prompt ?? "",
      outboundChannel: data.outboundChannel ?? null,
      outboundTarget: data.outboundTarget ?? null,
    })
    .onConflictDoUpdate({
      target: [instanceRoom.instanceId],
      set: {
        ...data,
        updatedAt: new Date(),
      },
    });
  sharedRooms.invalidateAll();
}

export async function deleteRoom(instanceId: InstanceUuid): Promise<void> {
  await db.delete(instanceRoom).where(eq(instanceRoom.instanceId, instanceId));
  sharedRooms.invalidateAll();
}

export async function setRoomConversationId(instanceId: InstanceUuid, conversationId: string): Promise<void> {
  await db
    .update(instanceRoom)
    .set({ conversationId, updatedAt: new Date() })
    .where(eq(instanceRoom.instanceId, instanceId));
}

export async function listEnabledRooms(): Promise<RoomConfig[]> {
  const rows = await db
    .select()
    .from(instanceRoom)
    .where(eq(instanceRoom.enabled, true));
  return rows.map((r) => ({ ...r, instanceId: asInstanceUuid(r.instanceId) })) as RoomConfig[];
}
