// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
/**
 * The audit list: a hook row in the panel shows what its run recorded and
 * nothing else, and the search text is matched as written. Requires a migrated
 * Postgres; self-skips otherwise.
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

describe("audit log list (integration)", () => {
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

  it.skipIf(!DB_AVAILABLE)("matches % and _ in the search text as those characters", async () => {
    const run = randomUUID();
    const row = (values: { action: string; error?: string; details?: Record<string, unknown> }) => ({
      agentId, toolName: "itest", hookRunId: run, ...values,
    });
    await db.insert(toolAuditLogs).values([
      row({ action: "send_mail" }),
      row({ action: "sendXmail" }),
      row({ action: "quota", error: "at 90% of the quota" }),
      row({ action: "limit", error: "at 90 of 100" }),
      row({ action: "read", details: { path: "a_b" } }),
      row({ action: "write", details: { path: "aXb" } }),
    ]);
    const found = async (search: string) => {
      const { items, total } = await listAuditLogs({ hookRunId: run, search, scope: allTenantsScope("integration test") });
      expect(total).toBe(items.length);
      return items.map((i) => i.action);
    };

    expect(await found("send_m")).toEqual(["send_mail"]);
    expect(await found("90%")).toEqual(["quota"]);
    expect(await found("a_b")).toEqual(["read"]);
  });
});
