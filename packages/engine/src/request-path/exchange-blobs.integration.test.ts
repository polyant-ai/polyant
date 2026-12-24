// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Debug exchanges keep an agent's prompt and tool definitions once. What breaks
 * if this is wrong: a read returns a different request than was sent, a blob is
 * swept while a row still needs it, or the table grows by a row per exchange.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { db, queryClient } from "../database/client.js";
import { asInstanceUuid, asInstanceSlug } from "../instances/identifiers.js";
import { deleteInstance } from "../instances/store.js";
import { sweepExchangeBlobs } from "../analytics/cleanup.js";
import { flushBufferedInsertQueues, initializeBufferedInsertQueues } from "../utils/buffered-insert-queue.js";
import { recordExchanges } from "./exchange.store.js";
import { readExchanges } from "./request-path.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-blobs-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const SYSTEM = `You are an assistant. ${"Follow the rules. ".repeat(100)}`;
const TOOLS = Array.from({ length: 6 }, (_, i) => ({ name: `tool_${i}`, description: "x".repeat(300), input_schema: { type: "object" } }));

const body = (tail: string, question: string) => ({
  model: "m",
  system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }, { type: "text", text: tail }],
  tools: TOOLS,
  messages: [{ role: "user", content: question }],
});

const ids: string[] = [];
let agent: string;
let other: string;

async function seedAgent(slug: string, workspaceId: string): Promise<string> {
  const [{ id }] = await queryClient<{ id: string }[]>`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${slug}, ${workspaceId}) RETURNING id`;
  ids.push(id);
  return id;
}

async function record(agentId: string, conversationId: string, request: unknown): Promise<string> {
  const aiLogId = randomUUID();
  const messageId = randomUUID();
  recordExchanges(
    aiLogId,
    { messageId, conversationId, agentId: asInstanceUuid(agentId), system: SYSTEM },
    [{ stepIndex: 0, attempt: 1, status: 200, request, response: { ok: true } }],
  );
  await flushBufferedInsertQueues();
  return JSON.stringify({ aiLogId, messageId });
}

const blobCount = async (agentId: string) =>
  Number((await queryClient`SELECT count(*)::int AS n FROM model_exchange_blobs WHERE agent_id = ${agentId}`)[0]!.n);

