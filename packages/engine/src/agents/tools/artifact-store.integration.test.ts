// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `ctx.artifacts` against a real Postgres: a handle put through one store is
 * taken through another that shares only the database, once, only by the agent
 * and conversation that produced it, and only before it expires; the
 * per-conversation and store-wide limits are counted in the database, and
 * expired rows neither count nor stay.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { config } from "../../config.js";
import { lockToolArtifactsTable, resolveDatabaseAvailability } from "../../database/test-db.js";
import { queryClient } from "../../database/client.js";
import { asInstanceUuid, type InstanceUuid } from "../../instances/identifiers.js";
import { artifactApiFor, putArtifact, takeArtifact } from "./artifact-store.js";
import { deleteExpiredToolArtifacts } from "../../analytics/cleanup.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-artifacts-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const payload = (bytes = "%PDF-1.4") => ({ buffer: Buffer.from(bytes), filename: "q.pdf", mime: "application/pdf" });

let agentA: InstanceUuid;
let agentB: InstanceUuid;
let unrelatedAgent: InstanceUuid;

/** A second client: a fresh module graph with its own Postgres client. */
async function anotherProcess() {
  vi.resetModules();
  const store = await import("./artifact-store.js");
  const client = await import("../../database/client.js");
  return { store, close: async () => { await client.queryClient.end(); await client.analyticsClient.end(); } };
}

