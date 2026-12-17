// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { aiLogger } from "../ai-gateway/logger.js";
import { getAnalyticsSummary } from "../analytics/analytics.store.js";
import { purgeAgentHistory } from "../analytics/cleanup.js";
import { getLatencySummary } from "../analytics/latency.store.js";
import { recomputeHours } from "../analytics/rollup-recompute.js";
import { traceStore } from "../analytics/trace.store.js";
import { createAuditLogger } from "../audit/audit-logger.js";
import { listAuditLogs } from "../audit/audit-query.store.js";
import { allTenantsScope, orgScope, workspaceScope } from "../authz/scope-filter.js";
import { conversationStore } from "../conversations/store.js";
import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { listHookExecutions, recordHookExecution } from "../hooks/hook-executions.store.js";
import { readMonitorDetail } from "../monitor/index.js";
import { recordExchanges } from "../request-path/exchange.store.js";
import { readExchanges, readTurnRuns } from "../request-path/request-path.store.js";
import { flushBufferedInsertQueues, initializeBufferedInsertQueues, shutdownBufferedInsertQueues } from "../utils/buffered-insert-queue.js";
import { asInstanceSlug, type InstanceUuid } from "./identifiers.js";
import { createInstanceWithDefaults, deleteInstance } from "./store.js";

const available = await resolveDatabaseAvailability();

