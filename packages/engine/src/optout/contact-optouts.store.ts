// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and, desc, ne, sql, type SQL } from "drizzle-orm";
import { db } from "../database/client.js";
import { contactOptouts } from "./optout.schema.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { asInstanceSlug, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { TtlCache } from "../utils/ttl-cache.js";
import type { OptoutStatus } from "./optout.types.js";
import { sharedCache } from "../database/cache-invalidation.js";
import { contactKey, DIGITS_ONLY, WHATSAPP_PREFIX, WHATSAPP_SEPARATORS } from "./contact-key.js";

type StatusLoader = (
  instanceSlug: string,
  channelType: string,
  channelId: string,
) => Promise<OptoutStatus>;

/**
 * Hot-path status cache keyed by `${slug}:${channel}:${id}`. Checked on every
 * inbound message and every proactive outbound send. Short TTL + explicit
 * invalidation on write. The loader seam keeps it unit-testable without a DB.
 */
export class OptoutStatusCache {
  private readonly cache = new TtlCache<string, OptoutStatus>({ maxSize: 5000, ttlMs: 30_000 });
  constructor(private readonly loader: StatusLoader) {}

  private key(slug: string, channelType: string, channelId: string): string {
    return `${slug}:${channelType}:${channelId}`;
  }

  async get(slug: string, channelType: string, channelId: string): Promise<OptoutStatus> {
    const k = this.key(slug, channelType, channelId);
    const cached = this.cache.get(k);
    if (cached !== undefined) return cached;
    const status = await this.loader(slug, channelType, channelId);
    this.cache.set(k, status);
    return status;
  }

  invalidate(slug: string, channelType: string, channelId: string): void {
    this.cache.delete(this.key(slug, channelType, channelId));
  }

  dropAll(): void {
    this.cache.clear();
  }

}

/**
 * The rows of one contact, however their address was written. On WhatsApp the
 * stored id is normalised in SQL, over the rows of one agent and channel (the
 * prefix of the unique index).
 */
function contactRows(instanceId: InstanceUuid, channelType: string, key: string): SQL | undefined {
  const storedKey =
    channelType === "whatsapp"
      ? sql`regexp_replace(regexp_replace(regexp_replace(${contactOptouts.channelId}, ${WHATSAPP_PREFIX}, '', 'i'), ${WHATSAPP_SEPARATORS}, '', 'g'), ${DIGITS_ONLY}, ${"+\\1"})`
      : sql`${contactOptouts.channelId}`;
  return and(
    eq(contactOptouts.instanceId, instanceId),
    eq(contactOptouts.channelType, channelType),
    eq(storedKey, key),
  );
}

/** DB loader: a contact with no row is subscribed (opted_in). */
async function loadStatusFromDb(
  instanceSlug: string,
  channelType: string,
  key: string,
): Promise<OptoutStatus> {
  const instanceId = await resolveInstanceId(asInstanceSlug(instanceSlug));
  if (!instanceId) return "opted_in";
  const rows = await db
    .select({ status: contactOptouts.status })
    .from(contactOptouts)
    .where(contactRows(instanceId, channelType, key))
    // Rows of one contact can disagree: the latest change holds, and on a tie the opt-out.
    .orderBy(desc(contactOptouts.updatedAt), desc(contactOptouts.status))
    .limit(1);
  return (rows[0]?.status as OptoutStatus) ?? "opted_in";
}

const statusCache = new OptoutStatusCache(loadStatusFromDb);
// An opt-out is compliance: a proactive send from another caller must not use the status it read before.
// The key holds the contact's channel id (a phone number, an address), which must not travel in a
// Postgres notification, so a change drops the whole cache everywhere: opt-out changes are rare.
const sharedStatus = sharedCache("contact-optout", { drop: () => statusCache.dropAll(), dropAll: () => statusCache.dropAll() });

/** Resolve the current opt-out status for a contact (cached). */
export async function getOptoutStatus(
  instanceSlug: InstanceSlug,
  channelType: string,
  channelId: string,
): Promise<OptoutStatus> {
  return statusCache.get(instanceSlug, channelType, contactKey(channelType, channelId));
}

/** Upsert the status for a contact, leaving one row for it, and invalidate the cache. */
export async function setOptoutStatus(args: {
  instanceId: InstanceUuid;
  instanceSlug: InstanceSlug;
  channelType: string;
  channelId: string;
  status: OptoutStatus;
  source: "user" | "admin";
}): Promise<void> {
  const key = contactKey(args.channelType, args.channelId);
  await db.transaction(async (tx) => {
    // Rows under another spelling would still answer for the contact.
    await tx
      .delete(contactOptouts)
      .where(and(contactRows(args.instanceId, args.channelType, key), ne(contactOptouts.channelId, key)));
    await tx
      .insert(contactOptouts)
      .values({
        instanceId: args.instanceId,
        channelType: args.channelType,
        channelId: key,
        status: args.status,
        source: args.source,
      })
      .onConflictDoUpdate({
        target: [contactOptouts.instanceId, contactOptouts.channelType, contactOptouts.channelId],
        set: { status: args.status, source: args.source, updatedAt: sql`now()` },
      });
  });
  sharedStatus.invalidateAll();
}

export interface OptoutContactRow {
  channelType: string;
  channelId: string;
  status: OptoutStatus;
  source: string;
  updatedAt: Date | null;
}

/** Paginated list of opt-out rows for an instance (admin UI), default opted_out only. */
export async function listOptouts(
  instanceId: InstanceUuid,
  opts: { status?: OptoutStatus; limit?: number; offset?: number } = {},
): Promise<OptoutContactRow[]> {
  const limit = Math.min(opts.limit ?? 50, 200);
  const offset = opts.offset ?? 0;
  const where = opts.status
    ? and(eq(contactOptouts.instanceId, instanceId), eq(contactOptouts.status, opts.status))
    : eq(contactOptouts.instanceId, instanceId);
  const rows = await db
    .select({
      channelType: contactOptouts.channelType,
      channelId: contactOptouts.channelId,
      status: contactOptouts.status,
      source: contactOptouts.source,
      updatedAt: contactOptouts.updatedAt,
    })
    .from(contactOptouts)
    .where(where)
    .orderBy(desc(contactOptouts.updatedAt))
    .limit(limit)
    .offset(offset);
  return rows.map((r) => ({ ...r, status: r.status as OptoutStatus }));
}
