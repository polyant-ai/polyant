// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "./client.js";

/**
 * Is a database reachable for the integration tier?
 *
 * Two different answers hide behind "no". A database that is ABSENT refuses the
 * connection at once (nothing listens, the host does not resolve, the role or
 * database does not exist): the integration files skip, which keeps a bare
 * `pnpm test` green on a machine without Postgres. A database that is PRESENT but
 * slow — busy with the other workers of a parallel run — answers late. The old
 * probe raced both against three seconds and called the late answer "absent",
 * so a loaded machine turned files into silent skips with exit code 0.
 *
 * Now only a refusal means absent. A probe that gets no answer at all within
 * PROBE_TIMEOUT_MS throws: a database that is there and does not answer is a
 * broken run, never a skip. `CI_REQUIRE_DB=1` additionally turns "absent" into a
 * failure, because in CI a skip is never the honest answer.
 *
 * The answer is memoized per worker: every call in a file shares one probe.
 */
const PROBE_TIMEOUT_MS = 20_000;

class ProbeTimeout extends Error {}

let probe: Promise<boolean> | undefined;

async function runProbe(): Promise<boolean> {
  // The timer is cleared in `finally`: left running, it would hold the worker's
  // event loop open after the probe had already answered.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      db.execute(sql`select 1`),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeout()), PROBE_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch (err) {
    if (err instanceof ProbeTimeout) {
      throw new Error(
        `The database did not answer \`select 1\` within ${PROBE_TIMEOUT_MS}ms. It is configured and ` +
          "accepting connections slowly or not at all; skipping here would report a green run " +
          "that exercised none of the integration tier.",
        { cause: err },
      );
    }
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function probeDatabase(): Promise<boolean> {
  probe ??= runProbe();
  return probe;
}

/** True when the caller must treat an unreachable database as a failure. */
export function databaseIsRequired(): boolean {
  return process.env.CI_REQUIRE_DB === "1";
}

/**
 * Resolve database availability for an integration file, failing loudly when the
 * environment promised one. Await once at module scope and pass the result to
 * `describe.skipIf(!DB_AVAILABLE)`.
 */
export async function resolveDatabaseAvailability(): Promise<boolean> {
  const available = await probeDatabase();
  if (!available && databaseIsRequired()) {
    throw new Error(
      "CI_REQUIRE_DB=1 but the database refused the connection. The integration tier " +
        "self-skips when no database is there, so continuing here would report a green " +
        "run that exercised none of it.",
    );
  }
  return available;
}