it.skipIf(!available)("reusing a slug and conversation key never transfers history or purge rights", async () => {
  const slug = asInstanceSlug(`itest-history-${randomUUID()}`);
  const conversationId = `${slug}:web:1`;
  const messageId = randomUUID();
  const all = allTenantsScope("historical comparison in integration test");
  const [{ id: orgId }] = await queryClient<{ id: string }[]>`
    INSERT INTO organizations (slug, name) VALUES (${slug}, 'history') RETURNING id`;
  const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
    INSERT INTO workspaces (organization_id, slug, name) VALUES (${orgId}, ${slug}, 'history') RETURNING id`;
  const scope = orgScope(orgId);
  const create = (name: string) => createInstanceWithDefaults({ slug, name, orgId, workspaceSlug: slug });
  const window = { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) };
  // The dashboard reads the hourly rollups: roll up the hours the test's rows fall in.
  const rollUp = (agentId: InstanceUuid) => recomputeHours({ hours: [window.from, window.to], agentIds: [agentId] });
  const write = async (agentId: InstanceUuid) => {
    const id = randomUUID();
    aiLogger.log({
      id, messageId, agentId, conversationId, provider: "test", tier: "standard", model: "test", thinking: false,
      promptTokens: 10, completionTokens: 1, totalTokens: 11, durationMs: 42, estimatedCostUsd: 1,
    });
    traceStore.record({ agentId, conversationId, messageId, channel: "web", totalMs: 42, isStreaming: false });
    createAuditLogger("lookup", agentId, conversationId).log({ action: slug });
    await recordHookExecution({
      agentId, conversationId, messageId, hookId: randomUUID(), event: "message_received",
      actionType: "function", toolName: "lookup", success: true, durationMs: 10,
    });
    await flushBufferedInsertQueues();
    return id;
  };

  initializeBufferedInsertQueues(db);
  try {
    const old = await create("Original");
    await conversationStore.ensureConversation(conversationId, slug);
    const call = await write(old.id);
    await rollUp(old.id);
    expect((await getAnalyticsSummary(scope, window, slug)).overview.totalTokens).toBe(11);
    expect((await getLatencySummary(scope, window, slug)).overview.sampleCount).toBe(1);
    expect(await deleteInstance(slug)).toBe(true);
    await queryClient`UPDATE freed_agent_slugs SET freed_at = now() - interval '25 hours' WHERE slug = ${slug}`;
    const current = await create("Replacement");
    await conversationStore.ensureConversation(conversationId, slug);
    expect(current.id).not.toBe(old.id);
    expect(await queryClient`SELECT id FROM agent_identities WHERE slug = ${slug} AND deleted_at IS NOT NULL`)
      .toEqual([{ id: old.id }]);

    // A buffered debug write from the previous process arrives after deletion.
    const exchange = { stepIndex: 0, attempt: 1, status: 200, request: {}, response: {} };
    recordExchanges(call, { agentId: old.id, conversationId, messageId }, [exchange]);
    recordExchanges(call, { agentId: old.id }, [exchange]);
    await flushBufferedInsertQueues();

    expect((await getAnalyticsSummary(all, window, slug)).overview.totalTokens).toBe(0);
    expect((await getAnalyticsSummary(scope, window)).overview.totalTokens).toBe(0);
    expect((await getLatencySummary(workspaceScope(workspaceId), window)).overview.sampleCount).toBe(0);
    expect((await listAuditLogs({ scope, action: slug })).total).toBe(0);
    expect((await listAuditLogs({ scope: all, instanceId: slug })).total).toBe(0);
    expect(await listHookExecutions(current.id, conversationId)).toEqual([]);
    expect(await readTurnRuns(current.id, conversationId, messageId)).toEqual({ modelCalls: [], hookRuns: [] });
    expect(await readExchanges(current.id, conversationId, messageId, call)).toEqual([]);
    expect((await conversationStore.getConversation(conversationId, scope))?.totalTokens).toBe(0);

    const historical = await getAnalyticsSummary(all, window, undefined, true);
    expect(historical.instanceComparison).toContainEqual(expect.objectContaining({ instanceId: slug, name: slug, tokens: 11 }));
    const [audit] = (await listAuditLogs({ scope: all, action: slug })).items;
    expect(audit.instanceId).toBe(slug);
    expect(await readMonitorDetail("tool_call", audit.id, scope, async () => true)).toBeNull();
    expect((await readMonitorDetail("tool_call", audit.id, all, async () => true))?.agent).toEqual({ slug, name: slug });
    expect((await listHookExecutions(old.id, conversationId))[0].instanceId).toBe(slug);
    expect(await readExchanges(old.id, conversationId, messageId, call)).toHaveLength(1);

    await conversationStore.deleteConversation(conversationId, scope);
    expect(await readExchanges(old.id, conversationId, messageId, call)).toHaveLength(1);
    await conversationStore.ensureConversation(conversationId, slug);
    await write(current.id);
    await rollUp(current.id);
    recordExchanges(call, { agentId: current.id }, [exchange]);
    await flushBufferedInsertQueues();
    expect(await purgeAgentHistory(old.id, window.to)).toEqual({
      aiLogsDeleted: 1, pipelineTracesDeleted: 1, toolAuditLogsDeleted: 1, hookExecutionsDeleted: 1, modelExchangesDeleted: 2,
    });
    expect((await getAnalyticsSummary(scope, window, slug)).overview.totalTokens).toBe(11);
    expect(await listHookExecutions(current.id, conversationId)).toHaveLength(1);
    expect(await readExchanges(old.id, conversationId, messageId, call)).toEqual([]);
    recordExchanges(call, { agentId: old.id, conversationId, messageId }, [exchange]);
    await deleteInstance(slug);
    expect(await readExchanges(old.id, conversationId, messageId, call)).toHaveLength(1);

    // A trace the deletion detached from its conversation still ages out with the agent's history.
    await queryClient`
      INSERT INTO pipeline_traces (agent_id, conversation_id, channel, total_ms, created_at)
      VALUES (${old.id}, null, 'web', 1, now() - interval '1 day')`;
    expect((await purgeAgentHistory(old.id, new Date())).pipelineTracesDeleted).toBeGreaterThanOrEqual(1);
    expect(await queryClient`SELECT 1 FROM pipeline_traces WHERE agent_id = ${old.id} AND conversation_id IS NULL`).toHaveLength(0);
  } finally {
    await shutdownBufferedInsertQueues();
    for (const table of ["analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools", "tool_call_events"]) {
      await queryClient`DELETE FROM ${queryClient(table)} WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug})`;
    }
    for (const table of ["ai_logs", "pipeline_traces", "tool_audit_logs", "hook_executions", "model_exchanges"]) {
      await queryClient`DELETE FROM ${queryClient(table)} WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug = ${slug})`;
    }
    await queryClient`DELETE FROM conversations WHERE instance_id = ${slug}`;
    await queryClient`DELETE FROM instances WHERE slug = ${slug}`;
    await queryClient`DELETE FROM agent_identities WHERE slug = ${slug}`;
    await queryClient`DELETE FROM freed_agent_slugs WHERE slug = ${slug}`;
    await queryClient`DELETE FROM workspaces WHERE id = ${workspaceId}`;
    await queryClient`DELETE FROM organizations WHERE id = ${orgId}`;
  }
});
