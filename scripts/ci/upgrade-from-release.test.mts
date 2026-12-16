// SPDX-License-Identifier: AGPL-3.0-or-later

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUpgradeDatabase, extract, releaseRef } from "./upgrade-from-release.mts";

test("extracts an archive larger than the child process buffer limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "polyant-archive-"));
  try {
    await extract("HEAD", dir, ["packages/engine/src"]);
    assert.ok((await readFile(join(dir, "packages/engine/src/database/client.ts"))).length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("removes the extracted release when database setup fails", () => {
  const runs = () => globSync("packages/web/e2e/.upgrade/run-*", { cwd: join(import.meta.dirname, "../..") });
  const before = runs();
  const result = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "upgrade-from-release.mts"), "--from", "HEAD"], {
    encoding: "utf8",
    // Fail before opening a connection, independently of any local Postgres.
    env: {
      ...process.env, POSTGRES_HOST: "127.0.0.1", POSTGRES_PORT: "65536",
      POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", UPGRADE_DB_NAME: "upgrade_test",
    },
  });
  assert.match(result.stderr, /ERR_SOCKET_BAD_PORT/);
  assert.deepEqual(runs(), before);
});

test("a database name collision fails without dropping the existing database", async () => {
  const queries: string[] = [];
  const admin = { unsafe: async (query: string) => { queries.push(query); throw new Error("already exists"); } };
  await assert.rejects(createUpgradeDatabase(admin, "existing_database"), /already exists/);
  assert.deepEqual(queries, ['CREATE DATABASE "existing_database"']);
});

test("--from accepts a commit and refuses a path or an option", () => {
  assert.equal(releaseRef("HEAD"), "HEAD");
  assert.throws(() => releaseRef("../../.."), /names no commit/);
  assert.throws(() => releaseRef("--output=x"), /must name a release tag/);
});
