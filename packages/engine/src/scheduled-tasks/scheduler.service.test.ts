// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unit tests for packages/engine/src/scheduled-tasks/scheduler.service.ts
 *
 * Covers the lifecycle invariants of the singleton SchedulerService:
 * - start() throws when initialize() was not called.
 * - start() registers a setInterval and sets isRunning to true.
 * - shutdown() clears the interval and resets isRunning.
 * - tick() short-circuits when no due tasks.
 * - tick() respects MAX_CONCURRENT (3) — only schedules executable batch.
 * - the tick recovers runs whose lease expired, without counting a failure.
 * - the per-tick reaper fails runs past their own deadline, not past the default one.
 *
 * Uses vi.useFakeTimers() — no real setTimeout is exercised.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const { mockStore, mockRunLog, mockChannelManager } = vi.hoisted(() => ({
  mockStore: {
    claimDueTasks: vi.fn(),
    countDueTasks: vi.fn(),
    findExpiredRunLeases: vi.fn(),
    renewRunLease: vi.fn(),
    releaseRunLease: vi.fn(),
    markRunning: vi.fn(),
    markCompleted: vi.fn(),
    markFailed: vi.fn(),
    remove: vi.fn(),
    removeAfterRun: vi.fn(),
    update: vi.fn(),
    findStuckRunning: vi.fn(),
    countStuckRunning: vi.fn(),
    clearRunningMarker: vi.fn(),
  },
  mockRunLog: {
    createRun: vi.fn(),
    completeRun: vi.fn(),
    failRun: vi.fn(),
    failDanglingRuns: vi.fn(),
    findDanglingRuns: vi.fn(),
  },
  mockChannelManager: {
    sendOutbound: vi.fn(),
  },
}));

