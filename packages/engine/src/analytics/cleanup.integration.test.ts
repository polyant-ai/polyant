// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Integration test for retention. There was none — the job that decides which
 * rows leave the database had no test of any kind.
 *
 * It has to be an integration test: the whole behaviour is SQL. A mock cannot
 * have the wrong predicate, cannot tell us whether the driver reports a row
 * count for a `delete` with no `returning`, and cannot catch the one semantic
 * trap here — that `event_backlog` has a lifecycle and only its COMPLETED rows
 * may age out.
 */

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { queryClient } from "../database/client.js";
import { computeCutoff, maintainAnalyticsPartitions, runAnalyticsCleanup } from "./cleanup.js";
import { monthPartitionName, ensureMonthlyPartitions, dropPartitionsBefore } from "./partitions.js";

const partitionFault = vi.hoisted(() => ({ fail: false }));
vi.mock("./partitions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./partitions.js")>();
  return {
    ...actual,
    ensurePartitionsSerialized: (...args: Parameters<typeof actual.ensurePartitionsSerialized>) =>
      partitionFault.fail ? Promise.reject(new Error("partition fault")) : actual.ensurePartitionsSerialized(...args),
  };
});

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-retention";

/*
  The cleanup deletes by age across the whole table, not per agent. Other suites
  seed rows dated months back in the same tables while this file runs, so a
  90-day window would delete their rows and count them here. A window of a
  century reaches only the rows this file dates before it.
*/
const RETENTION_DAYS = 36500;
const OLD = "now() - interval '101 years'";
const NEW = "now() - interval '1 day'";

