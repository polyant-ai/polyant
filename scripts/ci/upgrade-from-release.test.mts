// SPDX-License-Identifier: AGPL-3.0-or-later

import { strict as assert } from "node:assert";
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
