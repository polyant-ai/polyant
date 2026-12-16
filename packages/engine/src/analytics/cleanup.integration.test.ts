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

import { lockRoomEventBacklog, resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { queryClient } from "../database/client.js";
import { computeCutoff, runAnalyticsCleanup } from "./cleanup.js";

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
let releaseBacklog: () => Promise<void>;

async function teardown(): Promise<void> {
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
    // This suite keeps a `processing` row; a Room tick elsewhere would requeue it.
    releaseBacklog = await lockRoomEventBacklog("shared");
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
    await releaseBacklog();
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
});
