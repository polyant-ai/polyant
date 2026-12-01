// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MessageHandler } from "../channels/types.js";
import type { ScheduleConfig, ScheduledTask } from "./schema.js";
import * as store from "./store.js";
import * as claims from "./claims.store.js";
import * as deliveries from "./deliveries.store.js";
import { processDelivery } from "./delivery.js";
import { ScheduledRunAuthority } from "./run-authority.js";
import { computeNextRun } from "./schedule-utils.js";
import { contactConversationId } from "../channels/outbound-conversation.js";
import { AuthorityLostError } from "../channels/turn-authority.js";
import { emitCron } from "../activity-stream/emitters/emit-cron.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { resolveInstanceMeta } from "../activity-stream/emit-helpers.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { trackBackgroundTurn } from "../channels/background-turns.js";
import { createLogger } from "../utils/create-logger.js";
import { storedErrorText } from "./safe-error.js";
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

const TICK_INTERVAL_MS = 30_000; // Check for due tasks every 30s

/**
 * Runs executed in parallel per tick, and — since the counter is a field of this
 * singleton — across the whole process, every instance included.
 *
 * Sizing, for the record: with N instances each holding a daily and a weekly task on
 * hash-offset crons, the arrival rate is what matters, not N. Two tasks that fire in the
 * same 30s tick queue behind each other, so 3 covers a fleet whose crons are spread over
 * a window of hours — 30 instances over a 3-hour window average one arrival per 6 minutes,
 * twelve ticks apart. What breaks the reasoning is not fleet growth, it is DURATION: three
 * runs that never finish hold all three slots and every other instance stops. That is why
 * the reaper below exists, and why the free-slot count is reported rather than inferred.
 *
 * Revisit when either holds: crons cluster into the same tick (a fleet-wide fixed time
 * instead of hash offsets), or a normal run's p95 approaches a tick.
 *
 * A manual run (Run Now) is not counted against it: it is asked for by a person, and
 * the claim allows one run per task.
 */
const MAX_CONCURRENT = 3;

/** Floor for a run's lease: it is renewed at a quarter of it. */
const MIN_RUN_LEASE_MS = 60_000;

/**
 * How often a tick also runs the steps that rarely find anything: closing the
 * claims a previous release left behind, and deleting old deliveries. The first
 * tick runs them.
 */
const SLOW_STEPS_EVERY_MS = 5 * 60_000;

/** Deliveries a tick takes up, beyond those their own runs send. */
const DELIVERIES_PER_TICK = 10;

/** What Run Now got: the run started, or why not. */
export type RunNowStatus = "started" | "not_found" | "inactive" | "disabled" | "running" | "stopping" | "expired";

class SchedulerService {
  private messageHandler: MessageHandler | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The runs executing in this process: run id → task id. */
  private running = new Map<string, string>();
  private started = false;
  /** Set by `shutdown`: no claim is made from then on. */
  private stopping = false;
  /** When a tick next runs the slow steps (`SLOW_STEPS_EVERY_MS`). */
  private slowStepsDueAt = 0;

  /** Wire up the message handler (call during boot) */
  initialize(messageHandler: MessageHandler): void {
    this.messageHandler = messageHandler;
  }

  /**
   * Start the tick loop. The boot does nothing else: a run another process left
   * behind is recovered by the tick once its lease expires, and overdue tasks are
   * served by the tick in order of how late they are.
   */
  async start(): Promise<void> {
    if (!this.messageHandler) {
      throw new Error("SchedulerService: initialize() must be called before start()");
    }
    this.stopping = false;
    this.timer = setInterval(() => void this.trackedTick(), TICK_INTERVAL_MS);
    this.started = true;

    scheduledTaskLog.info("SchedulerService", `running (tick every ${TICK_INTERVAL_MS / 1000}s)`);
  }

  /**
   * A tick, tracked for shutdown from its first instant: the drain waits for a tick
   * already past its checks, whatever it is awaiting, and so for the runs it claims.
   */
  private trackedTick(): Promise<void> {
    const work = this.tick().catch((err) => scheduledTaskLog.error("SchedulerService", "tick error:", err));
    trackBackgroundTurn(work);
    return work;
  }

