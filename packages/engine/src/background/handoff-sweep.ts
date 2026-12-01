// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { createLogger } from "../utils/create-logger.js";
import { sqlState } from "../utils/db-errors.js";

const log = createLogger();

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
 * Run {@link sweepExpiredHandoffs} every `intervalMs`, in every engine process:
 * the sweep is two indexed, idempotent DELETEs, cheaper than the lease that
 * would keep the other processes from running them too.
 */
export function startHandoffSweep(intervalMs: number = HANDOFF_SWEEP_INTERVAL_MS): () => void {
  const tick = () =>
    sweepExpiredHandoffs().catch((err: unknown) => {
      const code = sqlState(err);
      log.warn("sweep", `expired handoff sweep failed: ${code ? `SQLSTATE ${code}` : "no SQLSTATE"}`);
    });
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
