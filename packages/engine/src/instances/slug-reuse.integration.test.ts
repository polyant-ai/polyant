// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A slug taken again after its quarantine: the agent that takes it, in another
 * organization, reads nothing of the agent that held it. Covers the records a
 * deletion keeps, and what a turn still running at the delete writes after it.
 * Self-skips without a database; CI_REQUIRE_DB makes an absent one a failure there.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { listAuditLogs } from "../audit/audit-query.store.js";
import { orgScope } from "../authz/scope-filter.js";
import { conversationStore } from "../conversations/store.js";
import { createAgent } from "./create-agent.js";
import { importNewInstance } from "./import.service.js";
import { deleteInstance } from "./store.js";
import { asInstanceSlug } from "./identifiers.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-reuse-${Date.now()}`;
let orgA: string;
let orgB: string;
let n = 0;

async function plantOrg(suffix: string): Promise<string> {
  const [org] = await queryClient<{ id: string }[]>`
    INSERT INTO organizations (slug, name, is_default) VALUES (${`${MARKER}-${suffix}`}, 'reuse', false) RETURNING id`;
  await queryClient`INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${`${MARKER}-${suffix}`}, 'reuse', false)`;
  return org!.id;
}

/** Org A's agent is deleted, then a turn that was still running saves what it had. */
async function deletedAgentWithLateWrites(): Promise<{ slug: string; contact: string }> {
  const slug = `${MARKER}-${++n}`;
  const contact = `${slug}:telegram:42`;
  await createAgent({ slug, name: "Old" }, { orgId: orgA });
  await conversationStore.ensureConversation(contact, asInstanceSlug(slug), { channel: "telegram" });
  await queryClient`
    INSERT INTO tool_audit_logs (instance_id, conversation_id, tool_name, action, output)
    VALUES (${slug}, ${contact}, 'crm', 'read', 'record of org A')`;
  await deleteInstance(asInstanceSlug(slug));

  await conversationStore.appendMessages(contact, [{ role: "user", content: "message to org A" }]);
  const lateContact = `${slug}:telegram:43`;
  await conversationStore.ensureConversation(lateContact, asInstanceSlug(slug), { channel: "telegram" });
  await conversationStore.appendMessages(lateContact, [{ role: "user", content: "another message to org A" }]);
  await queryClient`
    INSERT INTO conversation_state (scope_key, instance_id, data) VALUES (${contact}, ${slug}, '{"owner":"org A"}')`;
  await queryClient`
    INSERT INTO principal_secrets (scope, scope_key, instance_id, key, value)
    VALUES ('conversation', ${contact}, ${slug}, 'token', 'x')`;

  // The quarantine passes.
  await queryClient`UPDATE freed_agent_slugs SET freed_at = freed_at - interval '25 hours' WHERE slug = ${slug}`;
  await queryClient`
    INSERT INTO hook_executions (instance_id, conversation_id, hook_id, event, action_type, tool_name, success, duration_ms)
    VALUES (${slug}, ${contact}, gen_random_uuid(), 'message_received', 'function', 'crm', true, 1)`;
  await queryClient`
    INSERT INTO pipeline_traces (instance_id, conversation_id, channel, total_ms, delivered_text)
    VALUES (${slug}, ${contact}, 'telegram', 1, 'reply of org A')`;
  await queryClient`
    INSERT INTO ai_logs (instance_id, conversation_id, provider, model, tier, prompt_tokens, completion_tokens,
      total_tokens, estimated_cost_usd, duration_ms)
    VALUES (${slug}, ${contact}, 'openai', 'gpt-4o', 'standard', 1, 1, 2, 0, 1)`;

  return { slug, contact };
}

async function expectNothingLeft(slug: string, contact: string): Promise<void> {
  expect(await conversationStore.getRecentMessages(contact)).toEqual([]);
  const [left] = await queryClient<{ conversations: number; state: number; secrets: number }[]>`
    SELECT
      (SELECT count(*)::int FROM conversations WHERE instance_id = ${slug}) AS conversations,
      (SELECT count(*)::int FROM conversation_state WHERE instance_id = ${slug}) AS state,
      (SELECT count(*)::int FROM principal_secrets WHERE instance_id = ${slug}) AS secrets`;
  expect(left).toEqual({ conversations: 0, state: 0, secrets: 0 });
}

