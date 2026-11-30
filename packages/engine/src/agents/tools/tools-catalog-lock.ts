// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { DbTransaction } from "../../database/client.js";

/**
 * Take the lock every write of the `tools` catalog holds until its transaction ends,
 * in every process: the boot sync, the on-demand repair and the agent rows. What a
 * writer reads under it (the release on each row, the removals) is still true when
 * it writes.
 */
export async function lockToolsCatalog(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('polyant:tools-sync'))`);
}
