// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two engine processes over one Postgres: an invalidation made in one reaches
 * the other through LISTEN/NOTIFY. Each process is a fresh module graph with
 * its own Postgres client. Self-skips without a database.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { resolveDatabaseAvailability } from "./test-db.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();

async function aProcess() {
  vi.resetModules();
  const bus = await import("./cache-invalidation.js");
  const { queryClient } = await import("./client.js");
  return { bus, queryClient };
}

const started: Array<Awaited<ReturnType<typeof aProcess>>> = [];

describe.skipIf(!DB_AVAILABLE)("shared cache invalidation over Postgres (integration)", () => {
  afterEach(async () => {
    for (const p of started.splice(0)) {
      await p.bus.stopCacheInvalidation();
      await p.queryClient.end();
    }
  });

  it("drops in one process the entry another process invalidated", async () => {
    const kind = `test-${crypto.randomUUID()}`;
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    const onB = new Map([["agent-1", true], ["agent-2", true]]);
    const onA = a.bus.sharedCache(kind, { drop: () => undefined, dropAll: () => undefined });
    b.bus.sharedCache(kind, { drop: (key) => onB.delete(key), dropAll: () => onB.clear() });
    await a.bus.startCacheInvalidation(a.queryClient);
    await b.bus.startCacheInvalidation(b.queryClient);

    onA.invalidate("agent-1");

    await vi.waitFor(() => expect([...onB.keys()]).toEqual(["agent-2"]));
  });
});