  /** What a claim needs from the platform settings. */
  private async claimOptions(): Promise<claims.ClaimOptions & { orphanGraceMs: number }> {
    const { schedulerOrphanGraceMs, schedulerDefaultMaxRunMs } = await resolvePlatformSettings();
    return {
      // A run's lease lasts the installation's orphan grace, so a run left behind by a
      // dead process is recovered that long after its last renewal; it has a floor
      // because the run renews at a quarter of it.
      leaseTtlMs: Math.max(schedulerOrphanGraceMs, MIN_RUN_LEASE_MS),
      defaultMaxRunMs: schedulerDefaultMaxRunMs,
      orphanGraceMs: schedulerOrphanGraceMs,
    };
  }

  /** Main loop: recover ended runs, carry deliveries on, then claim and execute due tasks. */
  async tick(): Promise<void> {
    if (!this.messageHandler || this.stopping) return;
    const options = await this.claimOptions();
    const slowSteps = Date.now() >= this.slowStepsDueAt;
    let failed = false;

    // Before looking for work: a run recovered now can be due again in this very tick,
    // and the free-slot metric must reflect reality. Neither step's failure keeps the
    // tick from serving due tasks.
    await this.recover(options.orphanGraceMs, slowSteps).catch((err) => {
      failed = true;
      scheduledTaskLog.error("SchedulerService", "recovery failed, tried again next tick:", err);
    });
    await this.sweepDeliveries(slowSteps).catch((err) => {
      failed = true;
      scheduledTaskLog.error("SchedulerService", "delivery sweep failed, tried again next tick:", err);
    });
    // The slow steps wait their interval only once they have run through.
    if (slowSteps && !failed) this.slowStepsDueAt = Date.now() + SLOW_STEPS_EVERY_MS;

    const available = MAX_CONCURRENT - this.running.size;
    const now = new Date();
    if (available <= 0) {
      // Not an error, and that is the problem: no exception is thrown while every slot is
      // held, so the only signal that the loop has stopped is this line and the free-slot
      // count on /health/scheduler. Failure here is the ABSENCE of success.
      const waiting = await store.countDueTasks(now);
      if (waiting > 0) {
        scheduledTaskLog.warn(
          "SchedulerService",
          `all ${MAX_CONCURRENT} concurrency slots busy, ${waiting} task(s) waiting — ` +
            "no task will run this tick",
        );
      }
      return;
    }

    // Checked right before the claim: once shutdown has begun, nothing new starts.
    if (this.stopping) return;
    const claimed = await claims.claimDueTasks(now, available, {
      ...options,
      // A task still executing here (its run reaped or lost, but alive) is not
      // started a second time next to itself.
      skip: [...new Set(this.running.values())],
    });
    await Promise.allSettled(claimed.map((run) => this.runClaimed(run, options.leaseTtlMs)));
  }

  /**
   * Run Now: claim the task and start its run in the background. Resolves once the
   * claim is committed (or refused), so the caller answers with what happened.
   * Tracked for shutdown from the first instant, and the run is registered before
   * this resolves.
   */
  async runNow(task: ScheduledTask): Promise<RunNowStatus> {
    if (!this.messageHandler) {
      throw new Error("SchedulerService: not initialized");
    }
    if (this.stopping) return "stopping";
    const phase = this.claimManual(task.id);
    trackBackgroundTurn(phase);
    return phase;
  }

  private async claimManual(taskId: string): Promise<RunNowStatus> {
    const options = await this.claimOptions();
    if (this.stopping) return "stopping";
    // A run of this task still executing here (its claim recovered after its
    // deadline, but its turn alive) is not started a second time next to itself:
    // the new run would repeat what the old one is still doing. Per process, as
    // the scheduled claim's `skip`.
    if ([...this.running.values()].includes(taskId)) return "running";
    const claim = await claims.claimManualRun(taskId, options);
    if (claim.status !== "claimed") return claim.status;
    const { claimed } = claim;
    // Claimed, but already out of lease or deadline by the time it could start: it
    // is closed (a manual run is not run again) and the caller is told.
    if (claimed.leaseRemainingMs <= 0 || claimed.deadlineRemainingMs <= 0) {
      await claims.settleRun(claimed.runId, { kind: "interrupted", cause: "aborted", conversationId: "" });
      return "expired";
    }
    void this.runClaimed(claimed, options.leaseTtlMs);
    return "started";
  }