let instanceUuid: string;
let definitionId: string;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM event_backlog WHERE instance_id IN (SELECT id FROM instances WHERE slug LIKE ${MARKER + "%"})`;
  await queryClient`DELETE FROM event_definitions WHERE name LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM event_sources WHERE name LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM tool_audit_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${MARKER + "%"})`;
  await queryClient`DELETE FROM hook_executions WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM model_exchanges WHERE conversation_id LIKE ${MARKER + "%"} OR agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${MARKER + "%"})`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("retention cleanup (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'r', false) RETURNING id`;
    const [{ id: wsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'r', false) RETURNING id`;
    const instanceSlug = `${MARKER}-agent`;
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id) VALUES (${instanceSlug}, 'r', ${wsId}) RETURNING id`;
    instanceUuid = id;

    const [{ id: srcId }] = await queryClient<{ id: string }[]>`
      INSERT INTO event_sources (instance_id, name, source_type, config, webhook_token)
      VALUES (${instanceUuid}, ${MARKER + "-src"}, 'webhook', '{}'::jsonb, ${MARKER + "-tok"}) RETURNING id`;
    const [{ id: defId }] = await queryClient<{ id: string }[]>`
      INSERT INTO event_definitions (event_source_id, name, matching_prompt, interpretation_prompt, action)
      VALUES (${srcId}, ${MARKER + "-def"}, 'x', '', 'backlog') RETURNING id`;
    definitionId = defId;
  });

  afterAll(async () => {
    await teardown();
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM event_backlog WHERE instance_id = ${instanceUuid}`;
    await queryClient`DELETE FROM tool_audit_logs WHERE agent_id = ${instanceUuid}`;
    await queryClient`DELETE FROM hook_executions WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM model_exchanges WHERE agent_id = ${instanceUuid}`;
  });

  it("should_delete_rows_past_the_cutoff_and_keep_the_rest", async () => {
    await queryClient.unsafe(
      `INSERT INTO tool_audit_logs (agent_id, tool_name, action, success, created_at)
       VALUES ('${instanceUuid}', 't', 'a', true, ${OLD}), ('${instanceUuid}', 't', 'a', true, ${NEW})`,
    );

    const result = await runAnalyticsCleanup(RETENTION_DAYS);

    // The driver must report a count for a delete with no RETURNING — the whole
    // point of not materialising ids in a job built for large deletes.
    expect(result.toolAuditLogsDeleted).toBe(1);

    const [{ n }] = await queryClient<{ n: number }[]>`
      SELECT count(*)::int AS n FROM tool_audit_logs WHERE agent_id = ${instanceUuid}`;
    expect(n).toBe(1);
  });

  /*
    event_backlog is the one table here with a lifecycle. `pending` is work still
    queued and `processing` may be a zombie that the Room tick requeues once its
    lease expires — ageing either out by date would silently drop events the
    system still owes an answer for.
  */
  it("should_age_out_only_COMPLETED_backlog_events", async () => {
    for (const status of ["pending", "processing", "completed"]) {
      await queryClient.unsafe(
        `INSERT INTO event_backlog (instance_id, event_definition_id, raw_payload, status, created_at)
         VALUES ('${instanceUuid}', '${definitionId}', '{}'::jsonb, '${status}', ${OLD})`,
      );
    }

    const result = await runAnalyticsCleanup(RETENTION_DAYS);

    expect(result.eventBacklogDeleted).toBe(1);
    const rows = await queryClient<{ status: string }[]>`
      SELECT status FROM event_backlog WHERE instance_id = ${instanceUuid} ORDER BY status`;
    expect(rows.map((r) => r.status)).toEqual(["pending", "processing"]);
  });

  it("should_keep_a_run_still_in_progress_and_age_out_the_finished_and_abandoned_ones", async () => {
    const seed = async (name: string, taskStatus: string, runStatus: string) => {
      const [{ id }] = await queryClient<{ id: string }[]>`
        INSERT INTO scheduled_tasks (instance_id, name, schedule, prompt, last_run_status)
        VALUES (${MARKER + "-agent"}, ${name}, '{"type":"interval","everyMs":60000}'::jsonb, 'p', ${taskStatus}) RETURNING id`;
      await queryClient.unsafe(
        `INSERT INTO scheduled_task_runs (task_id, instance_id, status, trigger_type, started_at)
         VALUES ('${id}', '${MARKER}-agent', '${runStatus}', 'scheduled', ${OLD})`,
      );
    };
    await seed("in progress", "running", "running");
    await seed("finished", "running", "success");
    // The run's outcome was never written: its task is no longer running.
    await seed("abandoned", "success", "running");

    const result = await runAnalyticsCleanup(RETENTION_DAYS);

    expect(result.scheduledTaskRunsDeleted).toBe(2);
    const left = await queryClient<{ name: string }[]>`
      SELECT t.name FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.task_id
      WHERE r.instance_id = ${MARKER + "-agent"}`;
    expect(left.map((r) => r.name)).toEqual(["in progress"]);
  });

  /*
    What debug mode records beside a conversation goes with the conversation,
    never by age in this sweep. Exchanges without an owner or conversation
    age out with ai_logs.
  */
  it("should_keep_debug_records_of_a_conversation_and_age_out_only_unlinked_exchanges", async () => {
    const conversationId = `${MARKER}-debug`;
    await queryClient.unsafe(
      `INSERT INTO conversation_messages (conversation_id, role, content, debug_payload, created_at)
       VALUES ('${conversationId}', 'assistant', 'old', '{"system":"s"}'::jsonb, ${OLD})`,
    );
    await queryClient.unsafe(
      `INSERT INTO model_exchanges (ai_log_id, agent_id, conversation_id, step_index, attempt, request, created_at)
       VALUES (gen_random_uuid(), '${instanceUuid}', '${conversationId}', 0, 0, '{}'::jsonb, ${OLD}),
              (gen_random_uuid(), NULL, '${conversationId}', 0, 0, '{}'::jsonb, ${OLD}),
              (gen_random_uuid(), '${instanceUuid}', NULL, 0, 0, '{}'::jsonb, ${OLD})`,
    );

    const result = await runAnalyticsCleanup(RETENTION_DAYS);

    expect(result.modelExchangesDeleted).toBeGreaterThanOrEqual(1);
    const messages = await queryClient<{ has_payload: boolean }[]>`
      SELECT debug_payload IS NOT NULL AS has_payload FROM conversation_messages
      WHERE conversation_id = ${conversationId}`;
    expect(messages).toEqual([{ has_payload: true }]);
    const exchanges = await queryClient`
      SELECT agent_id, conversation_id FROM model_exchanges
      WHERE agent_id = ${instanceUuid} OR conversation_id = ${conversationId}`;
    expect(exchanges).toEqual([{ agent_id: instanceUuid, conversation_id: conversationId }]);
  });

  it("should_report_zero_and_touch_nothing_when_everything_is_recent", async () => {
    await queryClient.unsafe(
      `INSERT INTO tool_audit_logs (agent_id, tool_name, action, success, created_at)
       VALUES ('${instanceUuid}', 't', 'a', true, ${NEW})`,
    );

    const result = await runAnalyticsCleanup(RETENTION_DAYS);

    expect(result.toolAuditLogsDeleted).toBe(0);
    expect(result.cutoff.getTime()).toBeLessThan(Date.now());
  });

  it("should_compute_the_cutoff_from_the_retention_window", () => {
    const now = new Date("2026-08-28T00:00:00Z");
    expect(computeCutoff(90, now).toISOString()).toBe("2026-05-30T00:00:00.000Z");
  });

  /*
    Partition maintenance runs against a fictional "now" in 2010 so that dropping
    partitions never touches months other suites use. Everything it creates is
    removed again.
  */
  describe("partition maintenance", () => {
    const NOW = new Date("2010-06-15T12:00:00Z");
    const m = (y: number, mo: number) => new Date(Date.UTC(y, mo - 1, 1));
    const exists = async (name: string) =>
      (await queryClient<{ r: string | null }[]>`SELECT to_regclass(${"public." + name}) AS r`)[0]!.r !== null;
    const EVENT_AGENT = () => instanceUuid;
    async function insertEvent(calledAt: string): Promise<void> {
      await queryClient.unsafe(
        `INSERT INTO tool_call_events (agent_id, conversation_id, message_id, call_index, tool, outcome, called_at)
         VALUES ('${EVENT_AGENT()}', '${MARKER}-tce', gen_random_uuid(), 0, 't', 'ok', '${calledAt}')`,
      );
    }
    const countEvents = async () =>
      (await queryClient<{ n: number }[]>`
        SELECT count(*)::int AS n FROM tool_call_events WHERE conversation_id = ${MARKER + "-tce"}`)[0]!.n;

    async function reset(): Promise<void> {
      await queryClient`DELETE FROM tool_call_events WHERE conversation_id = ${MARKER + "-tce"}`;
      for (const t of ["tool_call_events", "analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools"] as const) {
        await dropPartitionsBefore(t, m(2011, 1));
      }
    }
    beforeEach(reset);
    afterAll(reset);

    it("should_create_partitions_from_the_current_month_through_three_ahead", async () => {
      const result = await maintainAnalyticsPartitions(RETENTION_DAYS, undefined, NOW);
      expect(result.partitionsCreated).toBe(5 * 4);
      for (const t of ["tool_call_events", "analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools"] as const) {
        for (const mo of [6, 7, 8, 9]) expect(await exists(monthPartitionName(t, m(2010, mo)))).toBe(true);
        expect(await exists(monthPartitionName(t, m(2010, 10)))).toBe(false);
      }
      expect((await maintainAnalyticsPartitions(RETENTION_DAYS, undefined, NOW)).partitionsCreated).toBe(0);
    });

    it("should_drop_tool_call_event_months_past_retention_and_keep_recent_ones", async () => {
      // Cutoff 2010-06-15 minus 90 days = 2010-03-17: Feb ends before it, March holds it.
      await ensureMonthlyPartitions("tool_call_events", m(2010, 2), m(2010, 3));
      const result = await maintainAnalyticsPartitions(90, undefined, NOW);
      expect(result.partitionsDropped).toBe(1);
      expect(await exists(monthPartitionName("tool_call_events", m(2010, 2)))).toBe(false);
      expect(await exists(monthPartitionName("tool_call_events", m(2010, 3)))).toBe(true);
      expect(await exists(monthPartitionName("tool_call_events", m(2010, 6)))).toBe(true);
    });

    it("should_delete_rows_older_than_the_cutoff_inside_the_boundary_month_only", async () => {
      await ensureMonthlyPartitions("tool_call_events", m(2010, 3), m(2010, 3));
      await insertEvent("2010-03-05T00:00:00Z");
      await insertEvent("2010-03-10T00:00:00Z");
      await insertEvent("2010-03-25T00:00:00Z");
      const result = await maintainAnalyticsPartitions(90, undefined, NOW);
      expect(result.toolCallEventsDeleted).toBe(2);
      expect(await countEvents()).toBe(1);
    });

    it("should_drop_rollup_partitions_beyond_25_months_and_keep_24_month_old_ones", async () => {
      const table = "analytics_hourly_turns";
      // Horizon = 2010-06 minus 25 months = 2008-05: April 2008 ends at it, June 2008 is 24 months back.
      await ensureMonthlyPartitions(table, m(2008, 4), m(2008, 4));
      await ensureMonthlyPartitions(table, m(2008, 6), m(2008, 6));
      const result = await maintainAnalyticsPartitions(RETENTION_DAYS, undefined, NOW);
      expect(result.partitionsDropped).toBe(1);
      expect(await exists(monthPartitionName(table, m(2008, 4)))).toBe(false);
      expect(await exists(monthPartitionName(table, m(2008, 6)))).toBe(true);
    });

    it("should_not_stop_the_rest_of_cleanup_when_partition_maintenance_fails", async () => {
      await queryClient.unsafe(
        `INSERT INTO tool_audit_logs (agent_id, tool_name, action, success, created_at)
         VALUES ('${instanceUuid}', 't', 'a', true, ${OLD})`,
      );
      partitionFault.fail = true;
      try {
        const result = await runAnalyticsCleanup(RETENTION_DAYS);
        expect(result.toolAuditLogsDeleted).toBe(1);
        expect(result.partitionsCreated).toBe(0);
      } finally {
        partitionFault.fail = false;
      }
    });
  });
});
