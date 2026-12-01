// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and, desc, sql } from "drizzle-orm";
import { db, type DbExecutor } from "../database/client.js";
import { contactOptouts } from "./optout.schema.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { asInstanceSlug, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { TtlCache } from "../utils/ttl-cache.js";
import type { OptoutStatus } from "./optout.types.js";
import { sharedCache, type SharedCache } from "../database/cache-invalidation.js";

type StatusLoader = (
  instanceSlug: string,
  channelType: string,
  channelId: string,
) => Promise<OptoutStatus>;

/**
 * Hot-path status cache keyed by `${slug}:${channel}:${id}`. Checked on every
 * inbound message and every proactive outbound send. Short TTL + explicit
 * invalidation on write. The loader seam keeps it unit-testable without a DB.
 * With `shared`, a load that an invalidation overtook is not stored.
 */
export class OptoutStatusCache {
  private readonly cache = new TtlCache<string, OptoutStatus>({ maxSize: 5000, ttlMs: 30_000 });
  constructor(
    private readonly loader: StatusLoader,
    private readonly shared?: Pick<SharedCache, "load">,
  ) {}

  private key(slug: string, channelType: string, channelId: string): string {
    return `${slug}:${channelType}:${channelId}`;
  }

  async get(slug: string, channelType: string, channelId: string): Promise<OptoutStatus> {
    const k = this.key(slug, channelType, channelId);
    const cached = this.cache.get(k);
    if (cached !== undefined) return cached;
    const read = () => this.loader(slug, channelType, channelId);
    if (!this.shared) {
      const status = await read();
      this.cache.set(k, status);
      return status;
    }
    return this.shared.load(k, read, (status) => this.cache.set(k, status));
  }

  invalidate(slug: string, channelType: string, channelId: string): void {
    this.cache.delete(this.key(slug, channelType, channelId));
  }

  dropAll(): void {
    this.cache.clear();
  }

}

/** DB loader: a contact with no row is subscribed (opted_in). */
async function loadStatusFromDb(
  instanceSlug: string,
  channelType: string,
  channelId: string,
): Promise<OptoutStatus> {
  const instanceId = await resolveInstanceId(asInstanceSlug(instanceSlug));
  if (!instanceId) return "opted_in";
  const rows = await db
    .select({ status: contactOptouts.status })
    .from(contactOptouts)
    .where(
      and(
        eq(contactOptouts.instanceId, instanceId),
        eq(contactOptouts.channelType, channelType),
        eq(contactOptouts.channelId, channelId),
      ),
    )
    .limit(1);
  return (rows[0]?.status as OptoutStatus) ?? "opted_in";
}

// An opt-out is compliance: a proactive send from another process must not use the status it read before.
// The key holds the contact's channel id (a phone number, an address), which must not travel in a
// Postgres notification, so a change drops the whole cache everywhere: opt-out changes are rare.
const sharedStatus = sharedCache("contact-optout", { drop: () => statusCache.dropAll(), dropAll: () => statusCache.dropAll() });
const statusCache = new OptoutStatusCache(loadStatusFromDb, sharedStatus);

/** Resolve the current opt-out status for a contact (cached). */
export async function getOptoutStatus(
  instanceSlug: InstanceSlug,
  channelType: string,
  channelId: string,
): Promise<OptoutStatus> {
  return statusCache.get(instanceSlug, channelType, channelId);
}

/** Upsert the status for a contact and invalidate the cache. */
export async function setOptoutStatus(args: {
  instanceId: InstanceUuid;
  instanceSlug: InstanceSlug;
  channelType: string;
  channelId: string;
  status: OptoutStatus;
  source: "user" | "admin";
}, executor: DbExecutor = db): Promise<void> {
  await executor
    .insert(contactOptouts)
    .values({
      instanceId: args.instanceId,
      channelType: args.channelType,
      channelId: args.channelId,
      status: args.status,
      source: args.source,
    })
    .onConflictDoUpdate({
      target: [contactOptouts.instanceId, contactOptouts.channelType, contactOptouts.channelId],
      set: { status: args.status, source: args.source, updatedAt: sql`now()` },
    });
  // Inside a caller's transaction the caller drops the caches once it commits
  // (`forgetOptoutStatuses`): dropped now, a read could cache the old status again.
  if (executor === db) sharedStatus.invalidateAll();
}

/** A contact's opt-out row as the database has it now: its status and its version. */
export interface OptoutRowVersion {
  status: OptoutStatus;
  /** `updated_at` as Postgres prints it (microseconds kept); null when there is no row. */
  version: string | null;
}

/** Read the contact's row, uncached, with its version (`setOptoutStatusIfUnchanged`). */
export async function readOptoutRow(
  instanceId: InstanceUuid,
  channelType: string,
  channelId: string,
  executor: DbExecutor = db,
): Promise<OptoutRowVersion> {
  const [row] = await executor.execute<{ status: string; version: string }>(sql`
    SELECT status, updated_at::text AS version FROM contact_optouts
    WHERE instance_id = ${instanceId} AND channel_type = ${channelType} AND channel_id = ${channelId}`);
  return row ? { status: row.status as OptoutStatus, version: row.version } : { status: "opted_in", version: null };
}

/**
 * Write the contact's status only while the row is still at `seenVersion` (null:
 * there is still no row). False, writing nothing, when someone wrote it since:
 * a later transition wins over one decided on what was read before it. Inside a
 * caller's transaction the caller drops the caches once it commits.
 */
export async function setOptoutStatusIfUnchanged(
  args: { instanceId: InstanceUuid; channelType: string; channelId: string; status: OptoutStatus; source: "user" | "admin" },
  seenVersion: string | null,
  executor: DbExecutor = db,
): Promise<boolean> {
  const rows = seenVersion === null
    ? await executor.execute(sql`
        INSERT INTO contact_optouts (instance_id, channel_type, channel_id, status, source)
        VALUES (${args.instanceId}, ${args.channelType}, ${args.channelId}, ${args.status}, ${args.source})
        ON CONFLICT (instance_id, channel_type, channel_id) DO NOTHING
        RETURNING id`)
    : await executor.execute(sql`
        UPDATE contact_optouts SET status = ${args.status}, source = ${args.source}, updated_at = clock_timestamp()
        WHERE instance_id = ${args.instanceId} AND channel_type = ${args.channelType} AND channel_id = ${args.channelId}
          AND updated_at::text = ${seenVersion}
        RETURNING id`);
  if (rows.length > 0 && executor === db) sharedStatus.invalidateAll();
  return rows.length > 0;
}

/** Drop every process's cached statuses: after a transaction that changed one committed. */
export function forgetOptoutStatuses(): void {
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
