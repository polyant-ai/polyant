// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A work lease against a real Postgres: renewal never extends an expired lease,
 * and a body whose lease another process takes is aborted. Only the renewal
 * timer is faked, so every time the lease is judged by is the database clock.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { acquireLease, renewLease, withLease, WORK_LEASE_TTL_MS } from "./work-lease.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const KEY = `itest-work-lease-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

const clear = () => queryClient`DELETE FROM work_leases WHERE key = ${KEY}`;

describe.skipIf(!DB_AVAILABLE)("work lease (integration)", () => {
  beforeEach(clear);
  afterEach(() => vi.useRealTimers());
  afterAll(clear);

  it("does not renew a lease that has expired, even when nobody took it", async () => {
    const owner = await acquireLease(KEY);
    expect(owner).not.toBeNull();
    await queryClient`UPDATE work_leases SET expires_at = now() - interval '1 second' WHERE key = ${KEY}`;

    expect(await renewLease(KEY, owner!)).toBe(false);
    const [row] = await queryClient<{ live: boolean }[]>`SELECT expires_at > now() AS live FROM work_leases WHERE key = ${KEY}`;
    expect(row!.live).toBe(false);
  });

  it("renews a live lease", async () => {
    const owner = await acquireLease(KEY);
    expect(await renewLease(KEY, owner!)).toBe(true);
  });

  it("aborts the body when another process takes its lease, and records no completed run", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let seen: AbortSignal | undefined;

    const run = withLease(KEY, { everyMs: 60_000 }, async (_owner, signal) => {
      seen = signal;
      started();
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => resolve());
        // A body never aborted fails here instead of hanging the suite.
        setTimeout(() => reject(new Error("the body was never aborted")), 5000);
      });
    });
    await running;
    // Another process takes the lease, as it would once this one's had expired.
    await queryClient`UPDATE work_leases SET owner = gen_random_uuid()::text, expires_at = now() + interval '5 minutes'
      WHERE key = ${KEY}`;
    await vi.advanceTimersByTimeAsync(WORK_LEASE_TTL_MS / 4);

    await expect(run).resolves.toBe(true);
    expect(seen?.aborted).toBe(true);
    const [row] = await queryClient<{ owner: string | null; last_done_at: Date | null }[]>`
      SELECT owner, last_done_at FROM work_leases WHERE key = ${KEY}`;
    // The other process's lease is left alone, and this run is not recorded as done.
    expect(row!.owner).not.toBeNull();
    expect(row!.last_done_at).toBeNull();
  });
});
