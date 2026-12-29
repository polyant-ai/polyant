// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
/**
 * The audit list: a hook row in the panel shows what its run recorded and
 * nothing else, and the search text is matched as written. Requires a migrated
 * Postgres; self-skips otherwise.
 */

import { randomUUID } from "node:crypto";
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { eq } from "drizzle-orm";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { blocksRead } from "../database/blocks-read.fixture.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { toolAuditLogs } from "./audit.schema.js";
import { listAuditLogs } from "./audit-query.store.js";
import { allTenantsScope, orgScope } from "../authz/scope-filter.js";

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

/**
 * A named agent's page is read from its own newest rows. The reference is the plain query over the whole table, on rows
 * of several agents that share their instants.
 */
describe.skipIf(!DB_AVAILABLE)("audit log list of one agent (integration)", () => {
  const marker = `itest-audit-page-${randomUUID()}`;
  const [slugB, slugForeign, slugOld, ...slugsBusy] = ["b", "foreign", "old", "1", "2", "3", "4", "5", "6", "7", "8"].map((label) => `${marker}-${label}`);
  const hookRun = randomUUID();
  let orgId: string;

  beforeAll(async () => {
    const seedOrg = async (label: string, slugs: string[]): Promise<string> => {
      const slug = `${marker}-${label}`;
      const [org] = await queryClient<{ id: string }[]>`
        INSERT INTO organizations (slug, name, is_default) VALUES (${slug}, ${slug}, false) RETURNING id`;
      const [workspace] = await queryClient<{ id: string }[]>`
        INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${slug}, ${slug}, false) RETURNING id`;
      for (const agent of slugs) {
        await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${agent}, ${agent}, ${workspace!.id})`;
      }
      return org!.id;
    };
    orgId = await seedOrg("org", [slugB!, slugOld!, ...slugsBusy]);
    await seedOrg("other", [slugForeign!]);
    await queryClient`
      INSERT INTO tool_audit_logs (agent_id, tool_name, action, success, error, hook_run_id, created_at)
      SELECT i.id, 'tool-' || g % 3, 'action-' || g % 4, g % 25 <> 0, CASE WHEN g % 25 = 0 THEN 'boom' END,
             CASE WHEN g % 60 = 0 THEN ${hookRun}::uuid END, '2026-01-01'::timestamptz + (g % 90) * interval '1 minute'
      FROM generate_series(1, 400) g, instances i WHERE i.slug IN (${slugsBusy[0]!}, ${slugB!}, ${slugForeign!})`;
    // An agent used and then left alone, and several used at the same time since.
    await queryClient`
      INSERT INTO tool_audit_logs (agent_id, tool_name, action, created_at)
      SELECT i.id, 't', 'a', now() - interval '30 days' - g * interval '1 minute'
      FROM generate_series(1, 1000) g, instances i WHERE i.slug = ${slugOld!} ORDER BY g DESC`;
    await queryClient`
      INSERT INTO tool_audit_logs (agent_id, tool_name, action, created_at)
      SELECT i.id, 't', 'a', now() - g * interval '1 minute'
      FROM generate_series(1, 20000) g JOIN instances i ON i.slug = (${slugsBusy}::text[])[g % 8 + 1] ORDER BY g DESC`;
    await queryClient`ANALYZE tool_audit_logs`;
  });

  afterAll(async () => {
    const like = `${marker}%`;
    await queryClient`DELETE FROM tool_audit_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${like}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${like}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${like}`;
  });

  it("returns the same rows in the same order as a sort of every row of the agent", async () => {
    const from = new Date("2026-01-01T01:00:00Z");
    const to = new Date("2026-01-01T00:30:00Z");
    const filters: Array<{ from?: Date; to?: Date; action?: string; toolName?: string; search?: string; hookRunId?: string }> = [
      {}, { from }, { to }, { action: "action-1" }, { toolName: "tool-2", from }, { search: "boom" }, { hookRunId: hookRun },
    ];
    const none = queryClient``;
    let compared = 0;
    for (const f of filters) {
      for (const [limit, offset] of [[1, 0], [50, 0], [50, 50], [200, 300]] as const) {
        const where = queryClient`
          FROM tool_audit_logs t JOIN instances i ON i.id = t.agent_id WHERE i.slug = ${slugB!}
            ${f.from ? queryClient`AND t.created_at >= ${f.from.toISOString()}` : none}
            ${f.to ? queryClient`AND t.created_at <= ${f.to.toISOString()}` : none}
            ${f.action ? queryClient`AND t.action = ${f.action}` : none}
            ${f.toolName ? queryClient`AND t.tool_name = ${f.toolName}` : none}
            ${f.search ? queryClient`AND t.error = ${f.search}` : none}
            ${f.hookRunId ? queryClient`AND t.hook_run_id = ${f.hookRunId}` : none}`;
        const expected = await queryClient<{ id: string }[]>`
          SELECT t.id ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT ${limit} OFFSET ${offset}`;
        const [count] = await queryClient<{ n: number }[]>`SELECT count(*)::int AS n ${where}`;

        const page = await listAuditLogs({ scope: orgScope(orgId), instanceId: asInstanceSlug(slugB!), limit, offset, ...f });

        const label = JSON.stringify({ f, limit, offset });
        expect(page.items.map((r) => r.id), label).toEqual(expected.map((r) => r.id));
        expect(page.total, label).toBe(count!.n);
        expect(page.items.every((r) => r.instanceId === slugB), label).toBe(true);
        compared += expected.length;
      }
    }
    expect(compared).toBeGreaterThan(500);
  });

  it("lists nothing for an agent outside the scope or an unknown one", async () => {
    for (const slug of [slugForeign!, `${marker}-unknown`]) {
      const page = await listAuditLogs({ scope: orgScope(orgId), instanceId: asInstanceSlug(slug) });
      expect([page.items, page.total], slug).toEqual([[], 0]);
    }
  });

  it("reads an agent's page without reading the newer rows of the others", async () => {
    const blocks = await blocksRead("tool_audit_logs", () =>
      listAuditLogs({ scope: orgScope(orgId), instanceId: asInstanceSlug(slugOld!), limit: 50 }));

    expect(blocks).toBeLessThan(100);
  });
});
