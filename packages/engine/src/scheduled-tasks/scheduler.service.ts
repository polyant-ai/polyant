// SPDX-License-Identifier: AGPL-3.0-or-later

import { requireAnswer, type MessageHandler } from "../channels/types.js";
import type { ScheduleConfig, ScheduledTask, TriggerType } from "./schema.js";
import * as store from "./store.js";
import * as runLog from "./run-log.store.js";
import { computeNextRun } from "./schedule-utils.js";
import { channelManager } from "../channels/channel-manager.js";
import { contactChannelId, contactConversationId } from "../channels/outbound-conversation.js";
import { conversationStore } from "../conversations/index.js";
import { emitCron } from "../activity-stream/emitters/emit-cron.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { resolveInstanceMeta } from "../activity-stream/emit-helpers.js";
import { findInstanceBySlug } from "../instances/store.js";
import { isAgentActive } from "../instances/agent-status.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { trackBackgroundTurn } from "../channels/background-turns.js";
import { keepLeaseAlive } from "../background/work-lease.js";
import { createLogger } from "../utils/create-logger.js";
import { errMsg } from "../utils/error.js";

const scheduledTaskLog = createLogger();

function scheduleLabel(schedule: ScheduleConfig): string {
  switch (schedule.type) {
    case "cron":
      return schedule.expression ?? "cron";
    case "interval":
      return `every ${schedule.everyMs ?? 0} ms`;
    case "one-shot":
      return schedule.runAt ?? "one-shot";
    default:
      return "schedule";
  }
}

/**
 * How long OpenAI, the only provider that reads `cacheConfig.singleUseMessages`,
 * is sure to keep what a run writes to its cache. A later run may find nothing
 * to read, so the write is not worth paying for.
 */
const PROMPT_CACHE_LIFETIME_MS = 30 * 60_000;

const TICK_INTERVAL_MS = 30_000; // Check for due tasks every 30s

/**
 * Runs executed in parallel per tick, and — since the counter is a field of this
 * singleton — across the whole process, every instance included.
 *
 * Sizing, for the record: with N instances each holding a daily and a weekly task on
 * hash-offset crons, the arrival rate is what matters, not N. Due tasks beyond the free
 * slots wait for a run to end, which claims again at once, so 3 covers a fleet whose crons
 * are spread over a window of hours — 30 instances over a 3-hour window average one arrival
 * per 6 minutes, twelve ticks apart. What breaks the reasoning is not fleet growth, it is
 * DURATION: three runs that never finish hold all three slots and every other instance
 * stops. That is why the reaper below exists, and why the free-slot count is reported
 * rather than inferred.
 *
 * Revisit when either holds: crons cluster into the same tick (a fleet-wide fixed time
 * instead of hash offsets), or a normal run's p95 approaches a tick.
 */
const MAX_CONCURRENT = 3;

/** Floor for a run's lease: it is renewed at a quarter of it. */
const MIN_RUN_LEASE_MS = 60_000;

/** What Run Now got: the run started, or why not. */
export type RunNowStatus = "started" | "inactive" | "running";

class SchedulerService {
  private messageHandler: MessageHandler | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /**
   * Tasks executing (or being claimed by Run Now) in this process, each with the token
   * of the run that holds the entry: a run removes the entry only while it is still its
   * own, so a run that ends late never clears another run's.
   */
  private running = new Map<string, symbol>();
  /**
   * Tasks Run Now has reserved and is still claiming, nothing executing yet. The
   * reaper leaves their row alone: it is an orphan the reservation shields from
   * recovery, and failing it would cost the task a retry the recovery would not.
   */
  private claiming = new Set<string>();
  private started = false;
  /** The last claim pass queued: passes run one at a time, so each counts the slots the one before it filled. */
  private claimPasses: Promise<unknown> = Promise.resolve();
  /** A refill is queued and has not begun: runs ending meanwhile are served by it. */
  private refillQueued = false;

  /** Wire up the message handler (call during boot) */
  initialize(messageHandler: MessageHandler): void {
    this.messageHandler = messageHandler;
  }

