// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, sql, desc, inArray } from "drizzle-orm";
import { db } from "../database/client.js";
import { eventBacklog } from "./webhooks.schema.js";
import { WORK_LEASE_TTL_MS } from "../background/work-lease.js";
import { asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

export const BACKLOG_STATUS = {
  PENDING: "pending",
  PROCESSING: "processing",
  COMPLETED: "completed",
} as const;

export interface BacklogEvent {
  id: string;
  instanceId: InstanceUuid;
  /** Null for a message from the Room's contact (see `queueHumanMessage`). */
  eventDefinitionId: string | null;
  rawPayload: Record<string, unknown>;
  matchedAt: Date | null;
  status: string;
  completedAt: Date | null;
  reactNotes: string | null;
  createdAt: Date | null;
  /** How many cycles have claimed the event, this one included. */
  attempts: number;
}

const BACKLOG_CAP = 100;

/**
 * How many cycles may claim an event before it is given up. Each claim costs a
 * model call, so an event whose cycle keeps failing after its model call is not
 * retried every tick: the requeue completes it as failed instead.
 */
export const MAX_ROOM_EVENT_ATTEMPTS = 3;

/** The note a given-up event is completed with; the panel's backlog shows it. */
export const EXHAUSTED_EVENT_NOTE =
  `FAILED: no cycle completed this event in ${MAX_ROOM_EVENT_ATTEMPTS} attempts`;

/**
 * Atomically insert an event only if the pending backlog is below the cap.
 * Returns the event ID if inserted, or null if the cap was reached.
 */
export async function insertEvent(
  instanceId: InstanceUuid,
  eventDefinitionId: string | null,
  rawPayload: Record<string, unknown>,
  dedupeKey?: string,
): Promise<string | null> {
  if (!dedupeKey) {
    const rows = await db.execute<{ id: string }>(sql`
      INSERT INTO event_backlog (instance_id, event_definition_id, raw_payload)
      SELECT ${instanceId}, ${eventDefinitionId}, ${JSON.stringify(rawPayload)}::jsonb
      WHERE (
        SELECT count(*) FROM event_backlog
        WHERE instance_id = ${instanceId} AND status = 'pending'
      ) < ${BACKLOG_CAP}
      RETURNING id
    `);
    return rows.length > 0 ? rows[0].id : null;
  }
  // Keyed: when the insert adds nothing, an event already queued under the key
  // (by an earlier hand-off, or a concurrent one) is the answer; none means the
  // cap was reached.
  const rows = await db.execute<{ id: string }>(sql`
    INSERT INTO event_backlog (instance_id, event_definition_id, raw_payload, dedupe_key)
    SELECT ${instanceId}, ${eventDefinitionId}, ${JSON.stringify(rawPayload)}::jsonb, ${dedupeKey}
    WHERE (
      SELECT count(*) FROM event_backlog
      WHERE instance_id = ${instanceId} AND status = 'pending'
    ) < ${BACKLOG_CAP}
    ON CONFLICT (instance_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id
  `);
  if (rows.length > 0) return rows[0].id;
  const existing = await db.execute<{ id: string }>(sql`
    SELECT id FROM event_backlog WHERE instance_id = ${instanceId} AND dedupe_key = ${dedupeKey}
  `);
  return existing.length > 0 ? existing[0].id : null;
}

/**
 * Queue a message from the Room's contact for the Room's next cycle, as an event
 * with no definition. A message that arrives while a cycle runs waits for the next
 * one instead of being dropped, and survives a restart like any other event.
 * With `dedupeKey`, a message already queued under it is not queued again: its
 * id is returned.
 */
export function queueHumanMessage(instanceId: InstanceUuid, text: string, dedupeKey?: string): Promise<string | null> {
  return insertEvent(instanceId, null, { text }, dedupeKey);
}

/** The work-lease key a Room's cycle holds; the events it claims carry the lease's owner. */
const ROOM_LEASE_PREFIX = "room:";
export function roomLeaseKey(instanceId: InstanceUuid): string {
  return `${ROOM_LEASE_PREFIX}${instanceId}`;
}

/**
 * Atomically list all pending events and transition them to PROCESSING in a single
 * transaction with FOR UPDATE row locks, naming `owner` (the Room's lease owner) as
 * their claimant.  The atomic list+mark replaces the old separate
 * listPendingEvents() + markEventsProcessing() pair which had a TOCTOU window
 * between SELECT and UPDATE. Each claim counts an attempt.
 */
export async function listAndMarkPendingEventsProcessing(instanceId: InstanceUuid, owner: string): Promise<BacklogEvent[]> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(eventBacklog)
      .where(and(eq(eventBacklog.instanceId, instanceId), eq(eventBacklog.status, BACKLOG_STATUS.PENDING)))
      .orderBy(eventBacklog.createdAt)
      .for("update");
    const events = rows.map((r) => ({ ...r, instanceId: asInstanceUuid(r.instanceId), attempts: r.attempts + 1 })) as BacklogEvent[];

    if (events.length > 0) {
      const ids = events.map((e) => e.id);
      await tx
        .update(eventBacklog)
        .set({
          status: BACKLOG_STATUS.PROCESSING,
          claimedBy: owner,
          claimedAt: sql`now()`,
          attempts: sql`${eventBacklog.attempts} + 1`,
        })
        .where(inArray(eventBacklog.id, ids));
    }

    return events;
  });
}

