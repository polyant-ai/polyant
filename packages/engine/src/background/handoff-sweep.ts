// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { createLogger } from "../utils/create-logger.js";
import { withLease } from "./work-lease.js";

const log = createLogger();

const SWEEP_LEASE_KEY = "handoff-sweep";
export const HANDOFF_SWEEP_INTERVAL_MS = 60_000;

/**
 * Delete the expired rows of the two short-lived handoff tables: A2A tasks no
 * running turn claims any more, and `ctx.artifacts` bytes nobody took. Reads
 * already ignore them; this only frees the space, on a clock of its own
 * instead of waiting for the next insert. Returns what it deleted.
 */
export async function sweepExpiredHandoffs(): Promise<{ tasks: number; artifacts: number }> {
  const tasks = await db.execute(sql`
    DELETE FROM a2a_tasks
    WHERE expires_at <= clock_timestamp()
      AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())`);
  const artifacts = await db.execute(sql`DELETE FROM tool_artifacts WHERE expires_at <= clock_timestamp()`);
  return { tasks: tasks.count ?? 0, artifacts: artifacts.count ?? 0 };
}

/**
 * Run {@link sweepExpiredHandoffs} once a minute in one engine process at a
 * time (a work lease). Returns the function that stops it.
 */
export function startHandoffSweep(intervalMs: number = HANDOFF_SWEEP_INTERVAL_MS): () => void {
  const tick = () =>
    withLease(SWEEP_LEASE_KEY, { everyMs: intervalMs }, async () => {
      await sweepExpiredHandoffs();
    }).catch((err: unknown) => log.warn("sweep", `expired handoff sweep failed: ${sqlStateLine(err)}`));
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The SQLSTATE of a failed statement, never the statement or its parameters. */
function sqlStateLine(err: unknown): string {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE ${code}`;
  }
  return "no SQLSTATE";
}
