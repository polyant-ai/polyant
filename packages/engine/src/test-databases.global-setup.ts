// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * One database per integration test file.
 *
 * The integration files used to share one database per run, four of them at
 * a time. A file that pruned a table, counted rows, ran a backfill over every
 * organization or sent a NOTIFY could change what another file saw, and the
 * result depended on which files happened to run together: the larger part of
 * the flaky integration failures in CI had this cause. Locks and "count only
 * my rows" conventions covered the cases found so far, and every new file
 * could forget them.
 *
 * Instead, this global setup migrates a template database once per run, and
 * `test-database.setup.ts` gives each file a copy of it (`CREATE DATABASE …
 * TEMPLATE`, about 0.2 s for the migrated schema) and drops it when the file
 * ends. Rows, advisory locks and LISTEN/NOTIFY channels all stay inside one
 * file's database. Connections are unchanged: each file opens the same pools
 * as before, against its own database.
 *
 * The server and credentials are the ones the files would have used (the
 * engine's own resolution from DATABASE_URL or POSTGRES_*); only the database
 * name changes. The template is built from this branch's migrations, so a run
 * never depends on what an older run or a local engine left in the database.
 * No server: nothing is provided, and the files skip themselves as before
 * (`CI_REQUIRE_DB=1` makes that a failure).
 */

import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import postgres from "postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** Where a file creates its database: the server's URL and the migrated template. Null without a server. */
    integrationDatabase: { serverUrl: string; template: string } | null;
  }
}

/** The same connection URL with another database name. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

/** A short-lived client on `url` for CREATE/DROP DATABASE, which cannot run in a transaction. */
export function adminClient(url: string) {
  return postgres(url, { max: 1, connect_timeout: 10, onnotice: () => undefined });
}

/** How long building the template may take before the run fails with a message, instead of hanging. */
const TEMPLATE_TIMEOUT_MS = 120_000;

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  // The env defaults every file gets, then the engine's own URL resolution.
  await import("./test-setup.js");
  const { config } = await import("./config.js");
  const { runMigrationsLocked } = await import("./database/run-migrations.js");
  const serverUrl = config.postgres.databaseUrl;

  const admin = adminClient(serverUrl);
  try {
    await admin`select 1`;
  } catch (err) {
    await admin.end({ timeout: 0 });
    if (process.env.CI_REQUIRE_DB === "1") {
      throw new Error("CI_REQUIRE_DB=1 but the integration database server refused the connection", { cause: err });
    }
    project.provide("integrationDatabase", null);
    return undefined;
  }

  // The pid and a random suffix keep two runs on one server (two worktrees,
  // two shards on a laptop) apart; teardown drops only this run's databases.
  const prefix = `itest_${process.pid}_${randomBytes(3).toString("hex")}`;
  const template = `${prefix}_tpl`;
  const teardown = async () => {
    try {
      const leftovers = await admin<{ name: string }[]>`
        SELECT datname AS name FROM pg_database WHERE datname LIKE ${`${prefix}\\_%`}`;
      for (const { name } of leftovers) await admin`DROP DATABASE IF EXISTS ${admin(name)} WITH (FORCE)`;
    } finally {
      await admin.end({ timeout: 5 });
    }
  };

  try {
    await admin`CREATE DATABASE ${admin(template)}`;
    const migrator = adminClient(withDatabase(serverUrl, template));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        runMigrationsLocked(migrator, resolve(import.meta.dirname, "database", "migrations")),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`migrating the integration template ${template} took over ${TEMPLATE_TIMEOUT_MS} ms`)),
            TEMPLATE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      // Nobody may stay connected to a template: CREATE DATABASE … TEMPLATE refuses one in use.
      await migrator.end({ timeout: 0 });
    }
  } catch (err) {
    await teardown();
    throw err;
  }

  project.provide("integrationDatabase", { serverUrl, template });
  return teardown;
}
