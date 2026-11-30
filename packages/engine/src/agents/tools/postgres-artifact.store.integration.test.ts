// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `ctx.artifacts` in Postgres, as two engine processes see it: a handle put
 * through one store instance is taken through another, once, by its own agent
 * and conversation only, and the limits hold as in memory. Self-skips without
 * a database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, queryClient } from "../../database/client.js";
import { lockTestResource, resolveDatabaseAvailability } from "../../database/test-db.js";
import { instances } from "../../instances/schema.js";
import { organizations, workspaces } from "../../organizations/organization.schema.js";
import { startHandoffSweep, sweepExpiredHandoffs } from "../../background/handoff-sweep.js";
import type { ArtifactOwner } from "./artifact-store.js";
import { ArtifactStoreBusyError, PostgresArtifactStore } from "./postgres-artifact.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-artifacts-${Date.now()}`;
const payload = (text = "%PDF-1.4 bytes") => ({ buffer: Buffer.from(text), filename: "q.pdf", mime: "application/pdf" });

describe.skipIf(!DB_AVAILABLE)("PostgresArtifactStore (integration)", () => {
  let release: (() => Promise<void>) | undefined;
  let workspaceId = "";
  let otherOrgId = "";
  let otherWorkspaceId = "";
  let agentId = "";
  let mine: ArtifactOwner;
  let theirs: ArtifactOwner;

  const createAgent = async (slug: string, ws: string) => {
    const [row] = await db.insert(instances).values({ slug, name: "itest artifacts", workspaceId: ws }).returning({ id: instances.id });
    return row!.id;
  };

  beforeAll(async () => {
    // The store-wide limits count every row, so no other file may put artifacts meanwhile.
    release = await lockTestResource("tool_artifacts", "exclusive");
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    workspaceId = ws!.id;
    const [org] = await db.insert(organizations).values({ slug: `${MARKER}-org`, name: "itest other tenant" }).returning({ id: organizations.id });
    otherOrgId = org!.id;
    const [ows] = await db.insert(workspaces).values({ organizationId: otherOrgId, slug: `${MARKER}-ws`, name: "itest other" }).returning({ id: workspaces.id });
    otherWorkspaceId = ows!.id;
    agentId = await createAgent(MARKER, workspaceId);
  });
  beforeEach(async () => {
    await queryClient`DELETE FROM tool_artifacts`;
    mine = { instanceId: agentId, conversationId: "conv-1" };
    theirs = { instanceId: agentId, conversationId: "conv-2" };
  });
  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await queryClient`DELETE FROM tool_artifacts`;
    await db.delete(instances).where(eq(instances.slug, MARKER));
    if (otherWorkspaceId) await db.delete(workspaces).where(eq(workspaces.id, otherWorkspaceId));
    if (otherOrgId) await db.delete(organizations).where(eq(organizations.id, otherOrgId));
    await release?.();
  });

  it("gives a handle put on one process to a take on another, once", async () => {
    const producer = new PostgresArtifactStore();
    const consumer = new PostgresArtifactStore();

    const handle = await producer.put(payload(), mine);

    expect(await consumer.take(handle, theirs)).toBeNull();
    const taken = await consumer.take(handle, mine);
    expect(taken?.filename).toBe("q.pdf");
    expect(taken?.mime).toBe("application/pdf");
    expect(taken?.buffer.toString()).toBe("%PDF-1.4 bytes");
    expect(await producer.take(handle, mine)).toBeNull();
  });

  it("answers null once the TTL has passed, and the sweep deletes the row", async () => {
    const store = new PostgresArtifactStore();
    const handle = await store.put(payload(), mine, 100);
    await new Promise((resolve) => setTimeout(resolve, 200));

    await sweepExpiredHandoffs();
    expect((await queryClient`SELECT 1 FROM tool_artifacts WHERE handle = ${handle}`).length).toBe(0);
    expect(await store.take(handle, mine)).toBeNull();
  });

  it("refuses an oversized artifact or TTL, and a conversation over its share", async () => {
    const store = new PostgresArtifactStore();
    await expect(store.put({ ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024 + 1) }, mine)).rejects.toThrow(RangeError);
    await expect(store.put(payload(), mine, 10 * 60 * 1000 + 1)).rejects.toThrow(RangeError);

    for (let i = 0; i < 20; i++) await store.put(payload(), mine);
    await expect(store.put(payload(), mine)).rejects.toThrow(/20 artifacts or 25 MB/);
    await expect(store.put(payload(), theirs)).resolves.toMatch(/^artifact_/);
  });

  it("caps what every conversation holds together, counted across processes", async () => {
    const tenMb = { ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024) };
    const one = new PostgresArtifactStore();
    const two = new PostgresArtifactStore();
    for (let i = 0; i < 10; i++) await (i % 2 ? one : two).put(tenMb, { instanceId: agentId, conversationId: `conv-${i}` });

    await expect(one.put(payload(), { instanceId: agentId, conversationId: "extra" })).rejects.toThrow("Artifact store is full");
  }, 30_000);

  it("lets no expired artifact hold capacity: a put deletes them before counting", async () => {
    const tenMb = { ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024) };
    const store = new PostgresArtifactStore();
    for (let i = 0; i < 10; i++) await store.put(tenMb, { instanceId: agentId, conversationId: `brief-${i}` }, 100);
    await new Promise((resolve) => setTimeout(resolve, 200));

    await store.put(payload(), mine);

    expect((await queryClient`SELECT handle FROM tool_artifacts`).length).toBe(1);
  }, 30_000);

  it("sweeps every interval counted from the start of the previous sweep", async () => {
    const expiredRow = async (handle: string) => {
      await queryClient`INSERT INTO tool_artifacts (handle, instance_id, conversation_id, filename, mime, bytes, size_bytes, expires_at)
        VALUES (${handle}, ${agentId}, 'c', 'f', 'm', '\\x00', 1, clock_timestamp() - interval '1 second')`;
    };
    const gone = async (handle: string) => (await queryClient`SELECT 1 FROM tool_artifacts WHERE handle = ${handle}`).length === 0;
    await expiredRow("sweep-1");
    const stop = startHandoffSweep(400);
    try {
      await vi.waitFor(async () => expect(await gone("sweep-1")).toBe(true), { timeout: 1_500, interval: 10 });
      await expiredRow("sweep-2");
      // The next tick is due 400 ms after the first one started; counted from its end, the next run came 800 ms later.
      await vi.waitFor(async () => expect(await gone("sweep-2")).toBe(true), { timeout: 650, interval: 10 });
    } finally {
      stop();
    }
  });

  it("gives a slug reused by an agent of another organization none of the previous agent's handles", async () => {
    const store = new PostgresArtifactStore();
    const withoutConversation: ArtifactOwner = { instanceId: agentId, conversationId: null };
    const handle = await store.put(payload(), withoutConversation);
    // Another agent, in another organization, with the same (absent) conversation.
    const stranger = await createAgent(`${MARKER}-stranger`, otherWorkspaceId);
    expect(await store.take(handle, { instanceId: stranger, conversationId: null })).toBeNull();
    await db.delete(instances).where(eq(instances.id, stranger));

    await db.delete(instances).where(eq(instances.id, agentId));
    agentId = await createAgent(MARKER, otherWorkspaceId);

    expect(await store.take(handle, { instanceId: agentId, conversationId: null })).toBeNull();
    expect((await queryClient`SELECT 1 FROM tool_artifacts WHERE handle = ${handle}`).length).toBe(0);
  });

  it("fails a put clearly when the store-wide lock stays busy", async () => {
    const holder = await queryClient.reserve();
    try {
      await holder`BEGIN`;
      await holder`SELECT pg_advisory_xact_lock(hashtextextended('tool-artifacts', 0::bigint))`;

      await expect(new PostgresArtifactStore(200).put(payload(), mine)).rejects.toBeInstanceOf(ArtifactStoreBusyError);
    } finally {
      await holder`ROLLBACK`;
      holder.release();
    }
  });

  it("bounds the wait of the expired-row delete as well, while it holds the store's lock", async () => {
    const store = new PostgresArtifactStore(200);
    const handle = await store.put(payload(), mine, 50);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const other = await queryClient.reserve();
    try {
      // Another transaction is busy with the expired row the put will delete.
      await other`BEGIN`;
      await other`SELECT 1 FROM tool_artifacts WHERE handle = ${handle} FOR UPDATE`;

      await expect(store.put(payload(), mine)).rejects.toBeInstanceOf(ArtifactStoreBusyError);
    } finally {
      await other`ROLLBACK`;
      other.release();
    }
  });

  it("reports a failed put with its SQLSTATE only, never the bytes it carried", async () => {
    const failure = await new PostgresArtifactStore()
      .put(payload("my-private-bytes"), { instanceId: "00000000-0000-4000-8000-000000000000", conversationId: "c" })
      .catch((err: unknown) => err as Error);

    expect((failure as Error).message).toBe("Artifact store put failed (SQLSTATE 23503)");
    expect(String((failure as Error).cause ?? "")).not.toContain("my-private-bytes");
  });
});