  /**
   * Start the tick loop. The boot does nothing else: a run left
   * behind is recovered by the tick once its lease expires, and overdue tasks are
   * served by the tick in order of how late they are.
   */
  async start(): Promise<void> {
    if (!this.messageHandler) {
      throw new Error("SchedulerService: initialize() must be called before start()");
    }

    this.timer = setInterval(() => {
      this.tick().catch((err) => scheduledTaskLog.error("SchedulerService", "tick error:", err));
    }, TICK_INTERVAL_MS);
    this.started = true;

    scheduledTaskLog.info("SchedulerService", `running (tick every ${TICK_INTERVAL_MS / 1000}s)`);
  }

  /**
   * How long a run's lease lasts: the installation's orphan grace, so a run left
   * behind by a dead process is recovered that long after its last renewal. A run
   * renews at a quarter of it, so it has a floor.
   */
  private async leaseTtlMs(): Promise<number> {
    const { schedulerOrphanGraceMs } = await resolvePlatformSettings();
    return Math.max(schedulerOrphanGraceMs, MIN_RUN_LEASE_MS);
  }

  /** Main loop: recover abandoned runs, then claim and execute due tasks */
  async tick(): Promise<void> {
    if (!this.messageHandler) return;

    // Free abandoned and overrunning rows before looking for work: a freed row can
    // become due again in this very tick, and the free-slot metric must reflect reality.
    await this.recoverInterruptedRuns();
    await this.reapOverrunningRuns();

    if (this.running.size >= MAX_CONCURRENT) {
      // Not an error, and that is the problem: no exception is thrown while every slot is
      // held, so the only signal that the loop has stopped is this line and the free-slot
      // count on /health/scheduler. Failure here is the ABSENCE of success.
      const waiting = await store.countDueTasks(new Date());
      if (waiting > 0) {
        scheduledTaskLog.warn(
          "SchedulerService",
          `all ${MAX_CONCURRENT} concurrency slots busy, ${waiting} task(s) waiting — ` +
            "none starts until a run ends",
        );
      }
      return;
    }

    await this.queueClaimPass(() => this.claimAndRun());
  }

  /**
   * A slot was freed: claim again now instead of at the next tick, so short runs are not
   * held to the free slots of one tick every 30 s. Only an ended run asks for a refill,
   * so finding nothing due leaves the next look to the tick.
   */
  private refill(): void {
    if (!this.started || this.refillQueued) return;
    this.refillQueued = true;
    this.queueClaimPass(async () => {
      this.refillQueued = false;
      return this.started ? this.claimAndRun() : [];
    }).catch((err) => scheduledTaskLog.error("SchedulerService", "refill error:", err));
  }

  /** Run a claim pass after the ones already queued, then wait for the runs it started. */
  private async queueClaimPass(claimPass: () => Promise<Promise<void>[]>): Promise<void> {
    const pass = this.claimPasses.then(claimPass);
    this.claimPasses = pass.catch(() => undefined);
    await Promise.allSettled(await pass);
  }

  /** Claim due tasks for the free slots and start them in parallel. Returns their runs, still going. */
  private async claimAndRun(): Promise<Promise<void>[]> {
    const leaseTtlMs = await this.leaseTtlMs();
    const available = MAX_CONCURRENT - this.running.size;
    if (available <= 0) return [];
    const now = new Date();
    const claimed = await store.claimDueTasks(now, available, { leaseTtlMs, skip: [...this.running.keys()] });
    return claimed.map((task) => this.runClaimed(task, now, "scheduled", leaseTtlMs));
  }