export async function countPendingEvents(instanceId: InstanceUuid): Promise<number> {
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(eventBacklog)
    .where(and(eq(eventBacklog.instanceId, instanceId), eq(eventBacklog.status, BACKLOG_STATUS.PENDING)));
  return rows[0].count;
}

export async function markEventsCompleted(
  eventIds: string[],
  notes?: string,
  instanceId?: InstanceUuid,
  owner?: string,
): Promise<void> {
  // Only update events that are still in PROCESSING status.
  // Events already marked COMPLETED by the mark_events_completed harness tool during the LLM
  // call must not be overwritten — that would clobber the tool's resolution notes.
  const conditions = [inArray(eventBacklog.id, eventIds), eq(eventBacklog.status, BACKLOG_STATUS.PROCESSING)];
  if (instanceId) conditions.push(eq(eventBacklog.instanceId, instanceId));
  // A cycle completes only what it claimed: once its lease expired and the events went
  // back to pending, another cycle owns them.
  if (owner) conditions.push(eq(eventBacklog.claimedBy, owner));

  const updated = await db
    .update(eventBacklog)
    .set({
      status: BACKLOG_STATUS.COMPLETED,
      completedAt: new Date(),
      reactNotes: notes ?? null,
    })
    .where(and(...conditions))
    .returning({ id: eventBacklog.id });

  if (eventIds.length > 0 && updated.length < eventIds.length) {
    log.debug(
      "webhook-backlog",
      `markEventsCompleted: ${updated.length}/${eventIds.length} rows updated ` +
      `(remaining were already COMPLETED by the harness tool)`,
    );
  }
}

/** An event the requeue gave up on, for the caller to report. */
export interface ExhaustedEvent {
  id: string;
  instanceId: InstanceUuid;
}

/**
 * Put back to pending every event in PROCESSING whose claimant holds no live Room
 * lease: its cycle ended without completing it, or its process is gone. Runs on
 * every tick of every replica; an event a live cycle holds is never touched, so a
 * replica starting during a deploy does not hand another replica's work to a
 * second cycle.
 *
 * An event already claimed `MAX_ROOM_EVENT_ATTEMPTS` times is completed with
 * `EXHAUSTED_EVENT_NOTE` instead, and returned in `exhausted` so the caller
 * reports it.
 *
 * A process of the previous release claims events without an owner or a lease, so
 * whether its cycle is still running cannot be told. Such an event is stamped the
 * first time a tick sees it and put back only once it has waited a lease's
 * lifetime, which a cycle does not outlast.
 */
