// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueJob, inProcessJobBackend, registerJobKind, setJobBackend, type JobKind } from "./jobs.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";

/** A job whose run waits until the test lets it finish. */
function gatedKind(kind: string, concurrency: number, extra: Partial<JobKind<number>> = {}) {
  const started: number[] = [];
  const finish: Array<() => void> = [];
  let inFlight = 0;
  let peak = 0;
  const definition: JobKind<number> = {
    kind,
    concurrency,
    run: async (n) => {
      started.push(n);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => finish.push(resolve));
      inFlight--;
    },
    ...extra,
  };
  registerJobKind(definition);
  return { started, finish, peak: () => peak };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  setJobBackend(inProcessJobBackend());
  vi.useRealTimers();
});

describe("in-process job backend", () => {
  // A bundle import queues every document at once; each pass holds its
  // embeddings in memory and keeps provider calls in flight.
  it("runs at most the kind's concurrency at once and runs every job", async () => {
    const jobs = gatedKind("test.limit", 2);
    for (let i = 0; i < 5; i++) await enqueueJob("test.limit", i);
    await tick();
    expect(jobs.started).toEqual([0, 1]);

    while (jobs.started.length < 5 || jobs.finish.length > 0) {
      jobs.finish.shift()?.();
      await tick();
    }

    expect(jobs.started).toEqual([0, 1, 2, 3, 4]);
    expect(jobs.peak()).toBe(2);
  });

  // The recovery fails a document nobody touched for minutes; a document
  // waiting for its turn is not abandoned.
  it("reports a waiting job every minute until it starts", async () => {
    vi.useFakeTimers();
    const whileWaiting = vi.fn(async () => {});
    const jobs = gatedKind("test.waiting", 1, { whileWaiting });
    await enqueueJob("test.waiting", 1);
    await enqueueJob("test.waiting", 2);
    await vi.advanceTimersByTimeAsync(3 * 60_000);

    expect(whileWaiting).toHaveBeenCalledTimes(3);
    expect(whileWaiting).toHaveBeenCalledWith(2);

    jobs.finish.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    whileWaiting.mockClear();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(jobs.started).toEqual([1, 2]);
    expect(whileWaiting).not.toHaveBeenCalled();
    jobs.finish.shift()!();
  });

  it("reports a failed job to its kind once, with the error, and frees the slot", async () => {
    const onFailed = vi.fn(async () => {});
    let runs = 0;
    registerJobKind<string>({
      kind: "test.fail",
      concurrency: 1,
      maxAttempts: 3,
      run: async (payload) => {
        runs++;
        if (payload === "bad") throw new Error("boom");
      },
      onFailed,
    });

    await enqueueJob("test.fail", "bad");
    await enqueueJob("test.fail", "good");
    await tick();
    await tick();

    expect(runs).toBe(2);
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed).toHaveBeenCalledWith("bad", expect.objectContaining({ message: "boom" }));
  });

  // Nothing survives the process: a job still waiting for its slot when the
  // process stops is lost unless shutdown waits for it too.
  it("keeps shutdown waiting for a job from the moment it is queued until it ends", async () => {
    const jobs = gatedKind("test.shutdown", 1);
    await enqueueJob("test.shutdown", 1);
    await enqueueJob("test.shutdown", 2);
    await tick();

    expect(await drainBackgroundTurns(20)).toEqual({ pending: 2 });
    jobs.finish.shift()!();
    await tick();
    jobs.finish.shift()!();
    expect(await drainBackgroundTurns(1_000)).toEqual({ pending: 0 });
  });

  it("hands the job the bytes it was queued with", async () => {
    const seen: Array<Buffer | undefined> = [];
    registerJobKind({ kind: "test.input", concurrency: 1, run: async (_p, ctx) => void seen.push(ctx.input) });

    await enqueueJob("test.input", {}, { input: Buffer.from("file") });
    await tick();

    expect(seen.map((b) => b?.toString())).toEqual(["file"]);
  });
});

describe("enqueueJob", () => {
  it("sends the job to the backend that replaced the default", async () => {
    const run = vi.fn(async () => {});
    registerJobKind({ kind: "test.backend", concurrency: 1, run });
    const enqueue = vi.fn(async () => {});
    setJobBackend({ enqueue });

    await enqueueJob("test.backend", { a: 1 }, { dedupeKey: "k" });
    await tick();

    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: "test.backend" }), { a: 1 }, { dedupeKey: "k" });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a kind nobody registered", async () => {
    await expect(enqueueJob("test.unknown", {})).rejects.toThrow('No job kind "test.unknown" is registered');
  });
});