  /**
   * Execute a run this process has claimed. Registered (and tracked for shutdown)
   * before the first await, so a drain never misses it.
   */
  private runClaimed(claimed: claims.ClaimedRun, leaseTtlMs: number): Promise<void> {
    this.running.set(claimed.runId, claimed.task.id);
    const run = this.executeClaimed(claimed, leaseTtlMs)
      .catch((err) => scheduledTaskLog.error("SchedulerService", `run ${claimed.runId} stopped:`, err))
      .finally(() => this.running.delete(claimed.runId));
    trackBackgroundTurn(run);
    return run;
  }

  /** The run itself: the turn under the run's authority, then its outcome, then its delivery. */
  private async executeClaimed(claimed: claims.ClaimedRun, leaseTtlMs: number): Promise<void> {
    const { task, runId, trigger, measuredAt } = claimed;
    const claimedAt = Date.now();
    // keepHistory=true → stable conversationId (accumulates history across runs)
    // keepHistory=false → unique conversationId per execution (fresh context each time)
    const channelId = task.keepHistory ? `scheduled-task:${task.id}` : `${task.id}:${claimedAt}`;
    const conversationId = contactConversationId(task.instanceId, "scheduled", channelId);

    // The lease and the run's budget as the database read them after the claim,
    // counted from just before that read was sent: locally they never last longer.
    const authority = new ScheduledRunAuthority(
      runId,
      conversationId,
      leaseTtlMs,
      measuredAt + claimed.leaseRemainingMs - leaseTtlMs,
      measuredAt + claimed.deadlineRemainingMs,
    );
    authority.start();
    const interrupted = (): claims.RunEnd => ({
      kind: "interrupted",
      cause: authority.abortCause === "deadline" ? "deadline" : "aborted",
      conversationId,
    });

    let end: claims.RunEnd;
    try {
      // A schedule no next run can be computed from fails here, before the run is paid for.
      computeNextRun(task.schedule as ScheduleConfig);
      scheduledTaskLog.info("SchedulerService", `executing task "${task.name}" (${task.id}), run ${runId}`);

      // Activity-stream emit: surface the "task is starting" signal BEFORE the
      // pipeline runs. Fire-and-forget; failures never block execution.
      resolveInstanceMeta(task.instanceId)
        .then((instance) => {
          emitCron({
            taskName: task.name,
            schedule: scheduleLabel(task.schedule as ScheduleConfig),
            prompt: task.prompt,
            runId,
            triggerType: trigger,
            conversationId,
            instance,
          });
        })
        .catch(() => {
          /* resolveInstanceMeta swallows internally; guard the chain */
        });

      const result = await this.messageHandler!(
        {
          channelType: "scheduled",
          channelId,
          instanceId: asInstanceSlug(task.instanceId),
          userName: "scheduler",
          text: task.prompt,
          metadata: { scheduledTaskId: task.id, source: "scheduled_task" },
          authority,
        },
        authority.signal,
      );
      // The `response_sent` hooks and their fenced state flush run while the claim
      // is still held; the run ends after them, or when its authority ends.
      if (result.followUp) await untilAborted(result.followUp, authority.signal);

      // A run whose authority ended locally may have returned a text no save backs
      // (an aborted pipeline returns its raw output). It is an interruption: only
      // its checkpoint, if the save committed, is delivered.
      // A refused turn (no provider key, the provider gate, the spend limit) is an
      // error with the engine's reason, and its text, meant for a person chatting,
      // is not sent to the task's target.
      const refusal = result.refusedBecause ?? result.failure;
      if (authority.signal.aborted) end = interrupted();
      else if (refusal) end = { kind: "refused", error: refusal, conversationId };
      else {
        end = {
          kind: "completed",
          result: {
            text: result.text,
            conversationId,
            // Tool args are dropped: they may hold PII or secrets.
            toolCalls: result.toolCalls?.map(({ name, durationMs }) => ({ name, durationMs })),
            tokenUsage: result.usage,
          },
        };
      }
    } catch (err) {
      end = err instanceof AuthorityLostError || authority.signal.aborted
        ? interrupted()
        : { kind: "failed", error: storedErrorText(err), conversationId };
      if (end.kind === "failed") {
        // The stored text at warn: a provider's message can name a recipient.
        scheduledTaskLog.warn("SchedulerService", `task "${task.name}" run ${runId} threw — ${end.error}`);
        scheduledTaskLog.debug("SchedulerService", `task "${task.name}" run ${runId} error detail: ${errMsg(err)}`);
      }
    } finally {
      authority.stop();
    }

    // A throw here leaves the claim to expire: the recovery then decides from the
    // same checkpoint.
    const outcome = await claims.settleRun(runId, end);
    if (outcome.status === "lost") {
      scheduledTaskLog.warn("SchedulerService", `task "${task.name}" (${task.id}) run ${runId} ended after losing its claim`);
      return;
    }
    if (outcome.runStatus === "success") {
      scheduledTaskLog.info("SchedulerService", `task "${task.name}" run ${runId}: success`);
    } else {
      scheduledTaskLog.warn("SchedulerService", `task "${task.name}" run ${runId}: ${outcome.runStatus}`);
    }
    if (outcome.deliveryId) this.startDeliveries([outcome.deliveryId]);
  }