export async function requeueEventsWithoutLiveLease(): Promise<{ requeued: number; exhausted: ExhaustedEvent[] }> {
  await db.execute(sql`
    UPDATE event_backlog SET claimed_at = now()
    WHERE status = ${BACKLOG_STATUS.PROCESSING} AND claimed_by IS NULL AND claimed_at IS NULL
  `);
  // One statement, so one snapshot. `leases` locks the Room leases of the claimed
  // events FOR SHARE and judges each on the clock of the moment it is locked; a lease
  // whose row is locked elsewhere (a renewal in flight) is skipped, and so are the
  // events of its Room this tick: they are decided at the next one.
  const rows = await db.execute<{ id: string; instance_id: string; exhausted: boolean }>(sql`
    WITH leases AS (
      SELECT l.key, l.owner, l.expires_at > clock_timestamp() AS live
      FROM work_leases l
      WHERE l.key IN (
        SELECT DISTINCT ${ROOM_LEASE_PREFIX} || b.instance_id::text FROM event_backlog b
        WHERE b.status = ${BACKLOG_STATUS.PROCESSING} AND b.claimed_by IS NOT NULL)
      FOR SHARE OF l SKIP LOCKED
    )
    UPDATE event_backlog e SET
      status = CASE WHEN e.attempts >= ${MAX_ROOM_EVENT_ATTEMPTS}
        THEN ${BACKLOG_STATUS.COMPLETED} ELSE ${BACKLOG_STATUS.PENDING} END,
      completed_at = CASE WHEN e.attempts >= ${MAX_ROOM_EVENT_ATTEMPTS} THEN now() ELSE e.completed_at END,
      react_notes = CASE WHEN e.attempts >= ${MAX_ROOM_EVENT_ATTEMPTS}
        THEN ${EXHAUSTED_EVENT_NOTE} ELSE e.react_notes END,
      claimed_by = NULL,
      claimed_at = NULL
    WHERE e.status = ${BACKLOG_STATUS.PROCESSING}
      AND CASE WHEN e.claimed_by IS NULL
        THEN e.claimed_at < now() - make_interval(secs => ${WORK_LEASE_TTL_MS / 1000})
        ELSE NOT EXISTS (
          SELECT 1 FROM leases l
          WHERE l.key = ${ROOM_LEASE_PREFIX} || e.instance_id::text AND l.owner = e.claimed_by AND l.live
        )
        -- A lease row this statement could not lock is being written: skip its Room.
        AND NOT EXISTS (
          SELECT 1 FROM work_leases w
          WHERE w.key = ${ROOM_LEASE_PREFIX} || e.instance_id::text
            AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.key = w.key)
        )
      END
    RETURNING e.id, e.instance_id, e.status = ${BACKLOG_STATUS.COMPLETED} AS exhausted
  `);
  const exhausted = rows
    .filter((r) => r.exhausted)
    .map((r) => ({ id: r.id, instanceId: asInstanceUuid(r.instance_id) }));
  return { requeued: rows.length - exhausted.length, exhausted };
}

export async function countPendingByInstance(): Promise<Map<InstanceUuid, number>> {
  const rows = await db
    .select({ instanceId: eventBacklog.instanceId, count: sql<number>`count(*)::int` })
    .from(eventBacklog)
    .where(eq(eventBacklog.status, BACKLOG_STATUS.PENDING))
    .groupBy(eventBacklog.instanceId);
  return new Map(rows.map((r) => [asInstanceUuid(r.instanceId), r.count]));
}

export async function listBacklog(
  instanceId: InstanceUuid,
  opts: { status?: string; limit?: number; offset?: number },
): Promise<{ events: BacklogEvent[]; total: number }> {
  const conditions = [eq(eventBacklog.instanceId, instanceId)];
  if (opts.status) conditions.push(eq(eventBacklog.status, opts.status));

  const [events, countResult] = await Promise.all([
    db
      .select()
      .from(eventBacklog)
      .where(and(...conditions))
      .orderBy(desc(eventBacklog.createdAt))
      .limit(opts.limit ?? 50)
      .offset(opts.offset ?? 0),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(eventBacklog)
      .where(and(...conditions)),
  ]);

  return { events: (events as Array<typeof events[number]>).map((r) => ({ ...r, instanceId: asInstanceUuid(r.instanceId) })) as BacklogEvent[], total: countResult[0].count };
}
