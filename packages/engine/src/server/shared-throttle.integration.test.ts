// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The throttle storage of two module copies over one Postgres: a shared
 * bucket (the credential routes') holds its limit whichever copy the requests
 * reach, while every other bucket stays counted in its own copy. Each copy
 * is a fresh module graph with its own Postgres client.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { deleteIdleThrottleBuckets } from "../analytics/cleanup.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-throttle-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const TTL = 60_000;
const LIMIT = 5;

async function aProcess() {
  vi.resetModules();
  const throttle = await import("./shared-throttle.js");
  const client = await import("../database/client.js");
  return {
    storage: new throttle.SharedThrottlerStorage(),
    shared: `${throttle.SHARED_THROTTLE_PREFIX}${MARKER}-${Math.random()}`,
    close: async () => { await client.queryClient.end(); await client.analyticsClient.end(); },
  };
}

const started: Array<Awaited<ReturnType<typeof aProcess>>> = [];

describe.skipIf(!DB_AVAILABLE)("shared throttle buckets (integration)", () => {
  afterEach(async () => {
    for (const p of started.splice(0)) await p.close();
  });

  afterAll(async () => {
    await queryClient`DELETE FROM throttle_buckets WHERE key LIKE ${"shared:" + MARKER + "%"}`;
  });

  it("a shared bucket's limit holds across two copies of the throttle", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    const key = a.shared;
    const hit = (p: typeof a) => p.storage.increment(key, TTL, LIMIT, TTL, "default");

    for (const p of [a, b, a, b, a]) expect((await hit(p)).isBlocked).toBe(false);
    const sixth = await hit(b);

    expect(sixth.totalHits).toBe(6);
    expect(sixth.isBlocked).toBe(true);
    expect(sixth.timeToBlockExpire).toBeGreaterThan(55);
    expect(sixth.timeToBlockExpire).toBeLessThanOrEqual(60);
    // Still blocked for the other caller.
    expect((await hit(a)).isBlocked).toBe(true);
  });

  it("every other bucket is counted by its own process", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    const key = `${MARKER}-local`;

    for (let i = 0; i < LIMIT; i++) await a.storage.increment(key, TTL, LIMIT, TTL, "default");
    const onB = await b.storage.increment(key, TTL, LIMIT, TTL, "default");

    expect(onB.totalHits).toBe(1);
    expect(onB.isBlocked).toBe(false);
    const rows = await queryClient`SELECT 1 FROM throttle_buckets WHERE key = ${key}`;
    expect(rows).toHaveLength(0);
  });

  it("a new window starts the count again, and the housekeeping drops idle buckets", async () => {
    const a = await aProcess();
    started.push(a);
    for (let i = 0; i < LIMIT + 1; i++) await a.storage.increment(a.shared, TTL, LIMIT, TTL, "default");
    await queryClient`UPDATE throttle_buckets SET window_ends_at = now() - interval '1 second',
      blocked_until = now() - interval '1 second' WHERE key = ${a.shared}`;

    const next = await a.storage.increment(a.shared, TTL, LIMIT, TTL, "default");
    expect(next.totalHits).toBe(1);
    expect(next.isBlocked).toBe(false);

    await queryClient`UPDATE throttle_buckets SET window_ends_at = now() - interval '1 second' WHERE key = ${a.shared}`;
    expect(await deleteIdleThrottleBuckets()).toBeGreaterThanOrEqual(1);
    expect(await queryClient`SELECT 1 FROM throttle_buckets WHERE key = ${a.shared}`).toHaveLength(0);
  });
});
