// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
/**
 * The audit list read by a hook run: a hook row in the panel shows what its run
 * recorded and nothing else. Requires a migrated Postgres; self-skips otherwise.
 */

import { randomUUID } from "node:crypto";
import { describe, it, expect, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { db } from "../database/client.js";
import { toolAuditLogs } from "./audit.schema.js";
import { listAuditLogs } from "./audit-query.store.js";
import { allTenantsScope } from "../authz/scope-filter.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const agentId = randomUUID();

describe("audit logs by hook run (integration)", () => {
  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await db.delete(toolAuditLogs).where(eq(toolAuditLogs.agentId, agentId));
    await db.delete(agentIdentities).where(eq(agentIdentities.id, agentId));
  });

  it.skipIf(!DB_AVAILABLE)("lists only the entries the given hook run recorded", async () => {
    await db.insert(agentIdentities).values({ id: agentId, slug: "itest-audit-hook-run" });
    const run = randomUUID();
    const other = randomUUID();
    const row = (action: string, hookRunId: string | null) => ({
      agentId, conversationId: "itest:audit:conv", toolName: "callControl", action, hookRunId,
    });
    await db.insert(toolAuditLogs).values([
      row("hangup", run),
      row("enqueue", run),
      row("hangup", other),
      row("tool_call", null),
    ]);

    const result = await listAuditLogs({ hookRunId: run, scope: allTenantsScope("integration test") });

    expect(result.total).toBe(2);
    expect(result.items.map((i) => i.action).sort()).toEqual(["enqueue", "hangup"]);
  });
});
