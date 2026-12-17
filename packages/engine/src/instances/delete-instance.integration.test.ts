// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deleting an agent removes its whole history — more conversations than one
 * batch holds, their messages, its memories and its documents with their
 * chunks — and nothing of another agent. A deletion that fails removes none of
 * it: the history goes only with the agent.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockTestResource, resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { asInstanceSlug } from "./identifiers.js";
import { deleteInstance } from "./store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const release = await lockTestResource("itest:a2a-tasks-table", "shared");
const MARKER = `itest-delinst-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const GONE = `${MARKER}-gone`;
const KEPT = `${MARKER}-kept`;
const REFUSED = `${MARKER}-refused`;
/** A trigger that refuses to delete one agent's row, as any failure inside the deletion would. */
const REFUSE_FN = `itest_refuse_${MARKER.replace(/[^a-z0-9]/g, "_")}`;
const ZERO_1024 = `[${Array.from({ length: 1024 }, () => 0.01).join(",")}]`;

async function seedAgent(slug: string, workspaceId: string, conversations: number): Promise<void> {
  const [{ id: uuid }] = await queryClient`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${slug}, ${workspaceId}) RETURNING id`;
  await queryClient`
    INSERT INTO conversations (conversation_id, instance_id)
    SELECT ${slug} || ':web:' || n, ${slug} FROM generate_series(1, ${conversations}) n`;
  await queryClient`
    INSERT INTO conversation_messages (conversation_id, role, content)
    SELECT c.conversation_id, r.role, 'hello'
    FROM conversations c CROSS JOIN (VALUES ('user'), ('assistant')) r(role)
    WHERE c.instance_id = ${slug}`;
  const [{ id: childId }] = await queryClient`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug + "-child"}, 'child', ${workspaceId}) RETURNING id`;
  const id = `${slug}:web:1`;
  await queryClient`
    INSERT INTO oauth_states (state, instance_id, conversation_id, provider, expires_at)
    VALUES (${slug}, ${slug}, ${id}, 'google', now() + interval '10 minutes'),
           (${slug + "-mcp"}, ${uuid}, ${id}, 'mcp:example', now() + interval '10 minutes')`;
  await queryClient`
    INSERT INTO a2a_tasks (slug, tenant, owner, task_id, context_id, conversation_id, state, task, expires_at)
    VALUES (${slug}, '', 'owner', 'task', 'ctx', ${slug + ":agent:a2a:ctx"}, 1, '{}', now() + interval '10 minutes')`;
  await queryClient`
    INSERT INTO model_exchanges (ai_log_id, agent_id, conversation_id, step_index, request)
    VALUES (gen_random_uuid(), ${uuid}, ${id}, 0, '{"prompt":"private"}'),
           (gen_random_uuid(), ${uuid}, null, 0, '{}'),
           (gen_random_uuid(), ${uuid}, ${id}, 0, '{}')`;
  await queryClient`
    INSERT INTO tool_audit_logs (agent_id, conversation_id, tool_name, action, details, output)
    VALUES (${uuid}, ${id}, 'lookup', 'run', '{"input":"private"}', 'result')`;
  await queryClient`
    INSERT INTO hook_executions (agent_id, conversation_id, hook_id, event, action_type, tool_name, success, duration_ms, args, result)
    VALUES (${uuid}, ${id}, gen_random_uuid(), 'message_received', 'function', 'lookup', true, 1, '{}', 'result')`;
  await queryClient`
    INSERT INTO pipeline_traces (agent_id, conversation_id, message_id, channel, total_ms, delivered_text, intermediate_text, parent_conversation_id, parent_trace_id)
    VALUES (${uuid}, ${id}, gen_random_uuid(), 'web', 1, 'private', 'private', ${id + "-up"}, gen_random_uuid()),
           (${childId}, ${id + "-child"}, null, 'agent', 1, null, null, ${id}, null)`;
  await queryClient`
    INSERT INTO ai_logs (provider, model, tier, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, duration_ms,
                         conversation_id, agent_id, message_id, parent_ref)
    VALUES ('p', 'm', 't', 10, 5, 15, 0.01, 1, ${id}, ${uuid}, gen_random_uuid(), 'call-1')`;
  await queryClient`
    INSERT INTO memories (instance_id, content, embedding_1024, embedding_provider)
    SELECT ${slug}, 'fact ' || n, ${ZERO_1024}::vector, 'openai' FROM generate_series(1, 12) n`;
  await queryClient`
    INSERT INTO knowledge_documents (instance_id, filename, mime_type, raw_content, status)
    SELECT ${slug}, 'doc-' || n || '.txt', 'text/plain', 'x', 'ready' FROM generate_series(1, 3) n`;
  await queryClient`
    INSERT INTO knowledge_chunks (document_id, instance_id, content, chunk_index, embedding_1024)
    SELECT d.id, ${slug}, 'chunk', g, ${ZERO_1024}::vector FROM knowledge_documents d, generate_series(0, 4) g
    WHERE d.instance_id = ${slug}`;
}

async function counts(slug: string) {
  const [row] = await queryClient<Record<string, number>[]>`
    SELECT
      (SELECT count(*)::int FROM oauth_states WHERE conversation_id = ${slug + ":web:1"}) AS pending,
      (SELECT count(*)::int FROM a2a_tasks WHERE slug = ${slug}) AS tasks,
      (SELECT count(*)::int FROM model_exchanges WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug}) OR conversation_id = ${slug + ":web:1"}) AS exchanges,
      (SELECT count(*)::int FROM conversations WHERE instance_id = ${slug}) AS conversations,
      (SELECT count(*)::int FROM conversation_messages WHERE conversation_id LIKE ${slug + ":%"}) AS messages,
      (SELECT count(*)::int FROM memories WHERE instance_id = ${slug}) AS memories,
      (SELECT count(*)::int FROM knowledge_documents WHERE instance_id = ${slug}) AS documents,
      (SELECT count(*)::int FROM knowledge_chunks WHERE instance_id = ${slug}) AS chunks,
      (SELECT count(*)::int FROM instances WHERE slug = ${slug}) AS agents`;
  return row;
}

async function teardown(): Promise<void> {
  await queryClient.unsafe(`DROP TRIGGER IF EXISTS ${REFUSE_FN} ON instances`);
  await queryClient.unsafe(`DROP FUNCTION IF EXISTS ${REFUSE_FN}()`);
  for (const slug of [GONE, KEPT, REFUSED]) {
    await queryClient`DELETE FROM oauth_states WHERE conversation_id = ${slug + ":web:1"}`;
    await queryClient`DELETE FROM a2a_tasks WHERE slug = ${slug}`;
    await queryClient`DELETE FROM model_exchanges WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug}) OR conversation_id = ${slug + ":web:1"}`;
    await queryClient`DELETE FROM tool_audit_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug})`;
    await queryClient`DELETE FROM hook_executions WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug})`;
    await queryClient`DELETE FROM pipeline_traces WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug}) OR conversation_id LIKE ${slug + ":%"}`;
    await queryClient`DELETE FROM ai_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug})`;
    await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${slug + ":%"}`;
    await queryClient`DELETE FROM conversations WHERE instance_id = ${slug}`;
    await queryClient`DELETE FROM memories WHERE instance_id = ${slug}`;
    await queryClient`DELETE FROM knowledge_documents WHERE instance_id = ${slug}`;
  }
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

