// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Room activity log's compaction against a real Postgres: a pass that meets
 * an entry already on the merged date, and two passes over the same Room at once
 * (two processes whose housekeeping overlapped). Self-skips when no migrated
 * database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { compactActivityLog } from "./activity-log.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = "itest-activity-compaction";
let instanceId: InstanceUuid;

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().split("T")[0];

async function entries() {
  return queryClient<{ log_type: string; log_date: string; content: string; event_count: number }[]>`
    SELECT log_type, log_date::text, content, event_count FROM room_activity_log
    WHERE instance_id = ${instanceId} ORDER BY log_type, log_date`;
}

describe.skipIf(!DB_AVAILABLE)("activity log compaction (integration)", () => {
  beforeAll(async () => {
    await queryClient`DELETE FROM instances WHERE slug = ${SLUG}`;
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${SLUG}, 'compaction', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1)) RETURNING id`;
    instanceId = asInstanceUuid(id);
    // Open several connections first, so the two passes below race for real
    // instead of being staggered by their connection setup.
    await Promise.all([1, 2, 3, 4].map(() => queryClient`SELECT pg_sleep(0.05)`));
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM room_activity_log WHERE instance_id = ${instanceId}`;
    await queryClient`
      INSERT INTO room_activity_log (instance_id, log_date, log_type, content, event_count) VALUES
        (${instanceId}, ${daysAgo(10)}, 'daily', 'first day', 2),
        (${instanceId}, ${daysAgo(9)}, 'daily', 'second day', 3)`;
  });

  afterAll(async () => {
    await queryClient`DELETE FROM instances WHERE slug = ${SLUG}`;
  });

  it("merges into an entry already on the merged date instead of failing", async () => {
    await queryClient`
      INSERT INTO room_activity_log (instance_id, log_date, log_type, content, event_count)
      VALUES (${instanceId}, ${daysAgo(10)}, 'weekly', 'already merged', 1)`;

    await compactActivityLog(instanceId);

    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ log_type: "weekly", log_date: daysAgo(10), event_count: 6 });
    expect(rows[0].content).toContain("already merged");
    expect(rows[0].content).toContain("first day");
    expect(rows[0].content).toContain("second day");
  });

  it("two passes at once merge each entry once", async () => {
    const results = await Promise.allSettled([compactActivityLog(instanceId), compactActivityLog(instanceId)]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(rows[0].event_count).toBe(5);
    expect(rows[0].content.match(/first day/g)).toHaveLength(1);
  });

  it("deleting the agent during a pass waits for it instead of deadlocking", async () => {
    // Hold the pass between locking its entries and inserting the merged one: an
    // uncommitted entry on the merged date makes its insert wait. That entry skips
    // its foreign key check (replica role), so it holds no lock on the agent's row.
    // The role needs a superuser: without one the test fails here, it does not hang.
    class RollBack extends Error {}
    let rollback!: () => void;
    const rolledBack = new Promise<void>((resolve) => { rollback = resolve; });
    let inserted!: () => void;
    const isInserted = new Promise<void>((resolve) => { inserted = resolve; });
    const blocker = queryClient
      .begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`INSERT INTO room_activity_log (instance_id, log_date, log_type, content, event_count)
          VALUES (${instanceId}, ${daysAgo(10)}, 'weekly', 'in flight', 0)`;
        inserted();
        await rolledBack;
        throw new RollBack();
      })
      .catch((err: unknown) => {
        if (!(err instanceof RollBack)) throw err;
      });
    await Promise.race([isInserted, blocker.then(() => { throw new Error("the blocking entry was never inserted"); })]);

    /** Whether a statement starting with `prefix` waits on a lock in this database. */
    const waitingOnLock = async (prefix: string) =>
      (await queryClient<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${prefix + "%"}`)[0].n > 0;

    const pass = compactActivityLog(instanceId);
    await vi.waitFor(async () => expect(await waitingOnLock('insert into "room_activity_log"')).toBe(true), { timeout: 5000 });
    // `.execute()`: a postgres.js query runs only once awaited or executed.
    const deletion = queryClient`DELETE FROM instances WHERE id = ${instanceId}`.execute();
    await vi.waitFor(async () => expect(await waitingOnLock("DELETE FROM instances")).toBe(true), { timeout: 5000 });
    rollback();
    await blocker;

    const results = await Promise.allSettled([pass, deletion]);
    expect(results.map((r) => (r.status === "rejected" ? String(r.reason) : r.status))).toEqual(["fulfilled", "fulfilled"]);
    expect(await entries()).toEqual([]);

    // The agent is gone: put it back for the other cases.
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${SLUG}, 'compaction', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1)) RETURNING id`;
    instanceId = asInstanceUuid(id);
  });

  it("an aborted pass writes nothing", async () => {
    const lost = new AbortController();
    lost.abort(new Error("lease lost"));

    await expect(compactActivityLog(instanceId, lost.signal)).rejects.toThrow("lease lost");
    expect((await entries()).map((r) => r.log_type)).toEqual(["daily", "daily"]);
  });
});