vi.mock("./store.js", () => mockStore);
vi.mock("./run-log.store.js", () => mockRunLog);
vi.mock("../channels/channel-manager.js", () => ({
  channelManager: mockChannelManager,
}));
const { mockConversationStore } = vi.hoisted(() => ({
  mockConversationStore: { ensureConversation: vi.fn(), appendMessages: vi.fn() },
}));
vi.mock("../conversations/index.js", () => ({ conversationStore: mockConversationStore }));
vi.mock("../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(async () => ({ status: "active" })),
}));
vi.mock("../activity-stream/emit-helpers.js", () => ({
  resolveInstanceMeta: vi.fn(async () => undefined),
}));
vi.mock("./schedule-utils.js", () => ({
  computeNextRun: vi.fn(() => new Date()),
  computeRetryDelay: vi.fn(() => 30_000),
  MAX_CONSECUTIVE_ERRORS: 5,
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------
import { schedulerService } from "./scheduler.service.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";

// The platform policies are a row; this suite has no database. The values are
// the shipped defaults, so the assertions read the same as before they moved.
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ schedulerOrphanGraceMs: 900_000, schedulerDefaultMaxRunMs: 1_800_000 }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
type MessageHandler = Parameters<typeof schedulerService.initialize>[0];

const noopHandler: MessageHandler = vi.fn(async () => ({
  text: "ok",
  outcome: { kind: "answered" } as const,
  toolCalls: [],
  usage: undefined,
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("SchedulerService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Suppress noisy console logs
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockStore.claimDueTasks.mockReset().mockResolvedValue([]);
    mockStore.countDueTasks.mockReset().mockResolvedValue(0);
    mockStore.findExpiredRunLeases.mockReset().mockResolvedValue([]);
    mockStore.renewRunLease.mockReset().mockResolvedValue(true);
    mockStore.releaseRunLease.mockReset().mockResolvedValue(undefined);
    mockStore.markRunning.mockReset().mockResolvedValue(new Date());
    mockStore.markCompleted.mockReset().mockResolvedValue(new Date());
    mockStore.removeAfterRun.mockReset().mockResolvedValue(true);
    mockStore.markFailed.mockReset().mockResolvedValue(true);
    mockRunLog.createRun.mockReset().mockResolvedValue("run-1");
    mockRunLog.completeRun.mockReset().mockResolvedValue(undefined);
    mockRunLog.failRun.mockReset().mockResolvedValue(undefined);
    mockRunLog.failDanglingRuns.mockReset().mockResolvedValue(0);
    mockRunLog.findDanglingRuns.mockReset().mockResolvedValue([]);
    mockStore.findStuckRunning.mockReset().mockResolvedValue([]);
    mockStore.countStuckRunning.mockReset().mockResolvedValue(0);
    mockStore.clearRunningMarker.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    // Ensure shutdown so no timer leaks between tests
    schedulerService.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // -----------------------------------------------------------------------
  // start() / shutdown() lifecycle
  // -----------------------------------------------------------------------
  describe("start / shutdown", () => {
    it("start() throws if initialize() was not called", async () => {
      // Reset internal state by accessing the singleton fresh: shutdown first
      schedulerService.shutdown();
      // Force-clear messageHandler by setting via initialize(null as any) isn't possible;
      // however on a fresh module load it's null. Since we share the singleton across tests,
      // we test the negative path by inspecting that initialize() is required for start().
      // Use the internal field reset via a fresh import would be cleaner — but the singleton
      // pattern means we just verify the documented contract here when never initialized.
      // To make this deterministic across test order, we re-set messageHandler to null via
      // a typed cast on the internal field.
      (schedulerService as unknown as { messageHandler: unknown }).messageHandler = null;

      await expect(schedulerService.start()).rejects.toThrow(
        "SchedulerService: initialize() must be called before start()",
      );
    });

    it("start() registers a setInterval and marks isRunning=true", async () => {
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      schedulerService.initialize(noopHandler);

      await schedulerService.start();

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      // TICK_INTERVAL_MS = 30_000
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      expect(schedulerService.isRunning).toBe(true);
    });

    it("runs nothing and rewrites no row at boot: overdue tasks wait for the tick", async () => {
      // A process booting during a deploy must not run, or push forward, tasks another
      // is about to serve. The tick serves the overdue ones, oldest first.
      schedulerService.initialize(noopHandler);

      await schedulerService.start();

      expect(mockStore.claimDueTasks).not.toHaveBeenCalled();
      expect(mockStore.markRunning).not.toHaveBeenCalled();
      expect(mockStore.update).not.toHaveBeenCalled();
      expect(mockStore.clearRunningMarker).not.toHaveBeenCalled();
      expect(noopHandler).not.toHaveBeenCalled();
    });

    it("shutdown() clears the interval and sets isRunning=false", async () => {
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
      schedulerService.initialize(noopHandler);
      await schedulerService.start();

      schedulerService.shutdown();

      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(schedulerService.isRunning).toBe(false);
    });

    it("a run in flight at shutdown is waited for by the shutdown drain, then completes", async () => {
      let finish!: () => void;
      schedulerService.initialize(() => new Promise((resolve) => {
        finish = () => resolve({ text: "done", outcome: { kind: "answered" } });
      }));
      mockStore.claimDueTasks.mockResolvedValue([{
        id: "task-live", name: "live", instanceId: "acme", schedule: { type: "cron", expression: "0 6 * * *" },
        prompt: "noop", keepHistory: false, deleteAfterRun: false, maxRetries: 3, consecutiveErrors: 0,
      }]);
      const ticking = schedulerService.tick();
      await vi.advanceTimersByTimeAsync(0);

      schedulerService.shutdown();
      let drainEnded = false;
      const drained = drainBackgroundTurns(10_000).then((outcome) => {
        drainEnded = true;
        return outcome;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(drainEnded).toBe(false);
      expect(mockStore.markCompleted).not.toHaveBeenCalled();

      finish();
      await expect(drained).resolves.toEqual({ pending: 0 });
      await ticking;
      expect(mockStore.markCompleted).toHaveBeenCalledWith("task-live", expect.any(String), expect.any(Date), expect.any(Object));
    });

    it("shutdown() when not started is a safe no-op (does not throw)", () => {
      // After the prior shutdown in afterEach, calling again should not crash
      expect(() => schedulerService.shutdown()).not.toThrow();
      expect(schedulerService.isRunning).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // tick()
  // -----------------------------------------------------------------------
  describe("tick", () => {
    it("returns immediately when there are no due tasks", async () => {
      schedulerService.initialize(noopHandler);
      mockStore.claimDueTasks.mockResolvedValue([]);

      await schedulerService.tick();

      expect(mockStore.claimDueTasks).toHaveBeenCalledTimes(1);
      expect(noopHandler).not.toHaveBeenCalled();
    });

    it("returns immediately when messageHandler is null", async () => {
      (schedulerService as unknown as { messageHandler: unknown }).messageHandler = null;

      await schedulerService.tick();

      expect(mockStore.claimDueTasks).not.toHaveBeenCalled();
    });

    it("claims at most the free slots, under a lease of the installation's orphan grace", async () => {
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.claimDueTasks).toHaveBeenCalledWith(expect.any(Date), 3, { leaseTtlMs: 900_000, skip: [] });
    });

    it("renews the lease of a running task every quarter of its TTL, and stops and releases it when it ends", async () => {
      let finish!: () => void;
      schedulerService.initialize(() => new Promise((resolve) => {
        finish = () => resolve({ text: "", outcome: { kind: "answered" } });
      }));
      mockStore.claimDueTasks.mockResolvedValue([{
        id: "task-long", name: "long", instanceId: "acme", schedule: { type: "cron", expression: "0 6 * * *" },
        prompt: "noop", keepHistory: false, deleteAfterRun: false, maxRetries: 3, consecutiveErrors: 0,
      }]);

      const ticking = schedulerService.tick();
      await vi.advanceTimersByTimeAsync(900_000);
      expect(mockStore.renewRunLease).toHaveBeenCalledTimes(4);
      expect(mockStore.renewRunLease).toHaveBeenCalledWith("task-long", expect.any(Date), 900_000);

      expect(mockStore.releaseRunLease).not.toHaveBeenCalled();

      finish();
      await ticking;
      await vi.advanceTimersByTimeAsync(900_000);
      expect(mockStore.renewRunLease).toHaveBeenCalledTimes(4);
      // The ended run gives its lease back under the claim it renewed it with.
      const renewedClaim = mockStore.renewRunLease.mock.calls[0][1];
      expect(mockStore.releaseRunLease).toHaveBeenCalledWith("task-long", renewedClaim);
    });
  });

  // -----------------------------------------------------------------------
  // A freed slot is refilled before the next tick
  // -----------------------------------------------------------------------
  describe("refill of freed slots", () => {
    const RUN_MS = 1_000;
    const dueTasks = (n: number) => Array.from({ length: n }, (_, i) => ({
      id: `task-${i}`, name: `t${i}`, instanceId: "acme", schedule: { type: "cron", expression: "0 6 * * *" },
      prompt: "noop", keepHistory: false, deleteAfterRun: false, maxRetries: 3, consecutiveErrors: 0,
    }));
    /** Runs in progress, the most there were at once, and the tasks run, in order. */
    let inFlight = 0;
    let peak = 0;
    let ran: string[] = [];

    /** Start the scheduler over a store holding `due`, oldest first; every run lasts `durationOf(id)`. */
    async function startWith(due: ReturnType<typeof dueTasks>, durationOf: (id: string) => number = () => RUN_MS) {
      inFlight = 0;
      peak = 0;
      ran = [];
      mockStore.claimDueTasks.mockImplementation(async (_now: Date, limit: number) => {
        // A claim takes time, so passes that overlapped would each count the same free slots.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return due.splice(0, limit);
      });
      schedulerService.initialize(async (msg) => {
        const id = String(msg.metadata?.scheduledTaskId);
        ran.push(id);
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, durationOf(id)));
        inFlight--;
        return { text: "", outcome: { kind: "answered" } };
      });
      await schedulerService.start();
    }

    // The scheduler is shared by the file: let the runs still going end and free their slots.
    afterEach(async () => {
      schedulerService.shutdown();
      await vi.advanceTimersByTimeAsync(30_000);
    });

    it("serves a backlog of short runs within one tick, oldest first, never above three at once", async () => {
      await startWith(dueTasks(10));

      await vi.advanceTimersByTimeAsync(30_000 + 4 * (RUN_MS + 100));

      expect(ran).toEqual(dueTasks(10).map((task) => task.id));
      expect(peak).toBe(3);
    });

    it("gives a freed slot to the next task while longer runs still hold theirs", async () => {
      await startWith(dueTasks(5), (id) => (id === "task-0" ? RUN_MS : 20_000));

      await vi.advanceTimersByTimeAsync(30_000 + RUN_MS + 100);

      expect(ran).toEqual(["task-0", "task-1", "task-2", "task-3"]);
      expect(peak).toBe(3);
    });

    it("does not claim again once nothing is due", async () => {
      await startWith(dueTasks(1));

      await vi.advanceTimersByTimeAsync(59_000);

      // The tick's claim, then one look when the run ended.
      expect(mockStore.claimDueTasks).toHaveBeenCalledTimes(2);
    });

    it("claims nothing for a run that ends after shutdown", async () => {
      await startWith(dueTasks(6));
      await vi.advanceTimersByTimeAsync(30_000 + 100);

      schedulerService.shutdown();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockStore.claimDueTasks).toHaveBeenCalledTimes(1);
      expect(ran).toEqual(["task-0", "task-1", "task-2"]);
    });

    it("keeps refilling after a claim that failed", async () => {
      await startWith(dueTasks(2));
      mockStore.claimDueTasks.mockRejectedValueOnce(new Error("connection lost"));

      await vi.advanceTimersByTimeAsync(60_000 + RUN_MS + 100);

      expect(ran).toEqual(["task-0", "task-1"]);
    });
  });

  // -----------------------------------------------------------------------
  // Crash-safety: runs whose lease expired
  // -----------------------------------------------------------------------
  describe("recovery of interrupted runs", () => {
    const orphan = (over: Record<string, unknown> = {}) => ({
      id: "task-orphan",
      name: "daily",
      instanceId: "acme",
      schedule: { type: "cron", expression: "0 6 * * *" },
      lastRunStatus: "running",
      updatedAt: new Date(Date.now() - 60_000),
      lastRunAt: new Date(Date.now() - 60_000),
      maxRunMs: null,
      keepHistory: false,
      deleteAfterRun: false,
      maxRetries: 3,
      consecutiveErrors: 0,
      ...over,
    });

    it("clears the running marker and closes the dangling run, before claiming work", async () => {
      // The claim skips rows marked `running`, so a recovery that ran after it would
      // leave exactly the interrupted tasks unserved for another tick.
      const calls: string[] = [];
      mockStore.findExpiredRunLeases.mockResolvedValue([orphan()]);
      mockStore.clearRunningMarker.mockImplementation(async () => {
        calls.push("clearRunningMarker");
        return ["task-orphan"];
      });
      mockRunLog.findDanglingRuns.mockResolvedValue([{ id: "run-orphan", taskId: "task-orphan" }]);
      mockStore.claimDueTasks.mockImplementation(async () => {
        calls.push("claimDueTasks");
        return [];
      });

      schedulerService.initialize(noopHandler);
      await schedulerService.tick();

      expect(calls).toEqual(["clearRunningMarker", "claimDueTasks"]);
      expect(mockRunLog.failDanglingRuns).toHaveBeenCalledWith(["run-orphan"], expect.stringContaining("interrupted"));
    });

    it("clears only the claim it read, and closes only the runs it observed before clearing", async () => {
      // Once the marker is cleared a concurrent claim may take the task for a new run B.
      // Recovery must neither clear B's marker nor close B's run-log row, so it names
      // the claim it read and reads the dangling runs while the marker still holds.
      const task = orphan();
      const calls: string[] = [];
      mockStore.findExpiredRunLeases.mockResolvedValue([task]);
      mockRunLog.findDanglingRuns.mockImplementation(async () => {
        calls.push("findDanglingRuns");
        return [{ id: "run-a", taskId: "task-orphan" }];
      });
      mockStore.clearRunningMarker.mockImplementation(async () => {
        calls.push("clearRunningMarker");
        return ["task-orphan"];
      });
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.clearRunningMarker).toHaveBeenCalledWith([{ id: "task-orphan", claim: task.lastRunAt }]);
      expect(calls).toEqual(["findDanglingRuns", "clearRunningMarker"]);
      expect(mockRunLog.failDanglingRuns).toHaveBeenCalledWith(["run-a"], expect.any(String));
    });

    it("does NOT count a failure for an interrupted run", async () => {
      // An interrupted run is a deploy's fault, not the task's: counting it would burn a
      // retry, push `nextRunAt` away, and after enough deploys disable the task outright.
      mockStore.findExpiredRunLeases.mockResolvedValue([orphan()]);
      mockStore.clearRunningMarker.mockResolvedValue(["task-orphan"]);

      schedulerService.initialize(noopHandler);
      await schedulerService.tick();

      expect(mockStore.markFailed).not.toHaveBeenCalled();
    });

    it("closes only rows whose running marker was actually cleared", async () => {
      mockStore.findExpiredRunLeases.mockResolvedValue([orphan()]);
      mockStore.clearRunningMarker.mockResolvedValue([]);
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockRunLog.failDanglingRuns).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Crash-safety: the per-tick reaper
  // -----------------------------------------------------------------------
  describe("reaper", () => {
    const runningFor = (ms: number, maxRunMs: number | null = null) => ({
      id: "task-hung",
      name: "weekly",
      instanceId: "acme",
      schedule: { type: "cron", expression: "0 8 * * 1" },
      lastRunStatus: "running",
      updatedAt: new Date(Date.now() - ms),
      lastRunAt: new Date(Date.now() - ms),
      maxRunMs,
      keepHistory: false,
      deleteAfterRun: false,
      maxRetries: 3,
      consecutiveErrors: 0,
    });

    it("fails a run past its deadline, and counts it as a failure", async () => {
      // Here the failure IS the task's own behaviour: it had its declared time and did not
      // finish, so the retry backoff is the right response.
      mockStore.findStuckRunning.mockResolvedValue([runningFor(31 * 60_000)]);
      mockRunLog.findDanglingRuns.mockResolvedValue([{ id: "run-hung", taskId: "task-hung" }]);
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.markFailed).toHaveBeenCalledWith("task-hung", expect.stringContaining("orphaned"), expect.anything());
      expect(mockRunLog.failDanglingRuns).toHaveBeenCalledWith(["run-hung"], expect.stringContaining("orphaned"));
    });

    it("fails only the claim it read, and leaves the run log alone when the row moved on", async () => {
      // Between the read and the write the hung run may have finished and the
      // task been claimed again by a concurrent claim. The reaper must not fail
      // that newer claim, nor close its run as orphaned.
      const hung = runningFor(31 * 60_000);
      mockStore.findStuckRunning.mockResolvedValue([hung]);
      mockStore.markFailed.mockResolvedValue(false);
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.markFailed).toHaveBeenCalledWith("task-hung", expect.any(String), hung.lastRunAt);
      expect(mockRunLog.failDanglingRuns).not.toHaveBeenCalled();
    });

    it("leaves a run alone while it is inside its deadline", async () => {
      mockStore.findStuckRunning.mockResolvedValue([runningFor(60_000)]);
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.markFailed).not.toHaveBeenCalled();
    });

    it("honours a per-task deadline SHORTER than the default", async () => {
      // The regression this pins: bounding the scan by the default deadline would have been
      // faster and would have ignored every stricter per-task deadline until the default
      // had elapsed. So the scan reads every running row and checks each against its own.
      mockStore.findStuckRunning.mockResolvedValue([runningFor(2 * 60_000, 60_000)]);
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(mockStore.markFailed).toHaveBeenCalledWith("task-hung", expect.stringContaining("60000 ms"), expect.anything());
    });

    it("runs before the due-task claim, so a reaped row can run in the same tick", async () => {
      const calls: string[] = [];
      mockStore.findStuckRunning.mockImplementation(async () => {
        calls.push("reap");
        return [];
      });
      mockStore.claimDueTasks.mockImplementation(async () => {
        calls.push("due");
        return [];
      });
      schedulerService.initialize(noopHandler);

      await schedulerService.tick();

      expect(calls).toEqual(["reap", "due"]);
    });
  });

  // -----------------------------------------------------------------------
  // Observability: the failure here is the absence of success
  // -----------------------------------------------------------------------
  describe("outbound delivery", () => {
    const outboundTask = (channel: string, target: string) => ({
      id: "task-out",
      name: "reminder",
      instanceId: "acme",
      schedule: { type: "cron", expression: "0 9 * * *" },
      prompt: "remind",
      outboundChannel: channel,
      outboundTarget: target,
      keepHistory: true,
      enabled: true,
      deleteAfterRun: false,
      maxRetries: 3,
      consecutiveErrors: 0,
    });

    /** Run Now answers once the run is claimed; the run's lease is released when it ends. */
    async function runToEnd(task: unknown): Promise<void> {
      expect(await schedulerService.runNow(task as never)).toBe("started");
      await vi.waitFor(() => expect(mockStore.releaseRunLease).toHaveBeenCalled());
    }

    beforeEach(() => {
      mockConversationStore.ensureConversation.mockReset().mockResolvedValue({ created: true });
      mockConversationStore.appendMessages.mockReset().mockResolvedValue(undefined);
      mockChannelManager.sendOutbound.mockReset().mockResolvedValue(undefined);
    });

    it("fails a manual run without sending the missing-key warning or deleting the task", async () => {
      schedulerService.initialize(async () => ({
        text: "warning", outcome: { kind: "failed", reason: "missing_provider_key" },
      }));
      await runToEnd({ ...outboundTask("slack", "C1"), schedule: { type: "one-shot", runAt: new Date().toISOString() }, deleteAfterRun: true });

      expect(mockStore.markFailed).toHaveBeenCalledWith("task-out", "missing_provider_key", expect.any(Date));
      expect(mockRunLog.failRun).toHaveBeenCalledWith("run-1", "missing_provider_key");
      expect(mockStore.markCompleted).not.toHaveBeenCalled();
      expect(mockStore.removeAfterRun).not.toHaveBeenCalled();
      expect(mockChannelManager.sendOutbound).not.toHaveBeenCalled();
    });

    it("records the delivered message in the contact's conversation, keyed as their replies are", async () => {
      // The contact's reply arrives on `+39…` and is keyed `acme:whatsapp:+39…` by the
      // inbound pipeline; the reminder it answers must be in that same conversation.
      schedulerService.initialize(noopHandler);
      await runToEnd(outboundTask("whatsapp", "whatsapp:+393331234567"));

      expect(mockChannelManager.sendOutbound).toHaveBeenCalledWith(
        "acme", "whatsapp", "whatsapp:+393331234567", "ok", { throwOnSuppressed: true },
      );
      expect(mockConversationStore.ensureConversation).toHaveBeenCalledWith(
        "acme:whatsapp:+393331234567",
        "acme",
        expect.objectContaining({ channel: "whatsapp", userIdentifier: "+393331234567" }),
      );
      expect(mockConversationStore.appendMessages).toHaveBeenCalledWith("acme:whatsapp:+393331234567", [
        expect.objectContaining({ role: "assistant", content: "ok" }),
      ]);
    });

    it("keys the conversation on the id the adapter reports for the delivery", async () => {
      mockChannelManager.sendOutbound.mockResolvedValue({ channelId: "D0DM42" });
      schedulerService.initialize(noopHandler);

      await runToEnd(outboundTask("slack", "U0USER1"));

      expect(mockConversationStore.appendMessages).toHaveBeenCalledWith("acme:slack:D0DM42", expect.any(Array));
    });

    it("a run whose lease is lost while its turn runs cancels the turn and delivers nothing", async () => {
      let seen: AbortSignal | undefined;
      const losingHandler: MessageHandler = vi.fn(async (_msg, signal?: AbortSignal) => {
        seen = signal;
        // Another holder took the run: the next renewal is refused.
        mockStore.renewRunLease.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(900_000 / 4);
        return { text: "ok", outcome: { kind: "answered" } as const };
      });
      schedulerService.initialize(losingHandler);

      await runToEnd({ ...outboundTask("whatsapp", "+393331234567"), schedule: { type: "one-shot", runAt: new Date().toISOString() }, deleteAfterRun: true });

      expect(seen?.aborted).toBe(true);
      expect(mockStore.markCompleted).not.toHaveBeenCalled();
      expect(mockStore.removeAfterRun).not.toHaveBeenCalled();
      expect(mockRunLog.completeRun).not.toHaveBeenCalled();
      expect(mockChannelManager.sendOutbound).not.toHaveBeenCalled();
      expect(mockConversationStore.appendMessages).not.toHaveBeenCalled();
    });

    it("does not consume retries when a handler throws after losing its lease", async () => {
      const losingHandler: MessageHandler = vi.fn(async () => {
        mockStore.renewRunLease.mockResolvedValue(false);
        await vi.advanceTimersByTimeAsync(900_000 / 4);
        throw new Error("aborted");
      });
      schedulerService.initialize(losingHandler);
      await runToEnd(outboundTask("whatsapp", "+393331234567"));
      expect(mockStore.markFailed).not.toHaveBeenCalled();
    });

    it("a run that lost its claim before completing delivers nothing and records nothing (#822)", async () => {
      // `markCompleted` refused this run's claim: the task was freed and claimed again,
      // and that run delivers. A second send would reach the recipient twice.
      mockStore.markCompleted.mockResolvedValue(null);
      schedulerService.initialize(noopHandler);

      await runToEnd(outboundTask("whatsapp", "+393331234567"));

      expect(mockChannelManager.sendOutbound).not.toHaveBeenCalled();
      expect(mockConversationStore.appendMessages).not.toHaveBeenCalled();
      // Its run-log row says it delivered nothing, never success.
      expect(mockRunLog.completeRun).not.toHaveBeenCalled();
      expect(mockRunLog.failRun).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("not delivered"));
    });

    it("records nothing when the delivery fails or is suppressed", async () => {
      mockChannelManager.sendOutbound.mockRejectedValue(new Error("Outbound suppressed by recipient opt-out"));
      schedulerService.initialize(noopHandler);

      await runToEnd(outboundTask("whatsapp", "+393331234567"));

      expect(mockConversationStore.appendMessages).not.toHaveBeenCalled();
    });
  });

  describe("Run Now", () => {
    const manualTask = (id: string, fields: Record<string, unknown> = {}) => ({
      id, name: id, instanceId: "acme", schedule: { type: "cron", expression: "0 6 * * *" },
      prompt: "noop", enabled: true, keepHistory: false, deleteAfterRun: false, maxRetries: 3, consecutiveErrors: 0,
      ...fields,
    });

    it("runs a disabled task, as it always did", async () => {
      schedulerService.initialize(noopHandler);
      expect(await schedulerService.runNow(manualTask("t-off", { enabled: false }) as never)).toBe("started");
      await vi.waitFor(() => expect(mockStore.releaseRunLease).toHaveBeenCalled());
    });

    it("two Run Now requests in one process claim the task once", async () => {
      schedulerService.initialize(noopHandler);
      let claim!: (at: Date | null) => void;
      mockStore.markRunning.mockReturnValueOnce(new Promise((resolve) => { claim = resolve; }));

      const first = schedulerService.runNow(manualTask("t-twice") as never);
      const second = schedulerService.runNow(manualTask("t-twice") as never);
      await vi.advanceTimersByTimeAsync(0);
      claim(new Date());

      expect(await Promise.all([first, second])).toEqual(["started", "running"]);
      expect(mockStore.markRunning).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(mockStore.releaseRunLease).toHaveBeenCalled());
    });

    it("a Run Now that loses the claim leaves the entry of the run that took it", async () => {
      const finishers: Array<() => void> = [];
      schedulerService.initialize(() => new Promise((resolve) => {
        finishers.push(() => resolve({ text: "done", outcome: { kind: "answered" } }));
      }));
      let claim!: (at: Date | null) => void;
      mockStore.markRunning.mockReturnValueOnce(new Promise((resolve) => { claim = resolve; }));
      const manual = schedulerService.runNow(manualTask("t-own") as never);
      await vi.advanceTimersByTimeAsync(0);

      // The tick claims the task in the database first; Run Now's claim then fails.
      mockStore.claimDueTasks.mockResolvedValue([manualTask("t-own")]);
      const ticking = schedulerService.tick();
      await vi.advanceTimersByTimeAsync(0);
      claim(null);
      expect(await manual).toBe("running");

      // The tick's run still executes here: a new Run Now is refused in memory.
      mockStore.markRunning.mockResolvedValue(new Date());
      expect(await schedulerService.runNow(manualTask("t-own") as never)).toBe("running");
      expect(mockStore.markRunning).toHaveBeenCalledTimes(1);

      for (const finish of finishers) finish();
      await ticking;
    });

    it("a Run Now refused by an orphan's marker answers running, and the next tick recovers the orphan", async () => {
      schedulerService.initialize(noopHandler);
      let claim!: (at: Date | null) => void;
      mockStore.markRunning.mockReturnValueOnce(new Promise((resolve) => { claim = resolve; }));
      const manual = schedulerService.runNow(manualTask("t-orphan") as never);
      await vi.advanceTimersByTimeAsync(0);

      const orphanClaim = new Date(Date.now() - 600_000);
      // The orphan is past its lease AND past its deadline: both queries return it.
      const orphan = [{ ...manualTask("t-orphan"), lastRunAt: orphanClaim, updatedAt: orphanClaim, maxRunMs: 60_000 }];
      // While Run Now holds its reservation, neither recovery nor the reaper touch it.
      mockStore.findExpiredRunLeases.mockResolvedValue(orphan);
      mockStore.findStuckRunning.mockResolvedValue(orphan);
      await schedulerService.tick();
      expect(mockStore.clearRunningMarker).not.toHaveBeenCalled();
      expect(mockStore.markFailed).not.toHaveBeenCalled();

      // The orphan's marker refuses the claim: 409, and the reservation is dropped.
      claim(null);
      expect(await manual).toBe("running");
      mockStore.clearRunningMarker.mockResolvedValueOnce(["t-orphan"]);
      await schedulerService.tick();
      expect(mockStore.clearRunningMarker).toHaveBeenCalledWith([{ id: "t-orphan", claim: orphanClaim }]);
    });

    it("the reaper still fails a Run Now run executing here past its deadline", async () => {
      // Hung until the end of the test, then let go: a run left hanging here would hold
      // its slot and the shutdown drain in the tests that follow it.
      let finish!: () => void;
      schedulerService.initialize(() => new Promise((resolve) => {
        finish = () => resolve({ text: "done", outcome: { kind: "answered" } });
      }));
      const claimedAt = new Date(Date.now() - 600_000);
      mockStore.markRunning.mockResolvedValueOnce(claimedAt);
      expect(await schedulerService.runNow(manualTask("t-hung", { maxRunMs: 60_000 }) as never)).toBe("started");
      await vi.advanceTimersByTimeAsync(0);

      mockStore.findStuckRunning.mockResolvedValue([
        { ...manualTask("t-hung", { maxRunMs: 60_000 }), lastRunAt: claimedAt, updatedAt: claimedAt },
      ]);
      await schedulerService.tick();
      expect(mockStore.markFailed).toHaveBeenCalledWith("t-hung", expect.stringContaining("orphaned"), claimedAt);

      finish();
      await vi.waitFor(() => expect(mockStore.releaseRunLease).toHaveBeenCalled());
    });

    it("refuses a task whose previous run still executes in this process, even once its claim is freed", async () => {
      const finishers: Array<() => void> = [];
      schedulerService.initialize(() => new Promise((resolve) => {
        finishers.push(() => resolve({ text: "done", outcome: { kind: "answered" } }));
      }));
      mockStore.claimDueTasks.mockResolvedValue([manualTask("t1")]);
      const ticking = schedulerService.tick();
      await vi.advanceTimersByTimeAsync(0);
      // The database would let it claim: the reaper failed the run past its deadline.
      mockStore.markRunning.mockResolvedValue(new Date());

      expect(await schedulerService.runNow(manualTask("t1") as never)).toBe("running");
      expect(mockStore.markRunning).not.toHaveBeenCalled();
      // Another task is not held back by it.
      expect(await schedulerService.runNow(manualTask("t2") as never)).toBe("started");
      await vi.advanceTimersByTimeAsync(0);

      for (const finish of finishers) finish();
      await ticking;
      await vi.waitFor(() => expect(mockStore.releaseRunLease).toHaveBeenCalledTimes(2));
    });

    it("answers that the task is running when another run holds its claim", async () => {
      const handler = vi.fn(noopHandler);
      schedulerService.initialize(handler);
      mockStore.markRunning.mockResolvedValue(null);

      expect(await schedulerService.runNow(manualTask("t-held") as never)).toBe("running");
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("health", () => {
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
});