describe.skipIf(!DB_AVAILABLE)("an agent that takes a deleted agent's slug (integration)", () => {
  beforeAll(async () => {
    orgA = await plantOrg("a");
    orgB = await plantOrg("b");
  });

  afterAll(async () => {
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  });

  it("reads none of the deleted agent's kept records", async () => {
    const { slug, contact } = await deletedAgentWithLateWrites();
    await createAgent({ slug, name: "New" }, { orgId: orgB });

    const logs = await listAuditLogs({ scope: orgScope(orgB), instanceId: asInstanceSlug(slug) });

    expect(logs.items).toEqual([]);
    const [left] = await queryClient<{ records: number; setAside: number }[]>`
      WITH records AS (
        SELECT instance_id, conversation_id FROM tool_audit_logs
        UNION ALL SELECT instance_id, conversation_id FROM hook_executions
        UNION ALL SELECT instance_id, conversation_id FROM pipeline_traces
        UNION ALL SELECT instance_id, conversation_id FROM ai_logs
      )
      SELECT
        count(*) FILTER (WHERE instance_id = ${slug} OR conversation_id = ${contact})::int AS records,
        count(*) FILTER (WHERE instance_id = ${"~" + slug})::int AS "setAside"
      FROM records`;
    expect(left).toEqual({ records: 0, setAside: 4 });
  });

  it("saves nothing, state included, into a conversation deleted while the turn ran", async () => {
    const { contact } = await deletedAgentWithLateWrites();
    let wrote = false;

    await conversationStore.appendMessages(contact, [{ role: "user", content: "late" }], {
      inTransaction: async (tx) => {
        await tx.execute(sql`INSERT INTO conversation_state (scope_key, data) VALUES (${`${contact}:late`}, '{}')`);
        wrote = true;
      },
    });

    expect(wrote).toBe(true);
    const [left] = await queryClient<{ messages: number; state: number }[]>`
      SELECT
        (SELECT count(*)::int FROM conversation_messages WHERE conversation_id = ${contact}) AS messages,
        (SELECT count(*)::int FROM conversation_state WHERE scope_key = ${`${contact}:late`}) AS state`;
    expect(left).toEqual({ messages: 0, state: 0 });
  });

  it("starts, when created, without what was written under the slug after the delete", async () => {
    const { slug, contact } = await deletedAgentWithLateWrites();

    await createAgent({ slug, name: "New" }, { orgId: orgB });

    await expectNothingLeft(slug, contact);
  });

  it("starts, when imported, without what was written under the slug after the delete", async () => {
    const { slug, contact } = await deletedAgentWithLateWrites();

    await importNewInstance({
      version: "1.3",
      exportedAt: "2026-07-28T00:00:00.000Z",
      type: "instance",
      instance: {
        slug, name: "Imported", description: null, status: "active", provider: "openai", model: "gpt-4o",
        memoryEnabled: false, knowledgeEnabled: false, langsmithEnabled: false, authEnabled: false,
        prompts: [], skills: [], manualTools: [], secrets: [], channels: [], skillEnv: [], room: null, eventSources: [],
      },
    }, orgB);

    await expectNothingLeft(slug, contact);
  });

  it("keeps a live agent's data when its slug is asked for again", async () => {
    const slug = `${MARKER}-${++n}`;
    const contact = `${slug}:telegram:42`;
    await createAgent({ slug, name: "Live" }, { orgId: orgA });
    await conversationStore.ensureConversation(contact, asInstanceSlug(slug), { channel: "telegram" });
    await conversationStore.appendMessages(contact, [{ role: "user", content: "kept" }]);

    await expect(createAgent({ slug, name: "Other" }, { orgId: orgB })).rejects.toThrow(/already exists/);

    expect(await conversationStore.getRecentMessages(contact)).toHaveLength(1);
  });
});
