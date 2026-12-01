// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unit tests for the SchedulerService's orchestration, the stores mocked: its
 * lifecycle, the claims it makes per tick, the outcome it records for each way a
 * run ends, its shutdown, and its health. The claims, fences and recoveries
 * themselves run against Postgres in scheduler-replicas.integration.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockStore, mockClaims, mockDeliveries } = vi.hoisted(() => ({
  mockStore: { countDueTasks: vi.fn(), countStuckRunning: vi.fn() },
  mockClaims: {
    claimDueTasks: vi.fn(),
    claimManualRun: vi.fn(),
    settleRun: vi.fn(),
    recoverExpiredRuns: vi.fn(),
    closeLegacyClaims: vi.fn(),
    closeOrphanRuns: vi.fn(),
    renewRunLease: vi.fn(),
    admitRunEffect: vi.fn(),
    fenceRunWrite: vi.fn(),
  },
  mockDeliveries: {
    expireAttempts: vi.fn(),
    claimDeliveries: vi.fn(),
    deleteOldDeliveries: vi.fn(),
  },
}));

vi.mock("./store.js", () => mockStore);
vi.mock("./claims.store.js", () => mockClaims);
vi.mock("./deliveries.store.js", () => mockDeliveries);
vi.mock("./delivery.js", () => ({ processDelivery: vi.fn(async () => undefined) }));
vi.mock("../activity-stream/emit-helpers.js", () => ({ resolveInstanceMeta: vi.fn(async () => undefined) }));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ schedulerOrphanGraceMs: 900_000, schedulerDefaultMaxRunMs: 1_800_000 }),
}));

import { schedulerService } from "./scheduler.service.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";
import { AuthorityLostError } from "../channels/turn-authority.js";
import type { ScheduledTask } from "./schema.js";

type Handler = Parameters<typeof schedulerService.initialize>[0];

const task = (id: string): ScheduledTask => ({
  id,
  name: id,
  instanceId: "acme",
  schedule: { type: "cron", expression: "0 6 * * *" },
  prompt: "noop",
  keepHistory: false,
} as unknown as ScheduledTask);

const claimed = (id: string) => ({
  task: task(id),
  runId: `run-${id}`,
  trigger: "scheduled",
  maxRunMs: 60_000,
  leaseRemainingMs: 900_000,
  deadlineRemainingMs: 60_000,
  measuredAt: Date.now(),
});