const intact = { pending: 2, tasks: 1, exchanges: 3, conversations: 4, messages: 8, memories: 12, documents: 3, chunks: 15, agents: 1 };

describe.skipIf(!DB_AVAILABLE)("deleteInstance (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    await seedAgent(GONE, workspaceId, 1_203);
    await seedAgent(KEPT, workspaceId, 4);
    await seedAgent(REFUSED, workspaceId, 4);
    await queryClient.unsafe(
      `CREATE FUNCTION ${REFUSE_FN}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
    );
    await queryClient.unsafe(
      `CREATE TRIGGER ${REFUSE_FN} BEFORE DELETE ON instances FOR EACH ROW
       WHEN (OLD.slug = '${REFUSED}') EXECUTE FUNCTION ${REFUSE_FN}()`,
    );
  }, 60_000);

  afterAll(async () => {
    await teardown();
    await release();
  });

  it("removes the agent's whole history and leaves the other agent's", async () => {
    expect(await deleteInstance(asInstanceSlug(GONE))).toBe(true);

    // Audit and telemetry stay as the historical record; retention ages them out.
    expect.soft(await queryClient`SELECT details, output FROM tool_audit_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${GONE})`)
      .toEqual([{ details: { input: "private" }, output: "result" }]);
    expect.soft(await queryClient`SELECT result FROM hook_executions WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${GONE})`)
      .toEqual([{ result: "result" }]);
    // The deleted agent's logs and traces stay for their numbers, without the identifiers and
    // delivered text that point at a conversation; the other agent's are untouched.
    expect.soft(await queryClient`SELECT conversation_id, message_id, parent_ref, prompt_tokens FROM ai_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${GONE})`)
      .toEqual([{ conversation_id: null, message_id: null, parent_ref: null, prompt_tokens: 10 }]);
    expect.soft(await queryClient`SELECT conversation_id, message_id, parent_conversation_id, parent_trace_id, delivered_text, intermediate_text, total_ms FROM pipeline_traces WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${GONE})`)
      .toEqual([{ conversation_id: null, message_id: null, parent_conversation_id: null, parent_trace_id: null, delivered_text: null, intermediate_text: null, total_ms: 1 }]);
    expect.soft(await queryClient`SELECT (conversation_id IS NOT NULL AND message_id IS NOT NULL AND parent_ref IS NOT NULL) AS whole FROM ai_logs WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${KEPT})`)
      .toEqual([{ whole: true }]);
    expect.soft(await queryClient`SELECT conversation_id IS NOT NULL AS has_conversation, delivered_text FROM pipeline_traces WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${KEPT})`)
      .toEqual([{ has_conversation: true, delivered_text: "private" }]);
    // A child agent's trace no longer points at the deleted caller's conversation, and no trace
    // of the deleted agent keeps a conversation id.
    expect.soft(await queryClient`SELECT parent_conversation_id FROM pipeline_traces WHERE conversation_id LIKE ${GONE + ":%"} ORDER BY conversation_id`)
      .toEqual([{ parent_conversation_id: null }]);
    expect(await counts(GONE)).toEqual({ pending: 0, tasks: 0, exchanges: 0, conversations: 0, messages: 0, memories: 0, documents: 0, chunks: 0, agents: 0 });
    expect(await counts(KEPT)).toEqual(intact);
  });

  it("keeps the agent's history when its deletion fails", async () => {
    await expect(deleteInstance(asInstanceSlug(REFUSED))).rejects.toThrow();

    expect(await counts(REFUSED)).toEqual(intact);
  });

  it("reports an agent that is not there", async () => {
    expect(await deleteInstance(asInstanceSlug(`${MARKER}-missing`))).toBe(false);
  });
});
