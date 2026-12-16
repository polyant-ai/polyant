// SPDX-License-Identifier: AGPL-3.0-or-later

import { agentIdentities } from "../instances/schema.js";
/**
 * Integration test for the hook_executions telemetry store. Requires a
 * migrated Postgres; self-skips otherwise so a bare `npm test` stays green.
 */

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { hookExecutions } from "./hooks.schema.js";
import {
  recordHookExecution,
  listHookExecutions,
  HOOK_EXECUTIONS_LIMIT,
} from "./hook-executions.store.js";
import { asInstanceUuid } from "../instances/identifiers.js";

const agentId = asInstanceUuid(crypto.randomUUID());
const CID = "itest:hook-executions:conv";
const HOOK_ID = "00000000-0000-4000-8000-000000000001";


const DB_AVAILABLE = await resolveDatabaseAvailability();

describe("hook executions store (integration)", () => {
  beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await db.insert(agentIdentities).values({ id: agentId, slug: "itest-hooks" });
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await db.delete(hookExecutions).where(eq(hookExecutions.agentId, agentId));
    await db.delete(agentIdentities).where(eq(agentIdentities.id, agentId));
  });

  it.skipIf(!DB_AVAILABLE)(
    "should_record_and_list_executions_in_chronological_order",
    async () => {
      await recordHookExecution({
        agentId,
        conversationId: CID,
        hookId: HOOK_ID,
        event: "message_received",
        actionType: "function",
        toolName: "lookup",
        success: true,
        durationMs: 42,
        args: { query: "+39" },
        result: '{"ok":true}',
      });
      await recordHookExecution({
        agentId,
        conversationId: CID,
        hookId: HOOK_ID,
        event: "response_generated",
        actionType: "function",
        toolName: "notify",
        success: false,
        error: "boom",
        durationMs: 7,
      });

      const rows = await listHookExecutions(agentId, CID);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        event: "message_received",
        toolName: "lookup",
        success: true,
        durationMs: 42,
        error: null,
        args: { query: "+39" },
        result: '{"ok":true}',
      });
      expect(rows[1]).toMatchObject({
        event: "response_generated",
        toolName: "notify",
        success: false,
        error: "boom",
        args: null,
        result: null,
      });
      expect(rows[0].createdAt).toBeInstanceOf(Date);

      // other conversations see nothing
      expect(await listHookExecutions(agentId, "itest:hook-executions:other")).toEqual([]);
    },
  );

  it.skipIf(!DB_AVAILABLE)(
    "should_list_executions_in_the_order_they_started_not_the_order_they_were_written",
    async () => {
      const cid = `${CID}:order`;
      const base = { agentId, conversationId: cid, hookId: HOOK_ID, actionType: "function" as const, success: true, durationMs: 1 };
      try {
        // Written in reverse: the slow hook that started first is recorded last.
        await recordHookExecution({ ...base, event: "message_received", toolName: "second", startedAt: new Date("2026-11-28T09:00:02Z") });
        await recordHookExecution({ ...base, event: "message_received", toolName: "first", startedAt: new Date("2026-11-28T09:00:01Z") });
        // A row from before the start time was recorded sorts by its write time.
        await db.insert(hookExecutions).values({ ...base, event: "message_received", toolName: "legacy", createdAt: new Date("2026-11-28T09:00:00Z") });

        const rows = await listHookExecutions(agentId, cid);
        expect(rows.map((r) => r.toolName)).toEqual(["legacy", "first", "second"]);
        expect(rows[1].startedAt?.toISOString()).toBe("2026-11-28T09:00:01.000Z");
        expect(rows[0].startedAt).toBeNull();
      } finally {
        await db.delete(hookExecutions).where(eq(hookExecutions.conversationId, cid));
      }
    },
  );

  it.skipIf(!DB_AVAILABLE)(
    "should_keep_the_newest_runs_past_the_limit_and_read_only_the_window_asked",
    async () => {
      const cid = `${CID}:window`;
      const at = (i: number) => new Date(Date.UTC(2026, 10, 28, 9, 0, i));
      const rows = Array.from({ length: HOOK_EXECUTIONS_LIMIT + 10 }, (_, i) => ({
        agentId, conversationId: cid, hookId: HOOK_ID, event: "message_received",
        actionType: "function", toolName: `run-${i}`, success: true, durationMs: 1, startedAt: at(i),
      }));
      try {
        await db.insert(hookExecutions).values(rows);

        // More runs than the limit: the newest are kept, still in start order.
        const latest = await listHookExecutions(agentId, cid);
        expect(latest).toHaveLength(HOOK_EXECUTIONS_LIMIT);
        expect(latest[0].toolName).toBe("run-10");
        expect(latest.at(-1)?.toolName).toBe(`run-${HOOK_EXECUTIONS_LIMIT + 9}`);

        // A window reads [since, before), so the runs before the newest page can be paged in.
        const older = await listHookExecutions(agentId, cid, { since: at(3), before: at(6) });
        expect(older.map((r) => r.toolName)).toEqual(["run-3", "run-4", "run-5"]);
      } finally {
        await db.delete(hookExecutions).where(eq(hookExecutions.conversationId, cid));
      }
    },
  );
});