  /**
   * Claim a task on demand (Run Now) and start its run in the background. Returns once
   * the claim is decided: `started`, or why no run started, for the caller to report.
   */
  private async claimManual(task: ScheduledTask): Promise<RunNowStatus> {
    // Guard: parent instance must be active. The scheduled tick filters on it when it
    // claims; a manual run does not go through that query.
    const instance = await findInstanceBySlug(asInstanceSlug(task.instanceId));
    if (!isAgentActive(instance)) {
      scheduledTaskLog.info(
        "SchedulerService",
        `skipping task "${task.name}" (${task.id}): parent instance "${task.instanceId}" is not active (status=${instance?.status ?? "missing"})`,
      );
      return "inactive";
    }

    // In-process guard, on top of the DB lock below. The reaper can free a row whose
    // execution is still alive in THIS process (a hung HTTP call, say): without this
    // check the freed row would be picked up again and the same task would run twice
    // concurrently — one of the two deliveries being a duplicate. It is per PROCESS:
    // a reaped row can still be claimed by another holder while
    // the hung run lives on here. `max_run_ms` is the deadline a task declares, so
    // a run that overruns it accepts that duplicate. The scheduled claim skips these
    // tasks for the same reason. The check and the reservation are one synchronous
    // step, so two Run Now requests cannot both pass it before either claims.
    if (this.running.has(task.id)) {
      scheduledTaskLog.warn(
        "SchedulerService",
        `task "${task.name}" (${task.id}) is still executing in this process — skipping`,
      );
      return "running";
    }
    const reservation = Symbol(task.id);
    this.running.set(task.id, reservation);
    // Owned by this reservation alone: no other entry can be taken while it holds the task.
    this.claiming.add(task.id);

    let claim: Date | null;
    let leaseTtlMs: number;
    try {
      leaseTtlMs = await this.leaseTtlMs();
      claim = await store.markRunning(task.id, { leaseTtlMs });
    } catch (err) {
      this.release(task.id, reservation);
      throw err;
    } finally {
      this.claiming.delete(task.id);
    }
    if (!claim) {
      this.release(task.id, reservation);
      return "running";
    }
    // In the background, under the reservation taken above.
    this.runClaimed(task, claim, "manual", leaseTtlMs, reservation).catch((err) =>
      scheduledTaskLog.error("SchedulerService", `Run Now of "${task.name}" failed:`, err),
    );
    return "started";
  }

  /** Remove a task's in-process entry, only while it is still this run's. */
  private release(taskId: string, reservation: symbol): void {
    if (this.running.get(taskId) === reservation) this.running.delete(taskId);
  }

  /**
   * Execute a task this process holds the claim on, renewing its lease while the run
   * goes on. A process that dies stops renewing, and a later tick then takes
   * the run as interrupted.
   */
  private async runClaimed(
    task: ScheduledTask,
    claim: Date,
    triggerType: TriggerType,
    leaseTtlMs: number,
    reservation: symbol = Symbol(task.id),
  ): Promise<void> {
    this.running.set(task.id, reservation);
    const hold = keepLeaseAlive(leaseTtlMs, () => store.renewRunLease(task.id, claim, leaseTtlMs), {
      scope: "SchedulerService",
      onLost: `task "${task.name}" (${task.id}) lost its claim while running`,
      onError: (err) => `lease renewal failed for "${task.name}": ${errMsg(err)}`,
    });
    try {
      // Shutdown waits for it within its grace period, like an acknowledged channel turn.
      const run = this.executeClaimed(task, claim, triggerType, hold.signal);
      trackBackgroundTurn(run);
      await run;
    } finally {
      hold.stop();
      this.release(task.id, reservation);
      await store.releaseRunLease(task.id, claim).catch((err) =>
        scheduledTaskLog.warn("SchedulerService", `run lease release failed for "${task.name}", it frees itself on expiry: ${errMsg(err)}`),
      );
      this.refill();
    }
  }

