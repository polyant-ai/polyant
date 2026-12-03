// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The boot seed of the first account when several engine processes start
 * together, against a real Postgres. The seed acts only on an empty users table,
 * which the shared test database never has: the processes here run against a
 * schema of their own holding an empty copy of the table, reached through the
 * search path of their connections.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { resolveDatabaseAvailability } from "../database/test-db.js";

const { SCHEMA } = vi.hoisted(() => ({ SCHEMA: "itest_first_user" }));

vi.mock("../database/client.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../database/client.js")>();
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const client = postgres((await import("../config.js")).config.postgres.databaseUrl, { max: 4, connection: { search_path: `${SCHEMA},public` } });
  return { ...real, db: drizzle(client), queryClient: client, NO_TRANSACTION: drizzle(client) };
});
vi.mock("../config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../config.js")>();
  return { config: { ...real.config, initialAdmin: { email: "first-admin@itest.local", password: ["itest", "password"].join("-") } } };
});

const DB_AVAILABLE = await resolveDatabaseAvailability();
const { queryClient } = await import("../database/client.js");
const { seedInitialAdmin } = await import("./seed.js");
const { insertFirstUser } = await import("./users.store.js");

describe.skipIf(!DB_AVAILABLE)("initial admin seed across processes (integration)", () => {
  beforeAll(async () => {
    await queryClient.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await queryClient.unsafe(`CREATE SCHEMA ${SCHEMA}`);
    await queryClient.unsafe(`CREATE TABLE ${SCHEMA}.users (LIKE public.users INCLUDING ALL)`);
    // Open every connection of the pool first, so the processes below race for real
    // instead of being staggered by their connection setup.
    await Promise.all([1, 2, 3, 4].map(() => queryClient`SELECT pg_sleep(0.05)`));
  });

  afterAll(async () => {
    await queryClient.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await queryClient.end();
  });

  it("inserts one first account when every process inserts at once, and none fails", async () => {
    const account = (n: number) => ({
      email: `first-${n}@itest.local`,
      passwordHash: "x",
      isPlatformAdmin: true,
      mustChangePassword: true,
    });
    const results = await Promise.allSettled([1, 2, 3, 4].map((n) => insertFirstUser(account(n))));

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    expect(results.filter((r) => r.status === "fulfilled" && r.value !== null)).toHaveLength(1);
    const [{ count }] = await queryClient<{ count: number }[]>`SELECT count(*)::int AS count FROM users`;
    expect(count).toBe(1);
    await queryClient`DELETE FROM users`;
  });

  it("creates one account when every process seeds at once, and none fails", async () => {
    const results = await Promise.allSettled([seedInitialAdmin(), seedInitialAdmin(), seedInitialAdmin()]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    const rows = await queryClient<{ email: string; is_platform_admin: boolean }[]>`
      SELECT email, is_platform_admin FROM users`;
    expect(rows).toEqual([{ email: "first-admin@itest.local", is_platform_admin: true }]);
  });
});