  /**
   * Per-tick recovery: runs whose claim is no longer live (the process stopped
   * renewing its lease, or the run passed its deadline), decided from what each
   * run recorded; then, with the slow steps, claims a previous release left behind.
   */
  private async recover(orphanGraceMs: number, slowSteps: boolean): Promise<void> {
    const recovered = await claims.recoverExpiredRuns();
    for (const { runId, taskId, outcome } of recovered) {
      scheduledTaskLog.warn(
        "SchedulerService",
        `recovered run ${runId} of task ${taskId}: ${outcome.status === "settled" ? outcome.runStatus : outcome.status}`,
      );
      if (outcome.status === "settled" && outcome.deliveryId) this.startDeliveries([outcome.deliveryId]);
    }
    if (!slowSteps) return;
    const legacy = await claims.closeLegacyClaims(orphanGraceMs);
    if (legacy.length > 0) {
      scheduledTaskLog.warn(
        "SchedulerService",
        `closed ${legacy.length} run(s) a previous release left behind, as interrupted: ${legacy.join(", ")}`,
      );
    }
  }

  /**
   * Per-tick: end admitted sends whose holder is gone, and take up deliveries left
   * behind; with the slow steps, delete old deliveries.
   */
  private async sweepDeliveries(slowSteps: boolean): Promise<void> {
    const unknown = await deliveries.expireAttempts();
    if (unknown > 0) scheduledTaskLog.warn("SchedulerService", `${unknown} delivery(ies) cut off mid-send, now unknown`);
    if (this.stopping) return;
    for (const held of await deliveries.claimDeliveries({ limit: DELIVERIES_PER_TICK })) void this.startDelivery(held);
    if (slowSteps) await deliveries.deleteOldDeliveries();
  }

  /** Take up the deliveries a run just created, tracked for shutdown. */
  private startDeliveries(ids: string[]): void {
    const work = deliveries
      .claimDeliveries({ limit: ids.length, ids })
      .then((held) => Promise.all(held.map((h) => this.startDelivery(h))));
    trackBackgroundTurn(work);
    work.catch((err) => scheduledTaskLog.error("SchedulerService", "delivery claim failed:", err));
  }

  private startDelivery({ delivery, token }: deliveries.HeldDelivery): Promise<void> {
    const work = processDelivery(delivery, token);
    trackBackgroundTurn(work);
    return work;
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
      freeSlots: Math.max(0, MAX_CONCURRENT - this.running.size),
      stuckRunning: await store.countStuckRunning(cutoff),
      orphanGraceMs: schedulerOrphanGraceMs,
    };
  }

  /**
   * Graceful shutdown: the timer stops and no claim is made from now on. A tick or a
   * Run Now already under way is tracked, so the shutdown drain waits for it and
   * for the runs it started.
   */
  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopping = true;
    this.started = false;
    scheduledTaskLog.info("SchedulerService", "shut down");
  }

  get isRunning(): boolean {
    return this.started;
  }
}

/** Wait for `work`, or until `signal` aborts (the run's deadline, or its claim lost). */
async function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export const schedulerService = new SchedulerService();
