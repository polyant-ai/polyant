// SPDX-License-Identifier: AGPL-3.0-or-later

/** The renewal loop of a lease: when its holder learns the lease is lost. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/client.js", () => ({ db: {} }));

const { keepLeaseAlive } = await import("./work-lease.js");

const TTL = 1000;
const logs = { scope: "test", onLost: "lease lost", onError: () => "renewal failed" };

describe("keepLeaseAlive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps the signal live while every renewal is confirmed", async () => {
    const hold = keepLeaseAlive(TTL, async () => true, logs);
    await vi.advanceTimersByTimeAsync(TTL * 3);
    expect(hold.signal.aborted).toBe(false);
    hold.stop();
  });

  it("aborts the signal when a renewal is refused", async () => {
    const hold = keepLeaseAlive(TTL, async () => false, logs);
    await vi.advanceTimersByTimeAsync(TTL / 4);
    expect(hold.signal.aborted).toBe(true);
    expect(String(hold.signal.reason)).toContain("renewal refused");
    hold.stop();
  });

  it("aborts the signal when no renewal is confirmed for a whole lease", async () => {
    const hold = keepLeaseAlive(TTL, async () => { throw new Error("database unreachable"); }, logs);
    await vi.advanceTimersByTimeAsync(TTL * 0.75);
    expect(hold.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(TTL * 0.25);
    expect(hold.signal.aborted).toBe(true);
    expect(String(hold.signal.reason)).toContain("no renewal confirmed");
    hold.stop();
  });
});
