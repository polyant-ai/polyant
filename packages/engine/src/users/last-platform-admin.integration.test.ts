// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two platform admins demoted or deleted at the same moment, against a real
 * Postgres: one of the two is refused, so an admin is left. The test holds a
 * lock on both rows until both changes wait on it, so they overlap every time.
 *
 * The file has a database of its own, so its admins are the only ones.
 * Self-skips when no migrated database is reachable.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConflictException } from "@nestjs/common";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { UsersService } from "./users.service.js";
import { insertUser } from "./users.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-last-admin";
const service = new UsersService();
const actor = { userId: "00000000-0000-4000-8000-000000000000" };

const newAdmin = async (name: string) =>
  (await insertUser({ email: `${MARKER}-${name}@example.test`, passwordHash: null, isPlatformAdmin: true, mustChangePassword: false })).id;
const demote = (id: string) => service.update(id, { isPlatformAdmin: false }, actor);
const remove = (id: string) => service.remove(id, actor);
const adminsLeft = async () =>
  (await queryClient<{ id: string }[]>`SELECT id FROM users WHERE is_platform_admin`).map((row) => row.id);

/** Start the changes while their rows are locked, and let them go once all of them wait. */
async function atTheSameMoment(changes: Array<() => Promise<unknown>>): Promise<PromiseSettledResult<unknown>[]> {
  let running!: Promise<PromiseSettledResult<unknown>[]>;
  await queryClient.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE email LIKE ${MARKER + "%"} FOR UPDATE`;
    running = Promise.allSettled(changes.map((change) => change()));
    await vi.waitFor(async () => {
      // Not through `tx`: a transaction keeps the first view of pg_stat_activity it reads,
      // so a connection the pool opens later would never show up.
      const [{ waiting }] = await queryClient<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE NOT l.granted AND a.datname = current_database()`;
      expect(waiting).toBe(changes.length);
    }, { timeout: 5_000, interval: 20 });
  });
  return running;
}

describe.skipIf(!DB_AVAILABLE)("the last platform admin (integration)", () => {
  afterEach(async () => {
    await queryClient`DELETE FROM users WHERE email LIKE ${MARKER + "%"}`;
  });

  it.each([
    ["both demoted", demote, demote],
    ["both deleted", remove, remove],
    ["one demoted, one deleted", demote, remove],
  ])("is kept when two go at the same moment: %s", async (_case, first, second) => {
    const [a, b] = [await newAdmin("a"), await newAdmin("b")];
    expect(await adminsLeft()).toHaveLength(2);

    const results = await atTheSameMoment([() => first(a), () => second(b)]);

    expect(await adminsLeft()).toHaveLength(1);
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ConflictException);
  });

  it("does not hold back the deletion of a user who is not an admin", async () => {
    const admin = await newAdmin("only");
    const { id } = await insertUser({ email: `${MARKER}-user@example.test`, passwordHash: null, isPlatformAdmin: false, mustChangePassword: false });

    await remove(id);

    expect(await adminsLeft()).toEqual([admin]);
    await expect(remove(admin)).rejects.toBeInstanceOf(ConflictException);
    await expect(demote(admin)).rejects.toBeInstanceOf(ConflictException);
  });
});
