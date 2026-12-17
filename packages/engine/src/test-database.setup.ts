// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gives this integration file a database of its own, copied from the template
 * `test-databases.global-setup.ts` migrated, and drops it when the file ends.
 *
 * It must be the FIRST setup file of the integration project: it points
 * DATABASE_URL at the copy before anything imports config.ts, which resolves
 * the URL once. Child processes a file forks inherit the variable, so a second
 * simulated engine uses the same database. Worker threads keep their own
 * `process.env`, so the files running alongside are untouched.
 */

import { randomBytes } from "node:crypto";
import { afterAll, inject } from "vitest";
import { adminClient, withDatabase } from "./test-databases.global-setup.js";

const target = inject("integrationDatabase");

if (target) {
  const name = `${target.template.replace(/_tpl$/, "")}_${randomBytes(4).toString("hex")}`;
  const admin = adminClient(target.serverUrl);
  try {
    await admin`CREATE DATABASE ${admin(name)} TEMPLATE ${admin(target.template)}`;
  } finally {
    await admin.end({ timeout: 5 });
  }
  process.env.DATABASE_URL = withDatabase(target.serverUrl, name);

  // Registered first, so it runs after every afterAll of the file. FORCE ends
  // the connections the file's pools still hold.
  afterAll(async () => {
    const dropper = adminClient(target.serverUrl);
    try {
      await dropper`DROP DATABASE IF EXISTS ${dropper(name)} WITH (FORCE)`;
    } finally {
      await dropper.end({ timeout: 5 });
    }
  });
}