  /**
   * The run itself, once claimed: the pipeline, the outcome on the task, the delivery.
   * `signal` aborts when the run's lease is lost: the turn is cancelled, and a turn
   * that finished anyway delivers nothing, since another holder may be running it.
   */
  private async executeClaimed(task: ScheduledTask, claim: Date, triggerType: TriggerType, signal: AbortSignal): Promise<void> {
    const timestamp = Date.now();

    // keepHistory=true → stable conversationId (accumulates history across runs)
    // keepHistory=false → unique conversationId per execution (fresh context each time)
    const channelId = task.keepHistory
      ? `scheduled-task:${task.id}`
      : `${task.id}:${timestamp}`;
    const conversationId = contactConversationId(task.instanceId, "scheduled", channelId);

    // Create run log entry
    let runId: string | undefined;
    try {
      runId = await runLog.createRun(task.id, asInstanceSlug(task.instanceId), triggerType);
    } catch (logErr) {
      scheduledTaskLog.error("SchedulerService", `failed to create run log for "${task.name}":`, logErr);
    }

    try {
      // A schedule no next run can be computed from fails here, before the run is paid for.
      const nextRun = computeNextRun(task.schedule as ScheduleConfig);
      const readAgain = task.keepHistory && nextRun !== null && nextRun.getTime() - Date.now() <= PROMPT_CACHE_LIFETIME_MS;

      scheduledTaskLog.info("SchedulerService", `executing task "${task.name}" (${task.id})`);

      // Activity-stream emit: surface the "task is starting" signal BEFORE the
      // pipeline runs, so the panel reflects the trigger immediately rather than
      // after completion. Fire-and-forget; failures never block execution.
      resolveInstanceMeta(task.instanceId)
        .then((instance) => {
          emitCron({
            taskName: task.name,
            schedule: scheduleLabel(task.schedule as ScheduleConfig),
            prompt: task.prompt,
            runId,
            triggerType,
            conversationId,
            instance,
          });
        })
        .catch(() => {
          /* resolveInstanceMeta swallows internally; guard the chain */
        });

      const result = await this.messageHandler!({
        channelType: "scheduled",
        channelId,
        singleUseMessages: !readAgain,
        instanceId: asInstanceSlug(task.instanceId),
        userName: "scheduler",
        text: task.prompt,
        metadata: {
          scheduledTaskId: task.id,
          source: "scheduled_task",
        },
      }, signal);

      requireAnswer(result.outcome);

      // Success. `null` means this run lost its claim (reaped, then claimed again
      // elsewhere): the run that holds the task now records its own outcome.
      const completedAt = signal.aborted ? null : await store.markCompleted(task.id, conversationId, claim, task.schedule as ScheduleConfig);
      if (completedAt) {
        scheduledTaskLog.info("SchedulerService", `task "${task.name}" completed`);
      } else {
        scheduledTaskLog.warn(
          "SchedulerService",
          `task "${task.name}" (${task.id}) completed after losing its claim — outcome not recorded on the task, output not delivered`,
        );
      }

      // Log the run (strip tool args to avoid persisting PII/secrets). A run that lost
      // its claim delivers nothing, so its run-log row says so; the reaper may already
      // have closed it, and either write leaves a closed row alone.
      if (runId && completedAt) {
        const sanitizedToolCalls = result.toolCalls?.map(({ name, durationMs }) => ({ name, durationMs }));
        runLog.completeRun(runId, {
          output: result.text || undefined,
          toolCalls: sanitizedToolCalls,
          tokenUsage: result.usage,
          conversationId,
        }).catch((err) => scheduledTaskLog.error("SchedulerService", `failed to log run completion:`, err));
      } else if (runId) {
        runLog.failRun(runId, "completed after losing its claim: output not delivered")
          .catch((err) => scheduledTaskLog.error("SchedulerService", `failed to log run completion:`, err));
      }

      // Send output to configured outbound channel. Only the run whose completion was
      // recorded delivers: `markCompleted` is a compare-and-set on this run's claim, so
      // it succeeds for one run at most, and a run that lost its claim (the task freed
      // and possibly claimed again) sends nothing, or the recipient could get the
      // message twice. A process that stops between the two writes sends nothing at all:
      // at most once, never twice. A run whose lease was lost sends nothing either, even
      // when the loss came after its completion was recorded.
      if (signal.aborted) {
        scheduledTaskLog.warn("SchedulerService", `task "${task.name}" (${task.id}) lost its lease — nothing delivered`);
      } else if (completedAt && task.outboundChannel && task.outboundTarget && result.text) {
        try {
          const delivery = await channelManager.sendOutbound(
            task.instanceId,
            task.outboundChannel,
            task.outboundTarget,
            result.text,
            { throwOnSuppressed: true },
          );

          // Record the delivered message in the contact's own conversation, where their
          // reply will arrive, so the reply is answered with the message it responds to.
          const contactId = delivery?.channelId ?? contactChannelId(task.outboundChannel, task.outboundTarget);
          const contactConversation = contactConversationId(task.instanceId, task.outboundChannel, contactId);
          await conversationStore.ensureConversation(contactConversation, asInstanceSlug(task.instanceId), {
            channel: task.outboundChannel,
            userIdentifier: contactId,
            source: "scheduled_task",
          });
          await conversationStore.appendMessages(contactConversation, [{
            role: "assistant",
            content: result.text,
            metadata: {
              source: "scheduled_task",
              scheduledTaskId: task.id,
              ...(runId ? { scheduledTaskRunId: runId } : {}),
            },
          }]);
        } catch (outboundErr) {
          scheduledTaskLog.error("SchedulerService", `failed to deliver or record outbound for "${task.name}":`, outboundErr);
        }
      }

      // Handle one-shot + deleteAfterRun
      const schedule = task.schedule as ScheduleConfig;
      if (schedule.type === "one-shot" && task.deleteAfterRun && completedAt) {
        if (await store.removeAfterRun(task.id, completedAt, schedule)) {
          scheduledTaskLog.info("SchedulerService", `one-shot task "${task.name}" deleted after run`);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      const errorMsg = errMsg(err);
      await store.markFailed(task.id, errorMsg, claim);
      scheduledTaskLog.error("SchedulerService", `task "${task.name}" failed:`, errorMsg);

      // Log failed run
      if (runId) {
        runLog.failRun(runId, errorMsg).catch((logErr) =>
          scheduledTaskLog.error("SchedulerService", `failed to log run failure:`, logErr),
        );
      }
    }
  }

  /**
   * Per-tick recovery: runs whose lease expired, because the process running them is
   * gone (a deploy, an OOM kill, a crash) or cannot reach the database. A run claimed
   * by a release without leases counts as expired once it is a lease's lifetime old.
   *
   * Every tick does this, so a run interrupted during a deploy
   * is recovered by the process that survives it, a lease TTL later, without waiting for
   * the next boot. A run whose process is alive renews its lease and is never touched.
   *
   * The marker is cleared WITHOUT counting a failure: an interrupted run is not the task's
   * fault, so it consumes no retry and does not push `nextRunAt` away. The run itself is
   * closed as an error in the run log, so the audit still says what happened. A run still
   * executing in this process is left alone even with an expired lease: it is alive, and
   * this process must not start it again next to itself. So is a task Run Now has
   * reserved and is claiming: recovery cannot tell that claim from the orphan it
   * replaces. If the orphan's marker refuses the claim, Run Now answers that the task
   * is running and drops its reservation, and the next tick recovers the orphan.
   */
  private async recoverInterruptedRuns(): Promise<void> {
    const expired = (await store.findExpiredRunLeases(await this.leaseTtlMs())).filter((task) => !this.running.has(task.id));
    if (expired.length === 0) return;

    // The dangling runs are read BEFORE the markers are cleared, and each marker is
    // cleared only on the claim read above: once a marker is cleared a new run may claim
    // the task, and neither its marker nor its run-log row is this recovery's to close.
    const dangling = await runLog.findDanglingRuns(expired.map((t) => t.id));
    const clearedIds = await store.clearRunningMarker(
      expired.map((t) => ({ id: t.id, claim: t.lastRunAt })),
    );
    if (clearedIds.length === 0) return;
    const closed = await runLog.failDanglingRuns(
      dangling.filter((run) => clearedIds.includes(run.taskId)).map((run) => run.id),
      "interrupted: the process running this task stopped renewing its lease",
    );

    scheduledTaskLog.warn(
      "SchedulerService",
      `recovered ${clearedIds.length} interrupted task row(s) and closed ${closed} dangling run(s): ` +
        expired.filter((t) => clearedIds.includes(t.id)).map((t) => `"${t.name}" (${t.instanceId})`).join(", "),
    );
  }

  /**
   * Per-tick reaper: runs that are still `running` past their deadline.
   *
   * The lease recovery only sees runs whose engine stopped. A run that hangs in a live
   * engine — an HTTP call with no timeout is the usual cause — holds its row forever and
   * one of the three concurrency slots with it. Past `max_run_ms` (per task, falling back
   * to the platform setting) the row is marked failed so the task is not
   * silenced beyond the deadline it declared.
   *
   * Unlike the lease recovery this DOES count as a failure: the run had its declared time
   * and did not finish, which is the task's own behaviour, and the retry backoff plus
   * `MAX_CONSECUTIVE_ERRORS` are the right response to a task that hangs every time.
   *
   * What this cannot do is cancel the hung execution: the slot stays held until the
   * process ends, which is precisely why the free-slot count is reported.
   */
  private async reapOverrunningRuns(): Promise<void> {
    // EVERY running row is read, then checked against ITS OWN deadline. Bounding the scan
    // by the default deadline would have been faster and wrong: a task declaring a shorter
    // `max_run_ms` than the default would not appear in the scan until the default had
    // elapsed, so its own deadline would be silently ignored. There are only ever a
    // handful of running rows, and the partial index covers them.
    const now = Date.now();
    const running = await store.findStuckRunning(new Date(now));
    if (running.length === 0) return;

    const { schedulerDefaultMaxRunMs } = await resolvePlatformSettings();
    for (const task of running) {
      const deadline = task.maxRunMs ?? schedulerDefaultMaxRunMs;
      const runningForMs = now - (task.updatedAt?.getTime() ?? now);
      if (runningForMs < deadline) continue;
      // A Run Now is claiming the task here: the row is an orphan the next recovery
      // clears without a retry once that claim is refused (see recoverInterruptedRuns).
      // A run executing here past its deadline is still reaped.
      if (this.claiming.has(task.id)) continue;

      // Compare-and-set on the claim read above: a concurrent reaper, or the
      // run itself finishing and the task being claimed again, may have moved
      // the row on since. Failing that newer claim would free it for a duplicate
      // execution, so a lost race leaves the row alone.
      // The run-log rows are read while the row is still held by this claim, so a run
      // claimed after `markFailed` frees the task is not closed with it.
      const dangling = (await runLog.findDanglingRuns([task.id])).map((run) => run.id);
      const reaped = await store.markFailed(
        task.id,
        `orphaned: run exceeded its deadline of ${deadline} ms (running for ${runningForMs} ms)`,
        task.lastRunAt,
      );
      if (!reaped) continue;
      await runLog.failDanglingRuns(dangling, `orphaned: run exceeded ${deadline} ms`);
      scheduledTaskLog.warn(
        "SchedulerService",
        `reaped task "${task.name}" (${task.instanceId}): running for ${runningForMs} ms, ` +
          `deadline ${deadline} ms`,
      );
    }
  }

  /**
   * What the scheduler can say about itself, for `/health/scheduler`.
   *
   * Both numbers exist because the failure mode here is silence: a stalled loop emits no
   * error, and `enabled` stays true on every task while nothing runs. `freeSlots` at zero
   * over consecutive scrapes, or a non-zero `stuckRunning`, are the only observable
   * symptoms.
   */
  async health(): Promise<{
    running: boolean;
    maxConcurrent: number;
    inFlight: number;
    freeSlots: number;
    stuckRunning: number;
    orphanGraceMs: number;
  }> {
    const { schedulerDefaultMaxRunMs, schedulerOrphanGraceMs } = await resolvePlatformSettings();
    const cutoff = new Date(Date.now() - schedulerDefaultMaxRunMs);
    return {
      running: this.started,
      maxConcurrent: MAX_CONCURRENT,
      inFlight: this.running.size,
      freeSlots: MAX_CONCURRENT - this.running.size,
      stuckRunning: await store.countStuckRunning(cutoff),
      orphanGraceMs: schedulerOrphanGraceMs,
    };
  }

  /**
   * Run a task now, with the "manual" trigger type (Run Now). Returns once the run is
   * claimed, the run going on in the background, or why it did not start: its agent is
   * not active, or a run of it holds the task or still executes in this process.
   */
  async runNow(task: ScheduledTask): Promise<RunNowStatus> {
    if (!this.messageHandler) {
      throw new Error("SchedulerService: not initialized");
    }
    return this.claimManual(task);
  }

  /** Graceful shutdown */
  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
    scheduledTaskLog.info("SchedulerService", "shut down");
  }

  get isRunning(): boolean {
    return this.started;
  }
}

export const schedulerService = new SchedulerService();
