// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The conversation store's writes and single-conversation reads against a real
 * Postgres: the title cache, what a saved message keeps, the read of one
 * conversation and its messages, and the rename and delete cascades. Listing,
 * search, recent history, debug, counters and the cross-tenant refusals have
 * their own integration files beside this one and in `authz/`.
 *
 * Self-skips when no migrated database is reachable.
 */

import { randomUUID } from "node:crypto";
import { TaskState, type Task } from "@a2a-js/sdk";
import type { ServerCallContext } from "@a2a-js/sdk/server";
import { PostgresTaskStore } from "../server/a2a/postgres-task.store.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockTestResource, resolveDatabaseAvailability } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { getActiveTrigger, registerTrigger } from "../webhooks/active-triggers.js";
import { recordExchanges } from "../request-path/exchange.store.js";
import { initializeBufferedInsertQueues, shutdownBufferedInsertQueues } from "../utils/buffered-insert-queue.js";
import { orgScope, workspaceSetScope, type TenantScope } from "../authz/scope-filter.js";
import { asInstanceSlug, asInstanceUuid, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { ConversationStore, conversationStore } from "./store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-cstore-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let agent: InstanceSlug;
let agentId: InstanceUuid;
let childId: string;
let scope: TenantScope;
let n = 0;

/** A fresh conversation id of this run. */
const convId = (label = "c") => `${MARKER}-${label}-${++n}`;

async function newConversation(label?: string, values: { title?: string; userIdentifier?: string } = {}): Promise<string> {
  const id = convId(label);
  await queryClient`
    INSERT INTO conversations (conversation_id, instance_id, title, user_identifier)
    VALUES (${id}, ${agent}, ${values.title ?? null}, ${values.userIdentifier ?? null})`;
  return id;
}

async function setTitleInDb(id: string, title: string | null): Promise<void> {
  await queryClient`UPDATE conversations SET title = ${title} WHERE conversation_id = ${id}`;
}

async function count(table: "conversation_messages" | "ai_logs" | "conversation_state", id: string): Promise<number> {
  const column = table === "conversation_state" ? "scope_key" : "conversation_id";
  const [row] = await queryClient<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM ${queryClient(table)} WHERE ${queryClient(column)} = ${id}`;
  return row!.n;
}

async function addAiLog(id: string, callType: "conversation" | "service", tokens: number, cost: number): Promise<void> {
  await queryClient`
    INSERT INTO ai_logs (agent_id, provider, model, tier, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, duration_ms, call_type, conversation_id)
    VALUES (${agentId}, 'openai', 'gpt-4o', 'standard', ${tokens}, 0, ${tokens}, ${cost}, 1, ${callType}, ${id})`;
}

describe.skipIf(!DB_AVAILABLE)("conversation store (integration)", () => {
  beforeAll(async () => {
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    agent = asInstanceSlug(`${MARKER}-agent`);
    const [parent, child] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${agent}, 'Cstore agent', ${workspaceId}), (${agent + "-child"}, 'Child', ${workspaceId}) RETURNING id`;
    agentId = asInstanceUuid(parent.id);
    childId = child.id;
    scope = orgScope(orgId);
  });

  afterAll(async () => {
    await queryClient`DELETE FROM pipeline_traces WHERE conversation_id LIKE ${MARKER + "%"} OR (conversation_id IS NULL AND agent_id IN (${agentId}, ${childId}))`;
    await queryClient`DELETE FROM model_exchanges WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM oauth_states WHERE state LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM active_triggers WHERE contact_key LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM principal_secrets WHERE scope_key LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM ai_logs WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM conversation_state WHERE scope_key LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
  });

  describe("title", () => {
    it("saves a normalized title and answers later reads from the cache", async () => {
      const store = new ConversationStore();
      const id = await newConversation();

      await store.updateTitle(id, '"User: Prenotare una visita"');
      const [row] = await queryClient<{ title: string }[]>`SELECT title FROM conversations WHERE conversation_id = ${id}`;
      expect(row!.title).toBe("Prenotare una visita");

      // Changed behind the store's back: the cached title still answers.
      await setTitleInDb(id, "changed elsewhere");
      expect(await store.getTitle(id)).toBe("Prenotare una visita");
    });

    it("reads a title it has not cached from the database, then keeps it", async () => {
      const store = new ConversationStore();
      const id = await newConversation("t", { title: "From the database" });

      expect(await store.getTitle(id)).toBe("From the database");
      await setTitleInDb(id, "changed elsewhere");
      expect(await store.getTitle(id)).toBe("From the database");
    });

    it("does not cache a missing title", async () => {
      const store = new ConversationStore();
      const id = await newConversation();

      expect(await store.getTitle(id)).toBeNull();
      expect(await store.getTitle(convId("missing"))).toBeNull();
      await setTitleInDb(id, "Set later");
      expect(await store.getTitle(id)).toBe("Set later");
    });

    it("forgets the oldest title once a thousand newer ones are cached", async () => {
      const store = new ConversationStore();
      // No rows: every title the store returns below comes from its cache.
      for (let i = 0; i <= 1000; i++) await store.updateTitle(`${MARKER}-evict-${i}`, `title ${i}`);

      expect(await store.getTitle(`${MARKER}-evict-0`)).toBeNull();
      expect(await store.getTitle(`${MARKER}-evict-1000`)).toBe("title 1000");
    }, 30_000);

    it("a delete and a rename drop the cached title", async () => {
      const store = new ConversationStore();
      const deleted = await newConversation();
      const renamed = await newConversation();
      await store.updateTitle(deleted, "Gone");
      await store.updateTitle(renamed, "Moved");

      await store.deleteConversation(deleted, scope);
      await store.renameConversation(renamed, `${renamed}-new`, scope);

      expect(await store.getTitle(deleted)).toBeNull();
      expect(await store.getTitle(renamed)).toBeNull();
    });
  });

  it("clears the context prompt of the conversation", async () => {
    const id = await newConversation();
    await queryClient`UPDATE conversations SET context_prompt = 'one-shot' WHERE conversation_id = ${id}`;

    await conversationStore.clearContextPrompt(id);

    const [row] = await queryClient<{ context_prompt: string | null }[]>`SELECT context_prompt FROM conversations WHERE conversation_id = ${id}`;
    expect(row!.context_prompt).toBeNull();
  });

  describe("ensureConversation", () => {
    it("creates the row once, on the web channel with no contact unless told otherwise", async () => {
      const id = convId();

      expect(await conversationStore.ensureConversation(id, agent)).toEqual({ created: true });
      expect(await conversationStore.ensureConversation(id, agent, { channel: "telegram", userIdentifier: "user-42" }))
        .toEqual({ created: false });

      const [row] = await queryClient<{ instance_id: string; channel: string; user_identifier: string | null }[]>`
        SELECT instance_id, channel, user_identifier FROM conversations WHERE conversation_id = ${id}`;
      expect(row).toEqual({ instance_id: agent, channel: "telegram", user_identifier: "user-42" });
    });

    it("stores the default channel and an empty contact on a new row", async () => {
      const id = convId();

      await conversationStore.ensureConversation(id, agent);

      const [row] = await queryClient<{ channel: string; user_identifier: string | null }[]>`
        SELECT channel, user_identifier FROM conversations WHERE conversation_id = ${id}`;
      expect(row).toEqual({ channel: "web", user_identifier: null });
    });
  });

  describe("appendMessages", () => {
    it("saves nothing and leaves the conversation untouched for an empty list", async () => {
      const id = await newConversation();
      const [before] = await queryClient<{ updated_at: Date }[]>`SELECT updated_at FROM conversations WHERE conversation_id = ${id}`;

      await conversationStore.appendMessages(id, []);

      expect(await count("conversation_messages", id)).toBe(0);
      const [after] = await queryClient<{ updated_at: Date }[]>`SELECT updated_at FROM conversations WHERE conversation_id = ${id}`;
      expect(String(after!.updated_at)).toBe(String(before!.updated_at));
    });

    it("saves every message with its steps and reasoning, and moves the conversation's activity time", async () => {
      const id = await newConversation();
      await queryClient`UPDATE conversations SET updated_at = '2020-01-01T00:00:00Z' WHERE conversation_id = ${id}`;
      const steps = [{ index: 0, stepType: "tool-result" as const, text: "", toolCalls: [{ toolCallId: "c1", toolName: "search", args: { q: "test" } }], toolResults: [{ toolCallId: "c1", result: "ok" }], finishReason: "tool-calls", durationMs: 42 }];
      const reasoning = [{ type: "text" as const, text: "thinking…", signature: "sig" }];

      await conversationStore.appendMessages(id, [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "With tools", steps, reasoning },
      ]);

      // One insert stamps both rows with the same time, so their relative order
      // is not defined: read them by role.
      const { messages } = await conversationStore.getMessages(id);
      expect(messages.map((m) => [m.role, m.content]).sort()).toEqual([["assistant", "With tools"], ["user", "Hello"]]);
      expect(messages.find((m) => m.role === "user")).toMatchObject({ steps: null, reasoning: null, attachments: null, metadata: null });
      expect(messages.find((m) => m.role === "assistant")).toMatchObject({ steps, reasoning });
      const [row] = await queryClient<{ updated_at: Date }[]>`SELECT updated_at FROM conversations WHERE conversation_id = ${id}`;
      expect(new Date(row!.updated_at).getTime()).toBeGreaterThan(Date.parse("2020-01-02T00:00:00Z"));
    });

    it("stamps a message with its arrival time when given, and with the save time otherwise", async () => {
      const id = await newConversation();
      const arrival = new Date("2026-07-10T18:00:00.000Z");
      const before = Date.now();

      await conversationStore.appendMessages(id, [{ role: "user", content: "Hi", createdAt: arrival }]);
      await conversationStore.appendMessages(id, [{ role: "assistant", content: "x" }]);

      const { messages } = await conversationStore.getMessages(id);
      expect(messages[0]!.createdAt).toEqual(arrival);
      expect(messages[1]!.createdAt!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    });

    // Postgres rejects a NUL byte in `text` (22021) and in a `jsonb` string (22P05).
    it("saves text and JSON carrying NUL bytes, without them", async () => {
      const id = await newConversation();
      const nul = String.fromCharCode(0);

      await conversationStore.appendMessages(id, [
        {
          role: "assistant",
          content: `prefix${nul}suffix`,
          steps: [{ index: 0, stepType: "tool-result", text: `prefix${nul}suffix`, toolCalls: [{ toolCallId: "c1", toolName: "x", args: { q: `with${nul}nul` } }], toolResults: [{ toolCallId: "c1", result: `ok${nul}` }], finishReason: "stop", durationMs: 1 }] as never,
          reasoning: [{ type: "text", text: `r${nul}` }] as never,
          attachments: [{ kind: "url", url: `https://x${nul}` }] as never,
          metadata: { note: `m${nul}` },
        },
      ]);

      const [message] = (await conversationStore.getMessages(id)).messages;
      expect(message!.content).toBe("prefixsuffix");
      expect(message!.steps![0]!.text).toBe("prefixsuffix");
      expect(message!.metadata).toEqual({ note: "m" });
      expect(JSON.stringify(message)).not.toContain("\\u0000");
    });
  });

  describe("getMessagesById", () => {
    it("returns the named messages of the conversation with their metadata and stored copies, and none of another", async () => {
      const id = await newConversation();
      const other = await newConversation();
      const [userId, replyId, strayId] = [randomUUID(), randomUUID(), randomUUID()];
      await conversationStore.appendMessages(id, [
        { id: userId, role: "user", content: "look", metadata: { attachmentKinds: ["image"] } },
        { id: replyId, role: "assistant", content: "A red bike" },
      ]);
      await conversationStore.appendMessages(other, [{ id: strayId, role: "user", content: "elsewhere" }]);
      const copy = { type: "image" as const, s3Key: "attachments/a/c/x.jpg" };
      await conversationStore.setMessageAttachments(id, userId, [copy]);

      const rows = await conversationStore.getMessagesById(id, [userId, replyId, strayId]);

      expect(rows.sort((a, b) => a.role.localeCompare(b.role))).toEqual([
        { id: replyId, role: "assistant", content: "A red bike", metadata: null, attachments: null },
        { id: userId, role: "user", content: "look", metadata: { attachmentKinds: ["image"] }, attachments: [copy] },
      ]);
      expect(await conversationStore.getMessagesById(id, [])).toEqual([]);
    });
  });

  describe("getConversation", () => {
    it("returns the conversation with its agent, contact, display title and usage totals", async () => {
      const id = await newConversation("detail", { title: "Assistente: Orari", userIdentifier: "anna@example.com" });
      await addAiLog(id, "conversation", 1200, 0.004);
      await addAiLog(id, "service", 300, 0.001);

      const detail = await conversationStore.getConversation(id, scope);

      expect(detail).toMatchObject({
        conversationId: id,
        title: "Orari",
        userIdentifier: "anna@example.com",
        instanceId: agent,
        instanceName: "Cstore agent",
        totalTokens: 1500,
        conversationTokens: 1200,
        serviceTokens: 300,
      });
      expect(detail!.totalCost).toBeCloseTo(0.005, 6);
      expect(detail!.conversationCost).toBeCloseTo(0.004, 6);
      expect(detail!.serviceCost).toBeCloseTo(0.001, 6);
      expect(detail!.createdAt).toBeInstanceOf(Date);
    });

    it("returns zero usage and an empty title for a conversation without either", async () => {
      const detail = await conversationStore.getConversation(await newConversation(), scope);

      expect(detail).toMatchObject({ title: null, summary: null, messageCount: 0, totalTokens: 0, totalCost: 0 });
    });

    it("returns nothing for an unknown conversation", async () => {
      expect(await conversationStore.getConversation(convId("missing"), scope)).toBeNull();
    });
  });

  it("lists nothing for a caller whose scope reaches no workspace", async () => {
    await newConversation();

    expect(await conversationStore.listConversations({ scope: workspaceSetScope(new Set()) })).toEqual({ conversations: [], total: 0 });
  });

  describe("searchConversations", () => {
    it("returns a conversation matched by its id with no snippet, and its contact", async () => {
      const id = await newConversation("byid", { userIdentifier: "+393331234567" });

      const { conversations } = await conversationStore.searchConversations(id, { scope });

      expect(conversations.find((c) => c.conversationId === id)).toMatchObject({
        matchCount: 0,
        bestSnippet: "",
        userIdentifier: "+393331234567",
      });
    });

    it("treats LIKE wildcards in the query as literal characters", async () => {
      const literal = await newConversation("50%_x");
      const lookalike = await newConversation("50ab_x");

      const found = (await conversationStore.searchConversations("50%_x", { scope })).conversations.map((c) => c.conversationId);

      expect(found).toContain(literal);
      expect(found).not.toContain(lookalike);
    });
  });

  describe("getMessages", () => {
    it("pages through the messages oldest first, with the total", async () => {
      const id = await newConversation();
      await queryClient`
        INSERT INTO conversation_messages (conversation_id, role, content, created_at)
        SELECT ${id}, 'user', 'm' || n, '2026-03-01T10:00:00Z'::timestamptz + n * interval '1 minute'
        FROM generate_series(1, 55) n`;

      const first = await conversationStore.getMessages(id);
      const last = await conversationStore.getMessages(id, { limit: 10, offset: 50 });

      expect(first.total).toBe(55);
      expect(first.messages).toHaveLength(50);
      expect(first.messages[0]!.content).toBe("m1");
      expect(last.messages.map((m) => m.content)).toEqual(["m51", "m52", "m53", "m54", "m55"]);
    });

    it("returns an empty page for a conversation without messages", async () => {
      expect(await conversationStore.getMessages(convId("empty"))).toEqual({ messages: [], total: 0 });
    });

    it("returns a message's metadata and its attachments without the storage bucket", async () => {
      const id = await newConversation();
      const metadata = { originalKind: "audio", audio: { durationSec: 1.5, sttProvider: "openai" } };
      await conversationStore.appendMessages(id, [
        {
          role: "user",
          content: "foto",
          metadata,
          attachments: [{ type: "image", s3Key: "attachments/a/c/x.jpg", bucket: "acme-private", sizeBytes: 3 }] as never,
        },
      ]);

      const [message] = (await conversationStore.getMessages(id)).messages;

      expect(message!.metadata).toEqual(metadata);
      expect(message!.attachments).toEqual([{ type: "image", s3Key: "attachments/a/c/x.jpg", sizeBytes: 3 }]);
    });
  });

  describe("getRecentMessages", () => {
    it("returns the newest fifteen messages unless asked for another number, as role and content only", async () => {
      const id = await newConversation();
      await queryClient`
        INSERT INTO conversation_messages (conversation_id, role, content, created_at, metadata)
        SELECT ${id}, 'user', 'm' || n, '2026-03-01T10:00:00Z'::timestamptz + n * interval '1 minute', '{"k":1}'::jsonb
        FROM generate_series(1, 20) n`;

      const recent = await conversationStore.getRecentMessages(id);

      expect(recent).toHaveLength(15);
      expect(recent[0]).toEqual({ role: "user", content: "m6" });
      expect(await conversationStore.getRecentMessages(id, 5)).toHaveLength(5);
    });
  });

  it("gives the debug of a message without a trace or recorded runs an empty request path", async () => {
    const id = await newConversation();
    const messageId = crypto.randomUUID();
    await conversationStore.appendMessages(id, [{ id: messageId, role: "assistant", content: "x" }]);

    expect(await conversationStore.getMessageDebug(agentId, id, messageId)).toEqual({
      debugPayload: null,
      steps: null,
      content: "x",
      turn: null,
      summary: null,
      path: { turnStartedAt: null, replySentAt: null, deliveredText: null, intermediateText: null, modelCalls: [], hookRuns: [] },
    });
  });

  describe("deleteConversation", () => {
    it.each([false, true])("removes only the agent's A2A context tasks (renamed: %s)", async (rename) => {
      const contextId = randomUUID();
      const id = `${agent}:agent:a2a:${contextId}`;
      await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${id}, ${agent})`;
      const call = {} as ServerCallContext;
      const view = new PostgresTaskStore().viewFor(agent);
      const other = new PostgresTaskStore().viewFor(`${agent}-other`);
      const task: Task = { id: randomUUID(), contextId, status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: new Date().toISOString() }, artifacts: [], history: [], metadata: undefined };
      const completed = { ...task, id: randomUUID(), status: { ...task.status!, state: TaskState.TASK_STATE_COMPLETED } };
      const anotherContext = { ...completed, id: randomUUID(), contextId: randomUUID() };
      const release = await lockTestResource("itest:a2a-tasks-table", "shared");
      try {
        await view.save(task, call);
        await view.save(completed, call);
        await view.save(anotherContext, call);
        await other.save(task, call);
        const target = rename ? `${agent}:archive:${contextId}` : id;
        if (rename) {
          expect(await conversationStore.renameConversation(id, target, scope)).toBe(true);
          await view.save(completed, call);
          expect(await view.load(completed.id, call)).toMatchObject({ contextId });
        }
        expect(await conversationStore.deleteConversation(target, scope)).toBe(true);
        // Read through a fresh store: what any process sees, not this one's running copy.
        const stored = new PostgresTaskStore().viewFor(agent);
        expect(await stored.load(task.id, call)).toBeUndefined();
        expect(await stored.load(completed.id, call)).toBeUndefined();
        expect(await stored.load(anotherContext.id, call)).toBeDefined();
        expect(await new PostgresTaskStore().viewFor(`${agent}-other`).load(task.id, call)).toBeDefined();
      } finally {
        await queryClient`DELETE FROM a2a_tasks WHERE task_id IN ${queryClient([task.id, completed.id, anotherContext.id])}`;
        await release();
      }
    });

    it.each([false, true])("detaches a child trace without deleting it (renamed caller: %s)", async (rename) => {
      const id = await newConversation();
      const child = convId("child");
      const other = convId("other");
      await queryClient`
        INSERT INTO pipeline_traces (agent_id, conversation_id, channel, total_ms, parent_conversation_id, parent_trace_id)
        VALUES (${agentId}, ${id}, 'web', 1, null, null),
               (${childId}, ${child}, 'agent', 2, ${id}, gen_random_uuid()),
               (${childId}, ${child}, 'agent', 3, ${other}, null)`;
      const target = rename ? `${id}-archive` : id;
      if (rename) {
        expect(await conversationStore.renameConversation(id, target, scope)).toBe(true);
        expect.soft(await queryClient`SELECT parent_conversation_id FROM pipeline_traces WHERE conversation_id = ${child} AND total_ms = 2`)
          .toEqual([{ parent_conversation_id: target }]);
      }
      expect(await conversationStore.deleteConversation(target, scope)).toBe(true);
      expect(await queryClient`
        SELECT parent_conversation_id, parent_trace_id FROM pipeline_traces
        WHERE conversation_id IN (${child}, ${id}, ${target}) ORDER BY total_ms`).toEqual([
        { parent_conversation_id: null, parent_trace_id: null },
        { parent_conversation_id: other, parent_trace_id: null },
      ]);
    });

    it("leaves a trace without a conversation (a deleted agent's) out of every conversation's view", async () => {
      const id = await newConversation();
      await conversationStore.appendMessages(id, [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]);
      await queryClient`
        INSERT INTO pipeline_traces (agent_id, conversation_id, channel, total_ms, prompt_tokens)
        VALUES (${agentId}, null, 'web', 1, 777), (${agentId}, ${id}, 'web', 2, 11)`;

      // Only the trace that names the conversation counts toward its messages.
      const stats = await conversationStore.getMessageTokenStats(agentId, id);
      expect(Object.values(stats).map((m) => m.promptTokens ?? null).filter((n) => n !== null)).not.toContain(777);

      // Renaming and deleting the conversation never matches the null trace.
      expect(await conversationStore.renameConversation(id, `${id}-renamed`, scope)).toBe(true);
      expect(await conversationStore.deleteConversation(`${id}-renamed`, scope)).toBe(true);
      expect(await queryClient`SELECT prompt_tokens FROM pipeline_traces WHERE agent_id = ${agentId} AND conversation_id IS NULL AND prompt_tokens = 777`)
        .toHaveLength(1);
    });

    it("removes the conversation with its messages, usage and state", async () => {
      const id = await newConversation();
      await conversationStore.appendMessages(id, [{ role: "user", content: "bye" }]);
      await addAiLog(id, "conversation", 10, 0.0001);
      await queryClient`INSERT INTO conversation_state (scope, scope_key, data) VALUES ('conversation', ${id}, '{}'::jsonb)`;

      expect(await conversationStore.deleteConversation(id, scope)).toBe(true);

      expect(await conversationStore.getConversation(id, scope)).toBeNull();
      expect(await count("conversation_messages", id)).toBe(0);
      expect(await count("ai_logs", id)).toBe(0);
      expect(await count("conversation_state", id)).toBe(0);
    });

    it("reports an unknown conversation as not deleted", async () => {
      expect(await conversationStore.deleteConversation(convId("missing"), scope)).toBe(false);
    });
  });

  it("clears a stale one-shot prompt when a webhook reuses a conversation", async () => {
    const id = await newConversation();
    await queryClient`UPDATE conversations SET context_prompt = 'old trigger' WHERE conversation_id = ${id}`;
    await conversationStore.ensureConversation(id, agent, { source: "webhook", contextPrompt: null });
    expect((await conversationStore.openConversationTurn(id, agent)).contextPrompt).toBeNull();
  });

  describe("renameConversation", () => {
    it("moves the messages, usage and state to the new id", async () => {
      const id = await newConversation();
      const newId = `${id}-archived`;
      await conversationStore.appendMessages(id, [{ role: "user", content: "hi" }]);
      await addAiLog(id, "conversation", 10, 0.0001);
      await queryClient`INSERT INTO conversation_state (scope, scope_key, data) VALUES ('conversation', ${id}, '{}'::jsonb)`;

      expect(await conversationStore.renameConversation(id, newId, scope, "Archived")).toBe(true);

      expect(await conversationStore.getConversation(id, scope)).toBeNull();
      expect((await conversationStore.getConversation(newId, scope))?.title).toBe("Archived");
      expect(await count("conversation_messages", newId)).toBe(1);
      expect(await count("ai_logs", newId)).toBe(1);
      expect(await count("conversation_state", newId)).toBe(1);
      expect(await count("conversation_messages", id)).toBe(0);
    });

    it("leaves what is bound to the contact's address (credentials, OAuth state, reply route) at the old id", async () => {
      const id = await newConversation();
      const next = `${id}-renamed`;
      await conversationStore.appendMessages(id, [{ role: "user", content: "hi" }]);
      await queryClient`INSERT INTO principal_secrets (scope, scope_key, key, value) VALUES ('conversation', ${id}, 'key', 'ciphertext')`;
      await queryClient`INSERT INTO oauth_states (state, conversation_id, instance_id, provider, expires_at)
        VALUES (${id}, ${id}, ${agent}, 'google', now() + interval '10 minutes')`;
      await registerTrigger(agent, "slack", "C123", id);

      expect(await conversationStore.renameConversation(id, next, scope)).toBe(true);

      expect(await count("conversation_messages", next)).toBe(1);
      expect(await queryClient`SELECT scope_key FROM principal_secrets WHERE scope = 'conversation' AND scope_key IN (${id}, ${next})`)
        .toEqual([{ scope_key: id }]);
      expect(await queryClient`SELECT conversation_id FROM oauth_states WHERE state = ${id}`).toEqual([{ conversation_id: id }]);
      expect(await getActiveTrigger(agent, "slack", "C123")).toBe(id);
    });

    it("keeps replies at the original address after RESET until that conversation is deleted", async () => {
      const id = `${agent}:whatsapp:+39100`;
      const archive = `${id}#12345`;
      await conversationStore.ensureConversation(id, agent, { channel: "whatsapp" });
      await registerTrigger(agent, "whatsapp", "+39100", id);
      const destination = () => getActiveTrigger(agent, "whatsapp", "+39100");

      expect(await conversationStore.renameConversation(id, archive, scope)).toBe(true);
      expect(await destination()).toBe(id);
      expect(await conversationStore.deleteConversation(archive, scope)).toBe(true);
      expect(await destination()).toBe(id);
      expect(await conversationStore.ensureConversation(id, agent, { channel: "whatsapp" })).toEqual({ created: true });
      expect(await conversationStore.deleteConversation(id, scope)).toBe(true);
      expect(await destination()).toBeNull();
    });

    it("moves raw exchanges with a rename, and a deletion removes the credentials and OAuth state it owns", async () => {
      const id = await newConversation();
      const next = `${id}-archived`;
      await queryClient`INSERT INTO model_exchanges (agent_id, ai_log_id, conversation_id, step_index, request)
        VALUES (${agentId}, gen_random_uuid(), ${id}, 0, '{"prompt":"private"}')`;
      expect(await conversationStore.renameConversation(id, next, scope)).toBe(true);
      expect(await queryClient`SELECT conversation_id FROM model_exchanges WHERE conversation_id IN (${id}, ${next})`)
        .toEqual([{ conversation_id: next }]);
      expect(await conversationStore.deleteConversation(next, scope)).toBe(true);
      expect(await queryClient`SELECT 1 FROM model_exchanges WHERE conversation_id IN (${id}, ${next})`).toEqual([]);

      const owner = await newConversation();
      await queryClient`INSERT INTO principal_secrets (scope, scope_key, key, value)
        VALUES ('conversation', ${owner}, 'key', 'ciphertext'), ('other', ${owner}, 'key', 'unrelated')`;
      await queryClient`INSERT INTO oauth_states (state, conversation_id, instance_id, provider, expires_at)
        VALUES (${owner}, ${owner}, ${agent}, 'google', now() + interval '10 minutes'),
               (${`${owner}-shared`}, ${owner}, ${agent}, 'mcp-shared:panel', now() + interval '10 minutes')`;
      expect(await conversationStore.deleteConversation(owner, scope)).toBe(true);
      expect(await queryClient`SELECT 1 FROM oauth_states WHERE state = ${owner}`).toEqual([]);
      expect(await queryClient`SELECT scope FROM principal_secrets WHERE scope_key = ${owner}`).toEqual([{ scope: "other" }]);
      expect(await queryClient`SELECT conversation_id FROM oauth_states WHERE state = ${`${owner}-shared`}`).toEqual([{ conversation_id: owner }]);
    });

    it("includes the last turn's buffered exchanges in a rename and deletion", async () => {
      const id = await newConversation();
      const next = `${id}-archived`;
      const queueExchange = (conversationId: string) => recordExchanges(randomUUID(), { agentId, conversationId }, [{
        stepIndex: 0, attempt: 1, status: 200, request: { prompt: "private" }, response: {},
      }]);
      initializeBufferedInsertQueues(db);
      try {
        queueExchange(id);
        await conversationStore.renameConversation(id, next, scope);
        expect.soft(await queryClient`SELECT conversation_id FROM model_exchanges WHERE conversation_id = ${next}`)
          .toEqual([{ conversation_id: next }]);
        queueExchange(next);
        await conversationStore.deleteConversation(next, scope);
      } finally {
        await shutdownBufferedInsertQueues();
      }
      expect(await queryClient`SELECT id FROM model_exchanges WHERE conversation_id IN (${id}, ${next})`).toEqual([]);
    });

    it("changes only the title when the id stays the same", async () => {
      const id = await newConversation("same", { title: "Before" });
      await conversationStore.appendMessages(id, [{ role: "user", content: "hi" }]);

      expect(await conversationStore.renameConversation(id, id, scope, "Renamed only")).toBe(true);

      expect((await conversationStore.getConversation(id, scope))?.title).toBe("Renamed only");
      expect(await count("conversation_messages", id)).toBe(1);
    });

    it("reports an unknown conversation as not renamed", async () => {
      const id = convId("missing");

      expect(await conversationStore.renameConversation(id, id, scope, "x")).toBe(false);
    });
  });

  describe("replaceOldestMessages", () => {
    it("replaces the oldest messages with one summary message", async () => {
      const id = await newConversation();
      await queryClient`
        INSERT INTO conversation_messages (conversation_id, role, content, created_at)
        SELECT ${id}, 'user', 'm' || n, '2026-03-01T10:00:00Z'::timestamptz + n * interval '1 minute'
        FROM generate_series(1, 4) n`;

      await conversationStore.replaceOldestMessages(id, (await conversationStore.getMessages(id, { limit: 2 })).messages.map((m) => m.id), "Summary here");

      const contents = (await conversationStore.getMessages(id, { limit: 10 })).messages.map((m) => m.content).sort();
      expect(contents).toEqual(["[Room history summary]\nSummary here", "m3", "m4"].sort());
    });

    it("writes no summary for a conversation without messages", async () => {
      const id = await newConversation();

      await conversationStore.replaceOldestMessages(id, [], "unused");

      expect(await count("conversation_messages", id)).toBe(0);
    });
  });
});