describe("SchedulerService", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockStore.countDueTasks.mockReset().mockResolvedValue(0);
    mockStore.countStuckRunning.mockReset().mockResolvedValue(0);
    mockClaims.claimDueTasks.mockReset().mockResolvedValue([]);
    mockClaims.claimManualRun.mockReset();
    mockClaims.settleRun.mockReset().mockResolvedValue({ status: "settled", runStatus: "success" });
    mockClaims.recoverExpiredRuns.mockReset().mockResolvedValue([]);
    mockClaims.closeLegacyClaims.mockReset().mockResolvedValue([]);
    mockClaims.closeOrphanRuns.mockReset().mockResolvedValue(0);
    mockClaims.renewRunLease.mockReset().mockResolvedValue(true);
    mockDeliveries.expireAttempts.mockReset().mockResolvedValue(0);
    mockDeliveries.claimDeliveries.mockReset().mockResolvedValue([]);
    mockDeliveries.deleteOldDeliveries.mockReset().mockResolvedValue(0);
  });

  afterEach(async () => {
    schedulerService.shutdown();
    await drainBackgroundTurns(1_000);
    // A new process for the next test: shutdown is one-way.
    Object.assign(schedulerService as unknown as object, { stopping: false, slowStepsDueAt: 0 });
    vi.restoreAllMocks();
  });

  it("start() throws if initialize() was not called", async () => {
    const fresh = new (schedulerService.constructor as new () => typeof schedulerService)();
    await expect(fresh.start()).rejects.toThrow(/initialize/);
  });

  it("start() runs the tick loop; shutdown() stops it", async () => {
    vi.useFakeTimers();
    try {
      schedulerService.initialize(vi.fn());
      await schedulerService.start();
      expect(schedulerService.isRunning).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockClaims.claimDueTasks).toHaveBeenCalledTimes(1);
      schedulerService.shutdown();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockClaims.claimDueTasks).toHaveBeenCalledTimes(1);
      expect(schedulerService.isRunning).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tick recovers and sweeps before it claims, at most the free slots, skipping nothing idle", async () => {
    schedulerService.initialize(vi.fn());
    const order: string[] = [];
    mockClaims.recoverExpiredRuns.mockImplementation(async () => (order.push("recover"), []));
    mockDeliveries.expireAttempts.mockImplementation(async () => (order.push("sweep"), 0));
    mockClaims.claimDueTasks.mockImplementation(async () => (order.push("claim"), []));

    await schedulerService.tick();

    expect(order).toEqual(["recover", "sweep", "claim"]);
    expect(mockClaims.claimDueTasks).toHaveBeenCalledWith(expect.any(Date), 3, expect.objectContaining({
      leaseTtlMs: 900_000,
      defaultMaxRunMs: 1_800_000,
      skip: [],
    }));
  });

  it("closes a previous release's claims and deletes old deliveries on the first tick, then every five minutes", async () => {
    schedulerService.initialize(vi.fn());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);

    await schedulerService.tick();
    clock.mockReturnValue(now + 30_000);
    await schedulerService.tick();
    expect(mockClaims.closeLegacyClaims).toHaveBeenCalledTimes(1);
    expect(mockDeliveries.deleteOldDeliveries).toHaveBeenCalledTimes(1);
    expect(mockClaims.recoverExpiredRuns).toHaveBeenCalledTimes(2);
    expect(mockDeliveries.expireAttempts).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(now + 5 * 60_000);
    await schedulerService.tick();
    expect(mockClaims.closeLegacyClaims).toHaveBeenCalledTimes(2);
    expect(mockDeliveries.deleteOldDeliveries).toHaveBeenCalledTimes(2);
  });

  it("runs the slow steps again on the next tick when they failed", async () => {
    schedulerService.initialize(vi.fn());
    mockClaims.closeLegacyClaims.mockRejectedValueOnce(new Error("connection reset"));

    await schedulerService.tick();
    await schedulerService.tick();

    expect(mockClaims.closeLegacyClaims).toHaveBeenCalledTimes(2);
    expect(mockDeliveries.deleteOldDeliveries).toHaveBeenCalledTimes(2);
  });

  it("passes the run's authority with the message, and its signal as the handler's second argument", async () => {
    const handler = vi.fn<Handler>(async () => ({ text: "ok" }));
    schedulerService.initialize(handler);
    mockClaims.claimDueTasks.mockResolvedValue([claimed("t1")]);

    await schedulerService.tick();

    const [msg, signal] = handler.mock.calls[0];
    expect(msg.authority).toBeDefined();
    expect(signal).toBe(msg.authority!.signal);
    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-t1", {
      kind: "completed",
      result: expect.objectContaining({ text: "ok" }),
    });
  });

  it("records the outcome only after the run's follow-up has settled", async () => {
    let finishFollowUp!: () => void;
    const followUp = new Promise<void>((resolve) => (finishFollowUp = resolve));
    schedulerService.initialize(async () => ({ text: "ok", followUp }));
    mockClaims.claimDueTasks.mockResolvedValue([claimed("t1")]);

    const ticking = schedulerService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockClaims.settleRun).not.toHaveBeenCalled();
    finishFollowUp();
    await ticking;
    expect(mockClaims.settleRun).toHaveBeenCalledTimes(1);
  });

  it("a lost authority is an interruption, any other throw a failure", async () => {
    schedulerService.initialize(async (msg) => {
      if (msg.metadata?.scheduledTaskId === "lost") throw new AuthorityLostError("tool");
      throw new Error("boom");
    });
    mockClaims.claimDueTasks.mockResolvedValue([claimed("lost"), claimed("boom")]);

    await schedulerService.tick();

    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-lost", expect.objectContaining({ kind: "interrupted", cause: "aborted" }));
    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-boom", expect.objectContaining({ kind: "failed", error: "Error" }));
  });

  it("a turn refused instead of answered ends the run refused, with the engine's reason", async () => {
    schedulerService.initialize(async (msg) => {
      switch (msg.metadata?.scheduledTaskId) {
        case "nokey":
          return { text: "out of service", failure: "missing_provider_key" };
        default:
          return { text: "out of service", failure: "missing_provider_key", refusedBecause: "OperatorSafeError: no openai key" };
      }
    });
    mockClaims.claimDueTasks.mockResolvedValue([claimed("nokey"), claimed("reasoned")]);

    await schedulerService.tick();

    // A failure mark without a reason still says what failed.
    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-nokey", expect.objectContaining({ kind: "refused", error: "missing_provider_key" }));
    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-reasoned", expect.objectContaining({ kind: "refused", error: "OperatorSafeError: no openai key" }));
  });

  it("Run Now refuses a task whose previous run still executes in this process, even once its claim is freed", async () => {
    const finishers: Array<() => void> = [];
    schedulerService.initialize(() => new Promise((resolve) => finishers.push(() => resolve({ text: "done" }))));
    mockClaims.claimDueTasks.mockResolvedValue([claimed("t1")]);
    const ticking = schedulerService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The database would let it claim: the recovery freed the task after the run's deadline.
    mockClaims.claimManualRun.mockResolvedValue({ status: "claimed", claimed: { ...claimed("t1"), runId: "run-t1-again" } });

    expect(await schedulerService.runNow(task("t1"))).toBe("running");
    expect(mockClaims.claimManualRun).not.toHaveBeenCalled();
    // Another task is not held back by it.
    mockClaims.claimManualRun.mockResolvedValue({ status: "claimed", claimed: claimed("t2") });
    expect(await schedulerService.runNow(task("t2"))).toBe("started");
    await new Promise((resolve) => setTimeout(resolve, 20));

    for (const finish of finishers) finish();
    await ticking;
  });

  it("a run whose authority ended while it ran is an interruption, whatever text it returned", async () => {
    mockClaims.renewRunLease.mockResolvedValue(false);
    schedulerService.initialize(async (msg) => {
      // The renewal refused: the run's authority ends locally, the pipeline still returns.
      await (msg.authority as unknown as { renew(): Promise<void> }).renew();
      return { text: "raw, ungoverned" };
    });
    mockClaims.claimDueTasks.mockResolvedValue([claimed("t1")]);

    await schedulerService.tick();

    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-t1", expect.objectContaining({ kind: "interrupted" }));
  });

  it("Run Now answers with the claim's refusal, and starts nothing once shut down", async () => {
    schedulerService.initialize(vi.fn(async () => ({ text: "" })));
    mockClaims.claimManualRun.mockResolvedValueOnce({ status: "running" });
    expect(await schedulerService.runNow(task("t1"))).toBe("running");

    schedulerService.shutdown();
    expect(await schedulerService.runNow(task("t1"))).toBe("stopping");
    expect(mockClaims.claimManualRun).toHaveBeenCalledTimes(1);
  });

  // Mechanism: the run's lease and budget count from what the database had left at the claim.
  it("a Run Now whose claim waited longer than a lease starts with a valid authority", async () => {
    vi.useFakeTimers();
    try {
      let validAtStart: boolean | undefined;
      schedulerService.initialize(async (msg) => {
        validAtStart = msg.authority!.valid();
        return { text: "" };
      });
      // The claim waits (pool, the task's lock) longer than a whole lease, then commits fresh.
      mockClaims.claimManualRun.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ status: "claimed", claimed: claimed("t1") }), 950_000)),
      );

      const asked = schedulerService.runNow(task("t1"));
      await vi.advanceTimersByTimeAsync(950_000);
      expect(await asked).toBe("started");
      await vi.advanceTimersByTimeAsync(0);

      expect(validAtStart).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a Run Now whose claim ran out before its run could start is closed and answered expired", async () => {
    const handler = vi.fn(async () => ({ text: "" }));
    schedulerService.initialize(handler);
    mockClaims.claimManualRun.mockResolvedValue({ status: "claimed", claimed: { ...claimed("t1"), leaseRemainingMs: -5 } });

    expect(await schedulerService.runNow(task("t1"))).toBe("expired");

    expect(handler).not.toHaveBeenCalled();
    expect(mockClaims.settleRun).toHaveBeenCalledWith("run-t1", expect.objectContaining({ kind: "interrupted" }));
  });

  it("a run in flight at shutdown is waited for by the shutdown drain", async () => {
    let finish!: () => void;
    schedulerService.initialize(() => new Promise((resolve) => (finish = () => resolve({ text: "done" }))));
    mockClaims.claimDueTasks.mockResolvedValue([claimed("t1")]);
    const ticking = schedulerService.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));

    schedulerService.shutdown();
    let drained = false;
    const drain = drainBackgroundTurns(10_000).then(() => (drained = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(drained).toBe(false);

    finish();
    await drain;
    await ticking;
    expect(mockClaims.settleRun).toHaveBeenCalledTimes(1);
  });

  it("a tick after shutdown claims nothing", async () => {
    schedulerService.initialize(vi.fn());
    schedulerService.shutdown();
    await schedulerService.tick();
    expect(mockClaims.claimDueTasks).not.toHaveBeenCalled();
  });

  it("reports free slots and stuck rows in numbers", async () => {
    mockStore.countStuckRunning.mockResolvedValue(2);
    const h = await schedulerService.health();

    expect(h.maxConcurrent).toBe(3);
    expect(h.freeSlots).toBe(3 - h.inFlight);
    expect(h.stuckRunning).toBe(2);
    // No names of instances or tasks: the endpoint is unauthenticated.
    expect(JSON.stringify(h)).not.toContain("acme");
  });
});
