// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A provider's redelivery is dropped by whichever engine process it reaches:
 * the claim lives in the database. Self-skips without a migrated database.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const keys: string[] = [];
const newKey = () => {
  const key = `telegram:test:${crypto.randomUUID()}`;
  keys.push(key);
  return key;
};

/** A fresh copy of the module: its own in-process memory, as a restarted client has. */
async function anotherProcess(): Promise<typeof import("./inbound-dedupe.js")> {
  vi.resetModules();
  return import("./inbound-dedupe.js");
}

describe.skipIf(!DB_AVAILABLE)("inbound dedupe across processes (integration)", () => {
  afterEach(async () => {
    const { keyDigest } = await import("./inbound-dedupe.js");
    await queryClient`DELETE FROM inbound_deliveries WHERE key_digest = ANY(${keys.map(keyDigest)})`;
    keys.length = 0;
  });

  it("drops a redelivery that arrives with fresh in-process memory", async () => {
    const key = newKey();
    const first = await anotherProcess();
    const second = await anotherProcess();

    expect(await first.firstDelivery(key)).toBe(true);
    expect(await second.firstDelivery(key)).toBe(false);
  });

  it("stores only a digest of the provider's id", async () => {
    const key = newKey();
    await (await anotherProcess()).firstDelivery(key);

    const rows = await queryClient<{ key_digest: string }[]>`SELECT key_digest FROM inbound_deliveries WHERE key_digest LIKE '%telegram%'`;
    expect(rows).toHaveLength(0);
  });

  it("takes a delivery again once its window has passed", async () => {
    const key = newKey();
    const { keyDigest } = await import("./inbound-dedupe.js");
    await queryClient`
      INSERT INTO inbound_deliveries (key_digest, received_at) VALUES (${keyDigest(key)}, now() - interval '2 hours')`;

    expect(await (await anotherProcess()).firstDelivery(key)).toBe(true);
  });
});
