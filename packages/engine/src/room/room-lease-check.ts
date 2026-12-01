// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { db, type DbExecutor } from "../database/client.js";
import { leaseStillHeld } from "../background/work-lease.js";
import { roomLeaseKey } from "../webhooks/webhook-backlog.store.js";
import type { InstanceUuid } from "../instances/identifiers.js";

/**
 * Whether `owner` still holds the Room's lease by the database clock. The local
 * signal aborts only once a renewal is refused or overdue; by then the database may
 * already have handed the Room to another process. Inside a transaction (`executor`)
 * it locks the lease row (`FOR SHARE`), so the process taking the Room over waits for
 * that transaction.
 */
export async function roomLeaseHeld(
  instanceId: InstanceUuid,
  owner: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const [row] = await executor.execute<{ held: boolean }>(
    sql`SELECT ${leaseStillHeld(roomLeaseKey(instanceId), owner)} AS held`,
  );
  return row?.held === true;
}
