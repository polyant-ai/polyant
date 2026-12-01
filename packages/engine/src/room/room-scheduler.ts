// SPDX-License-Identifier: AGPL-3.0-or-later

import { listEnabledRooms, type RoomConfig } from "./room.store.js";
import {
  countPendingByInstance,
  queueHumanMessage,
  requeueEventsWithoutLiveLease,
  roomLeaseKey,
  MAX_ROOM_EVENT_ATTEMPTS,
  type ExhaustedEvent,
} from "../webhooks/webhook-backlog.store.js";
import { appendDailyLog, compactActivityLog } from "./activity-log.store.js";
import { executeRoomCycle } from "./room-engine.js";
import { resolveInstanceSlug } from "../instances/resolve-instance-id.js";
import { runAnalyticsCleanup } from "../analytics/cleanup.js";
import { deleteEndedSlugQuarantines } from "../instances/slug-quarantine.js";
import { db } from "../database/client.js";
import { type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { withLease } from "../background/work-lease.js";
import { trackBackgroundTurn } from "../channels/background-turns.js";
import { RoomBacklogFullError, RoomHandOffError } from "./room-errors.js";
import {
  admitOrThrow,
  runWithoutTurnAuthority,
  type TurnAuthority,
} from "../channels/turn-authority.js";
import { createLogger } from "../utils/create-logger.js";

const roomLog = createLogger();

const TICK_INTERVAL_MS = 30_000;
const HOUSEKEEPING_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** One lease for the whole installation: the daily housekeeping runs once, not once per replica. */
const HOUSEKEEPING_LEASE_KEY = "housekeeping:daily";

/**
 * Report the events the requeue gave up on as a failed cycle is reported: an error
 * in the engine log, and an entry in the Room's activity log, where the panel shows it.
 */
async function reportExhaustedEvents(events: ExhaustedEvent[]): Promise<void> {
  const byInstance = new Map<InstanceUuid, string[]>();
  for (const e of events) byInstance.set(e.instanceId, [...(byInstance.get(e.instanceId) ?? []), e.id]);
  await Promise.all(
    [...byInstance].map(async ([instanceId, ids]) => {
      roomLog.error(
        "Scheduler",
        `room ${instanceId}: gave up on ${ids.length} event(s) after ${MAX_ROOM_EVENT_ATTEMPTS} attempts: ${ids.join(", ")}`,
      );
      const content = `———— ${new Date().toISOString()} | ${ids.length} event(s) | FAILED ————\n` +
        `No cycle completed these events in ${MAX_ROOM_EVENT_ATTEMPTS} attempts: ${ids.join(", ")}`;
      await appendDailyLog(instanceId, content, ids.length).catch((err) =>
        roomLog.error("Scheduler", `failed to write the given-up events to the activity log of ${instanceId}`, err),
      );
    }),
  );
}

class RoomScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Rooms whose cycle runs in this process; the room's lease keeps out every other process. */
  private running = new Set<string>();
  private started = false;

  start(): void {
    this.timer = setInterval(() => {
      this.tick().catch((err) => roomLog.error("Scheduler", "tick failed", err));
    }, TICK_INTERVAL_MS);

    this.started = true;
    roomLog.info("Scheduler", `running (tick every ${TICK_INTERVAL_MS / 1000}s)`);
  }

  private async tick(): Promise<void> {
    // Events a cycle claimed and no live lease backs any more (the cycle ended without
    // completing them, or its process died) go back to pending before anything is read.
    // An event that has used up its attempts is completed as failed instead.
    const { requeued, exhausted } = await requeueEventsWithoutLiveLease();
    if (requeued > 0) {
      roomLog.info("Scheduler", `requeued ${requeued} event(s) left by a cycle that no longer holds its room`);
    }
    if (exhausted.length > 0) await reportExhaustedEvents(exhausted);

    const [rooms, pendingCounts] = await Promise.all([
      listEnabledRooms(),
      countPendingByInstance(),
    ]);
    for (const room of rooms) {
      if (this.running.has(room.instanceId)) continue;
      if ((pendingCounts.get(room.instanceId) ?? 0) === 0) continue;

      // Acquire the lock synchronously before yielding to the event loop,
      // preventing a second tick from picking up the same room while this
      // processRoom call is suspended at its first await.
      this.running.add(room.instanceId);
      this.processRoom(room).catch((err) =>
        roomLog.error("Scheduler", `error processing room ${room.instanceId}`, err),
      );
    }

    this.housekeeping(rooms).catch((err) => roomLog.error("Scheduler", "daily housekeeping failed", err));
  }

  /** Daily housekeeping: compact activity logs, purge expired analytics rows and ended slug quarantines. */
  private async housekeeping(rooms: RoomConfig[]): Promise<void> {
    await withLease(HOUSEKEEPING_LEASE_KEY, { everyMs: HOUSEKEEPING_INTERVAL_MS }, async (_owner, signal) => {
      // A lost lease stops both between statements: another process may be running them.
      const compactions = rooms.map((room) =>
        compactActivityLog(room.instanceId, signal).catch((err) =>
          roomLog.error("Scheduler", `compaction error ${room.instanceId}`, err),
        ),
      );

      // Retention for every traffic-driven table: ai_logs, pipeline_traces,
      // tool_audit_logs, hook_executions, scheduled_task_runs and the COMPLETED
      // half of event_backlog. The window is the installation's own policy,
      // resolved per run — once a day, so the read costs nothing and an
      // administrator who shortens it does not wait for a restart.
      const cleanup = resolvePlatformSettings()
        .then(({ analyticsRetentionDays }) => runAnalyticsCleanup(analyticsRetentionDays, signal))
        .then((result) => {
          roomLog.info(
            "Scheduler",
            `retention cleanup (older than ${result.cutoff.toISOString()}): ` +
              `${result.aiLogsDeleted} ai_logs, ${result.pipelineTracesDeleted} pipeline_traces, ` +
              `${result.toolAuditLogsDeleted} tool_audit_logs, ${result.hookExecutionsDeleted} hook_executions, ` +
              `${result.scheduledTaskRunsDeleted} scheduled_task_runs, ${result.eventBacklogDeleted} event_backlog, ` +
              `${result.webhookDeliveriesDeleted} webhook_deliveries, ${result.inboundDeliveriesDeleted} inbound_deliveries, ` +
              `${result.modelExchangesDeleted} model_exchanges`,
          );
        })
        .catch((err) => roomLog.error("Scheduler", "analytics cleanup failed", err));

      const quarantines = deleteEndedSlugQuarantines(db)
        .catch((err) => roomLog.error("Scheduler", "ended slug quarantine cleanup failed", err));

      await Promise.all([...compactions, cleanup, quarantines]);
    });
  }

  /**
   * Run one cycle of `room` while holding its lease, so no other process runs one at
   * the same time. Returns false when another process holds it.
   */
  private async cycle(room: RoomConfig, instanceSlug: InstanceSlug): Promise<boolean> {
    // Shutdown waits for it within its grace period, like an acknowledged channel turn.
    const cycle = withLease(roomLeaseKey(room.instanceId), {}, (owner, signal) =>
      executeRoomCycle(room, instanceSlug, owner, signal),
    );
    trackBackgroundTurn(cycle);
    return cycle;
  }

  private async processRoom(room: RoomConfig): Promise<void> {
    try {
      const slug = await resolveInstanceSlug(room.instanceId);
      if (!slug) return;

      await this.cycle(room, slug);
    } finally {
      this.running.delete(room.instanceId);
    }
  }

  /**
   * A message from the Room's contact: queue it for the Room, then run a cycle now
   * unless one is already running here or elsewhere, in which case the next tick
   * takes it.
   *
   * Queuing it is an action taken on the message, as a tool call is: `toolGate` is
   * the inbound channel's veto, asked first. A run the channel has already cancelled
   * queues nothing (the run that replaces it carries this text), and one that queues
   * is no longer cancelled, so a burst of fragments reaches the Room once. Then the
   * turn's `authority` admits the hand-off (`room`); a refusal ends the turn
   * (`AuthorityLostError`) and queues nothing.
   *
   * The hand-off either happens or the caller learns it did not: a full backlog
   * throws `RoomBacklogFullError`, a failure to queue `RoomHandOffError`. With a
   * `dedupeKey` (the deliveries the run answers) the message is queued once,
   * however many times a replayed run hands it over. The
   * cycle that follows is the Room's own work: it runs outside the turn's
   * authority, and its failures are logged, not thrown.
   */
  async triggerImmediate(
    room: RoomConfig,
    instanceSlug: InstanceSlug,
    humanMessage: string,
    toolGate?: (name: string) => boolean,
    authority?: TurnAuthority,
    dedupeKey?: string,
  ): Promise<void> {
    if (toolGate && !toolGate("room")) return;
    await admitOrThrow(authority, "room");
    let queued: string | null;
    try {
      queued = await queueHumanMessage(room.instanceId, humanMessage, ...(dedupeKey ? [dedupeKey] : []));
    } catch (err) {
      roomLog.error("Scheduler", `queuing a human message failed for ${instanceSlug}`, err);
      throw new RoomHandOffError(instanceSlug, err);
    }
    if (!queued) {
      roomLog.warn("Scheduler", `room for ${instanceSlug} has a full backlog, dropping human message`);
      throw new RoomBacklogFullError(instanceSlug);
    }
    try {
      if (this.running.has(room.instanceId)) return;
      this.running.add(room.instanceId);
      try {
        await runWithoutTurnAuthority(() => this.cycle(room, instanceSlug));
      } finally {
        this.running.delete(room.instanceId);
      }
    } catch (err) {
      // Catch and log so the unhandled rejection cannot propagate to the webhook handler.
      // If the caller receives an error it may retry, causing double execution.
      roomLog.error("Scheduler", `triggerImmediate failed for ${instanceSlug}`, err);
    }
  }

  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
    roomLog.info("Scheduler", "shut down");
  }

  get isRunning(): boolean {
    return this.started;
  }
}

export const roomScheduler = new RoomScheduler();

export { RoomBacklogFullError, RoomHandOffError } from "./room-errors.js";