describe.skipIf(!DB_AVAILABLE)("tool artifacts in Postgres (integration)", () => {
  let unlockTable: () => Promise<void> = async () => {};

  beforeAll(async () => {
    // The store-wide capacity check runs one suite at a time.
    unlockTable = await lockToolArtifactsTable();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    const rows = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${`${MARKER}-a`}, 'Artifacts A', ${workspaceId}), (${`${MARKER}-b`}, 'Artifacts B', ${workspaceId}), (${`${MARKER}-other`}, 'Unrelated', ${workspaceId})
      RETURNING id`;
    agentA = asInstanceUuid(rows[0]!.id);
    agentB = asInstanceUuid(rows[1]!.id);
    unrelatedAgent = asInstanceUuid(rows[2]!.id);
    await putArtifact(payload(), { instanceId: unrelatedAgent, conversationId: "unrelated" });
  });

  // Clear only the agents owned by the test.
  beforeEach(async () => {
    await queryClient`DELETE FROM tool_artifacts WHERE instance_id IN (${agentA}, ${agentB})`;
  });

  afterAll(async () => {
    await queryClient`DELETE FROM tool_artifacts WHERE instance_id IN (${agentA}, ${agentB}, ${unrelatedAgent})`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
    await unlockTable();
  });

  it("preserves artifacts belonging to other agents during fixture cleanup", async () => {
    const rows = await queryClient`SELECT handle FROM tool_artifacts WHERE instance_id = ${unrelatedAgent}`;
    expect(rows).toHaveLength(1);
  });

  it("a handle put in one turn is taken in a later turn on another connection, once", async () => {
    const handle = await artifactApiFor(agentA, "conv-1").put(payload());
    expect(handle).toMatch(/^artifact_/);

    const other = await anotherProcess();
    try {
      const taken = await other.store.artifactApiFor(agentA, "conv-1").take(handle);
      expect(taken?.filename).toBe("q.pdf");
      expect(taken?.mime).toBe("application/pdf");
      expect(taken?.buffer.toString()).toBe("%PDF-1.4");
      expect(await other.store.artifactApiFor(agentA, "conv-1").take(handle)).toBeNull();
    } finally {
      await other.close();
    }
  });

  it("refuses a handle from another conversation or agent, and leaves it takeable by its owner", async () => {
    const handle = await artifactApiFor(agentA, "conv-1").put(payload());

    expect(await artifactApiFor(agentA, "conv-2").take(handle)).toBeNull();
    expect(await artifactApiFor(agentA, null).take(handle)).toBeNull();
    expect(await artifactApiFor(agentB, "conv-1").take(handle)).toBeNull();
    expect(await artifactApiFor(agentA, "conv-1").take(handle)).not.toBeNull();
  });

  it("keeps the conversation-less turns of two agents apart", async () => {
    const handle = await artifactApiFor(agentA, null).put(payload());
    expect(await artifactApiFor(agentB, null).take(handle)).toBeNull();
    expect(await artifactApiFor(agentA, undefined).take(handle)).not.toBeNull();
  });

  it("an expired handle is not taken, holds no capacity and is purged", async () => {
    const owner = { instanceId: agentA, conversationId: "conv-1" };
    const unrelated = await putArtifact(payload(), { instanceId: unrelatedAgent, conversationId: "conv-2" });
    const expired = await putArtifact(payload(), owner);
    for (let i = 0; i < 19; i++) await putArtifact(payload(), owner);
    await queryClient`UPDATE tool_artifacts SET expires_at = now() - interval '1 second' WHERE handle = ${expired}`;

    expect(await takeArtifact(expired, { ...owner, conversationId: "conv-other" })).toBeNull();
    // Nineteen live and one expired: the twentieth live one fits.
    await expect(putArtifact(payload(), owner)).resolves.toMatch(/^artifact_/);
    expect(await takeArtifact(expired, owner)).toBeNull();

    await putArtifact(payload(), { ...owner, conversationId: "conv-2" }, 1);
    await queryClient`UPDATE tool_artifacts SET expires_at = now() - interval '1 second' WHERE instance_id = ${agentA} AND conversation_id = 'conv-2'`;
    expect(await deleteExpiredToolArtifacts()).toBe(1);
    expect(await takeArtifact(unrelated, { instanceId: unrelatedAgent, conversationId: "conv-2" })).not.toBeNull();
  });

  it("caps what one conversation holds, counted in the database", async () => {
    const other = await anotherProcess();
    try {
      for (let i = 0; i < 10; i++) await putArtifact(payload(), { instanceId: agentA, conversationId: "conv-1" });
      for (let i = 0; i < 10; i++) await other.store.putArtifact(payload(), { instanceId: agentA, conversationId: "conv-1" });

      await expect(putArtifact(payload(), { instanceId: agentA, conversationId: "conv-1" })).rejects.toThrow(/20 artifacts or 25 MB/);
      // Another conversation is unaffected.
      await expect(putArtifact(payload(), { instanceId: agentA, conversationId: "conv-2" })).resolves.toMatch(/^artifact_/);
    } finally {
      await other.close();
    }
  });

  it("caps the bytes one conversation holds, and taking one frees room", async () => {
    const owner = { instanceId: agentA, conversationId: "conv-1" };
    const tenMb = { ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024) };
    const first = await putArtifact(tenMb, owner);
    await putArtifact(tenMb, owner);

    await expect(putArtifact(tenMb, owner)).rejects.toThrow(/20 artifacts or 25 MB/);
    await takeArtifact(first, owner);
    await expect(putArtifact(tenMb, owner)).resolves.toMatch(/^artifact_/);
  });

  it("caps the bytes the whole store holds", async () => {
    const name = `itest_artifacts_${randomUUID().replaceAll("-", "")}`;
    await queryClient`CREATE DATABASE ${queryClient(name)} TEMPLATE template0`;
    const url = new URL(config.postgres.databaseUrl);
    url.pathname = `/${name}`;
    const isolated = postgres(url.toString());
    try {
      await isolated`CREATE TABLE tool_artifacts (handle text PRIMARY KEY, instance_id uuid NOT NULL, conversation_id text, filename text NOT NULL, mime text NOT NULL, bytes bytea NOT NULL, size_bytes integer NOT NULL, expires_at timestamptz NOT NULL)`;
      for (let i = 0; i < 10; i++) {
        await isolated`INSERT INTO tool_artifacts (handle, instance_id, conversation_id, filename, mime, bytes, size_bytes, expires_at)
          VALUES (${`artifact_${i}`}, ${agentB}, ${`conv-${i}`}, 'f', 'm', '\\x00'::bytea, ${10 * 1024 * 1024}, now() + interval '5 minutes')`;
      }
      vi.resetModules();
      vi.doMock("../../database/client.js", () => ({ db: drizzle(isolated) }));
      const { putArtifact: putIsolated } = await import("./artifact-store.js");
      await expect(putIsolated(payload(), { instanceId: agentA, conversationId: "conv-1" })).rejects.toThrow("Artifact store is full");
    } finally {
      vi.doUnmock("../../database/client.js");
      await isolated.end();
      await queryClient`DROP DATABASE ${queryClient(name)}`;
    }
  });
});
