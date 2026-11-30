// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `ctx.artifacts` in Postgres, as two engine processes see it: a handle put
 * through one store instance is taken through another, once, by its own
 * conversation only, and the limits hold as in memory. Self-skips without a
 * database.
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { queryClient } from "../../database/client.js";
import { lockTestResource, resolveDatabaseAvailability } from "../../database/test-db.js";
import { artifactBinding } from "./artifact-store.js";
import { PostgresArtifactStore } from "./postgres-artifact.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const AGENT = `itest-artifacts-${Date.now()}`;
const mine = artifactBinding(AGENT, "conv-1");
const theirs = artifactBinding(AGENT, "conv-2");
const payload = () => ({ buffer: Buffer.from("%PDF-1.4 bytes"), filename: "q.pdf", mime: "application/pdf" });

describe.skipIf(!DB_AVAILABLE)("PostgresArtifactStore (integration)", () => {
  // The store-wide limits count every row, so no other file may put artifacts meanwhile.
  let release: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    release ??= await lockTestResource("tool_artifacts", "exclusive");
    await queryClient`DELETE FROM tool_artifacts`;
  });
  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await queryClient`DELETE FROM tool_artifacts`;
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

  it("answers null once the TTL has passed", async () => {
    const store = new PostgresArtifactStore();
    const handle = await store.put(payload(), mine, 100);
    await new Promise((resolve) => setTimeout(resolve, 200));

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
    for (let i = 0; i < 10; i++) await (i % 2 ? one : two).put(tenMb, artifactBinding(AGENT, `conv-${i}`));

    await expect(one.put(payload(), artifactBinding(AGENT, "extra"))).rejects.toThrow("Artifact store is full");
  }, 30_000);
});