describe.skipIf(!DB_AVAILABLE)("exchange blobs (integration)", () => {
  beforeAll(async () => {
    initializeBufferedInsertQueues(db);
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'b', false) RETURNING id`;
    const [{ id: wsId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'b', false) RETURNING id`;
    agent = await seedAgent(`${MARKER}-a`, wsId);
    other = await seedAgent(`${MARKER}-b`, wsId);
  });

  afterAll(async () => {
    await queryClient`DELETE FROM model_exchanges WHERE agent_id = ANY(${ids})`;
    await queryClient`DELETE FROM model_exchange_blobs WHERE agent_id = ANY(${ids})`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
  });

  it("keeps one blob for two exchanges and reads each request back as it was sent", async () => {
    const r1 = body("tail one", "first question");
    const r2 = body("tail two", "second question");
    await record(agent, `${MARKER}-c1`, r1);
    await record(agent, `${MARKER}-c2`, r2);

    // One blob for the prompt, one for the tools; not one per exchange.
    expect(await blobCount(agent)).toBe(2);
    const stored = await queryClient<{ size: number }[]>`
      SELECT length(request::text) AS size FROM model_exchanges WHERE conversation_id LIKE ${MARKER + "-c%"}`;
    for (const row of stored) expect(row.size).toBeLessThan(600);

    for (const [conv, request] of [[`${MARKER}-c1`, r1], [`${MARKER}-c2`, r2]] as const) {
      const [row] = await queryClient<{ ai_log_id: string; message_id: string }[]>`
        SELECT ai_log_id, message_id FROM model_exchanges WHERE conversation_id = ${conv}`;
      const read = await readExchanges(asInstanceUuid(agent), conv, row!.message_id, row!.ai_log_id);
      expect(read).toHaveLength(1);
      expect(read[0]!.request).toEqual(request);
    }
  });

  it("does not share blobs between agents and keeps unowned exchanges inline", async () => {
    await record(other, `${MARKER}-c3`, body("t", "q"));
    expect(await blobCount(other)).toBe(2);
    const aiLogId = randomUUID();
    recordExchanges(aiLogId, { system: SYSTEM }, [{ stepIndex: 0, attempt: 1, status: 200, request: body("t", "q"), response: null }]);
    await flushBufferedInsertQueues();
    const [row] = await queryClient<{ request_blobs: unknown; size: number }[]>`
      SELECT request_blobs, length(request::text) AS size FROM model_exchanges WHERE ai_log_id = ${aiLogId}`;
    expect(row!.request_blobs).toBeNull();
    expect(row!.size).toBeGreaterThan(SYSTEM.length);
    await queryClient`DELETE FROM model_exchanges WHERE ai_log_id = ${aiLogId}`;
  });

  it("reads a placeholder, not an error, when the blob is gone", async () => {
    const key = JSON.parse(await record(agent, `${MARKER}-c4`, body("t", "q"))) as { aiLogId: string; messageId: string };
    await queryClient`DELETE FROM model_exchange_blobs WHERE agent_id = ${agent}`;
    const [read] = await readExchanges(asInstanceUuid(agent), `${MARKER}-c4`, key.messageId, key.aiLogId);
    const request = read!.request as { system: { text: string }[]; tools: string; messages: unknown };
    expect(request.tools).toMatch(/no longer available/);
    expect(request.system[0]!.text).toMatch(/no longer available/);
    expect(request.messages).toEqual([{ role: "user", content: "q" }]);
  });

  it("sweeps a blob only when no exchange of its agent can reference it", async () => {
    await record(agent, `${MARKER}-c5`, body("t", "q"));
    const live = await blobCount(agent);
    expect(live).toBe(2);

    // Recently used: nothing goes, even with exchanges.
    await sweepExchangeBlobs();
    expect(await blobCount(agent)).toBe(live);

    // Used long before the oldest remaining exchange: no row can reference it.
    await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - interval '3 hours' WHERE agent_id = ${agent}`;
    await queryClient`UPDATE model_exchanges SET created_at = now() - interval '2 hours' WHERE agent_id = ${agent}`;
    await sweepExchangeBlobs();
    expect(await blobCount(agent)).toBe(0);

    // Used after the oldest exchange was written: a row may still point at it.
    await record(agent, `${MARKER}-c6`, body("t", "q"));
    await queryClient`UPDATE model_exchanges SET created_at = now() - interval '2 hours' WHERE conversation_id = ${MARKER + "-c6"}`;
    await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - interval '4 hours' WHERE agent_id = ${agent}`;
    await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - interval '90 minutes' WHERE agent_id = ${agent} AND hash = (SELECT min(hash) FROM model_exchange_blobs WHERE agent_id = ${agent})`;
    await sweepExchangeBlobs();
    expect(await blobCount(agent)).toBe(1);

    // No exchange left at all: the rest goes.
    await queryClient`DELETE FROM model_exchanges WHERE agent_id = ${agent}`;
    await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - interval '2 hours' WHERE agent_id = ${agent}`;
    await sweepExchangeBlobs();
    expect(await blobCount(agent)).toBe(0);
  });

  it("keeps a blob whose exchange is still being written", async () => {
    // The blob goes in first: until its row lands, the agent has no exchange, or only others'.
    await record(agent, `${MARKER}-c10`, body("t", "q"));
    await queryClient`DELETE FROM model_exchanges WHERE agent_id = ${agent}`;
    // Written just now, and an hour late in being refreshed.
    for (const age of ["0 minutes", "59 minutes"]) {
      await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - ${age}::interval WHERE agent_id = ${agent}`;
      await sweepExchangeBlobs();
      expect(await blobCount(agent)).toBe(2);
    }
  });

  it("refreshes last_used_at at most once an hour", async () => {
    await record(other, `${MARKER}-c7`, body("t", "q"));
    const touched = async () => (await queryClient<{ t: number }[]>`SELECT extract(epoch FROM max(last_used_at))::float8 AS t FROM model_exchange_blobs WHERE agent_id = ${other}`)[0]!.t * 1000;
    const before = await touched();
    await record(other, `${MARKER}-c8`, body("t", "q"));
    expect(await touched()).toBe(before);
    await queryClient`UPDATE model_exchange_blobs SET last_used_at = now() - interval '2 hours' WHERE agent_id = ${other}`;
    await record(other, `${MARKER}-c9`, body("t", "q"));
    expect(await touched()).toBeGreaterThan(before);
    expect(Date.now() - (await touched())).toBeLessThan(60_000);
  });

  it("removes the blobs with the agent", async () => {
    expect(await blobCount(other)).toBe(2);
    expect(await deleteInstance(asInstanceSlug(`${MARKER}-b`))).toBe(true);
    expect(await blobCount(other)).toBe(0);
  });
});
