// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { aiLogger } from "../ai-gateway/logger.js";
import { getAnalyticsSummary } from "../analytics/analytics.store.js";
import { recomputeHours } from "../analytics/rollup-recompute.js";
import { allTenantsScope, orgScope, workspaceScope } from "../authz/scope-filter.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { recordExchanges } from "../request-path/exchange.store.js";
import { flushBufferedInsertQueues, initializeBufferedInsertQueues, shutdownBufferedInsertQueues } from "../utils/buffered-insert-queue.js";
import { db, queryClient } from "./client.js";
import { readMigrations } from "./run-migrations.js";
import { lockAnalyticsPartitions, resolveDatabaseAvailability } from "./test-db.js";

const available = await resolveDatabaseAvailability();
// The second test recomputes rollups (and may create a partition): see lockAnalyticsPartitions.
const releasePartitionsLock = await lockAnalyticsPartitions("shared");
afterAll(releasePartitionsLock);

it.skipIf(!available)("recovers live owners, shares deleted identities and preserves unowned model history", async () => {
  const tables = ["ai_logs", "pipeline_traces", "tool_audit_logs", "hook_executions", "model_exchanges"];
  const migrations = readMigrations(join(import.meta.dirname, "migrations"));
  const live = randomUUID();
  await queryClient.begin(async (tx) => {
    // All unqualified migration targets stay in this test's schema.
    const schema = tx("history_" + randomUUID().replaceAll("-", ""));
    await tx`CREATE SCHEMA ${schema}`;
    await tx`SET LOCAL search_path TO ${schema}`;
    await tx`CREATE TABLE instances (id uuid PRIMARY KEY, slug text, created_at timestamptz)`;
    await tx`INSERT INTO instances VALUES (${live}, 'live', now())`;
    await tx`CREATE TABLE conversations (conversation_id text, instance_id text)`;
    await tx`INSERT INTO conversations VALUES ('linked', 'live')`;
    for (const table of tables) {
      await tx`CREATE TABLE ${tx(table)} (instance_id text, conversation_id text, seq serial)`;
      await tx`INSERT INTO ${tx(table)} VALUES ('live'), ('gone'), ('gone')`;
    }
    for (const table of ["ai_logs", "model_exchanges"]) {
      await tx`INSERT INTO ${tx(table)} VALUES (null, 'linked'), (null, 'missing'), (null, null)`;
    }
    for (const migration of migrations.filter((m) => m.tag >= "0140" && m.tag < "0150" && !m.concurrent)) {
      for (const statement of migration.statements) await tx.unsafe(statement);
    }
    const identities = await tx`SELECT id, slug, deleted_at IS NOT NULL AS deleted FROM agent_identities ORDER BY slug`;
    expect(identities).toEqual([
      { id: expect.any(String), slug: "gone", deleted: true },
      { id: live, slug: "live", deleted: false },
    ]);
    for (const table of tables) {
      const owners = await tx`SELECT agent_id FROM ${tx(table)} ORDER BY seq`;
      const expected = [live, identities[0].id, identities[0].id];
      if (table === "ai_logs" || table === "model_exchanges") expected.push(live, null, null);
      expect(owners.map((row) => row.agent_id), table).toEqual(expected);
    }
    await tx`DROP SCHEMA ${schema} CASCADE`;
  });
});

it.skipIf(!available)("records unowned calls and exchanges and counts their usage only in platform totals", async () => {
  const id = randomUUID();
  // Isolate platform totals from the other suites writing to this database.
  const range = { from: new Date("2097-03-01"), to: new Date("2097-03-02") };
  const all = allTenantsScope("platform totals in integration test");
  initializeBufferedInsertQueues(db);
  try {
    aiLogger.log({
      id, createdAt: range.from, provider: "test", tier: "fast", model: "test", thinking: false,
      promptTokens: 10, completionTokens: 1, totalTokens: 11, durationMs: 42, estimatedCostUsd: 0.25,
    });
    recordExchanges(id, {}, [{ stepIndex: 0, attempt: 1, status: 200, request: {}, response: {} }]);
    await flushBufferedInsertQueues();
    // The dashboard reads the calls rollup, which holds a call without an agent under a NULL agent.
    await recomputeHours({ hours: [range.from] });
    expect(await queryClient`SELECT agent_id FROM ai_logs WHERE id = ${id}`).toEqual([{ agent_id: null }]);
    expect(await queryClient`SELECT agent_id FROM model_exchanges WHERE ai_log_id = ${id}`).toEqual([{ agent_id: null }]);

    const summary = await getAnalyticsSummary(all, range, undefined, true);
    expect(summary.overview).toMatchObject({ totalCost: 0.25, totalTokens: 11 });
    expect(summary.instanceComparison).toEqual([]);
    for (const scope of [orgScope(randomUUID()), workspaceScope(randomUUID())]) {
      expect((await getAnalyticsSummary(scope, range)).overview.totalTokens).toBe(0);
    }
    expect((await getAnalyticsSummary(all, range, asInstanceSlug("unrelated"))).overview.totalTokens).toBe(0);
  } finally {
    await shutdownBufferedInsertQueues();
    await queryClient`DELETE FROM analytics_hourly_calls WHERE hour_start >= ${range.from.toISOString()}::timestamptz AND hour_start < ${range.to.toISOString()}::timestamptz`;
    await queryClient`DELETE FROM model_exchanges WHERE ai_log_id = ${id}`;
    await queryClient`DELETE FROM ai_logs WHERE id = ${id}`;
  }
});
