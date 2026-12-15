// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where a contact's reply to a webhook trigger goes, against a real Postgres:
 * a routing registered through one copy of the module is found through another
 * that shares only the database (and so after a restart), it lasts one day by the database clock, a newer trigger replaces
 * it, and the daily housekeeping drops the expired rows.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { getActiveTrigger, registerTrigger } from "./active-triggers.js";
import { deleteExpiredActiveTriggers } from "../analytics/cleanup.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-trigger-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

/** A second client: a fresh module graph with its own Postgres client. */
async function anotherProcess() {
  vi.resetModules();
  const triggers = await import("./active-triggers.js");
  const client = await import("../database/client.js");
  return { triggers, client };
}

describe.skipIf(!DB_AVAILABLE)("active webhook triggers (integration)", () => {
  afterAll(async () => {
    await queryClient`DELETE FROM active_triggers WHERE contact_key LIKE ${MARKER + "%"}`;
  });

  it("a routing registered through one copy of the module is found through another", async () => {
    await registerTrigger(MARKER, "telegram", "chat-42", "conv-trigger");

    const other = await anotherProcess();
    try {
      expect(await other.triggers.getActiveTrigger(MARKER, "telegram", "chat-42")).toBe("conv-trigger");
      expect(await other.triggers.getActiveTrigger(MARKER, "telegram", "chat-43")).toBeNull();
      expect(await other.triggers.getActiveTrigger(MARKER, "slack", "chat-42")).toBeNull();
    } finally {
      await other.client.queryClient.end();
      await other.client.analyticsClient.end();
    }
  });

  it("a newer trigger to the same contact takes the routing", async () => {
    await registerTrigger(MARKER, "whatsapp", "+39100", "conv-first");
    await registerTrigger(MARKER, "whatsapp", "+39100", "conv-second");

    expect(await getActiveTrigger(MARKER, "whatsapp", "+39100")).toBe("conv-second");
  });

  it("lasts one day by the database clock, then routes nothing and is purged", async () => {
    await registerTrigger(MARKER, "telegram", "chat-day", "conv-day");
    const [row] = await queryClient<{ hours: number }[]>`
      SELECT round(extract(epoch FROM expires_at - now()) / 3600)::int AS hours
      FROM active_triggers WHERE contact_key = ${`${MARKER}:telegram:chat-day`}`;
    expect(row!.hours).toBe(24);

    await queryClient`UPDATE active_triggers SET expires_at = now() - interval '1 second'
      WHERE contact_key = ${`${MARKER}:telegram:chat-day`}`;
    expect(await getActiveTrigger(MARKER, "telegram", "chat-day")).toBeNull();

    expect(await deleteExpiredActiveTriggers()).toBeGreaterThanOrEqual(1);
    const left = await queryClient`SELECT 1 FROM active_triggers WHERE contact_key = ${`${MARKER}:telegram:chat-day`}`;
    expect(left).toHaveLength(0);
  });
});
