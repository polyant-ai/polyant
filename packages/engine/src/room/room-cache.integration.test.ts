// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Room each incoming message is checked against, cached per process: a save
 * or a delete made on one engine process reaches the other's cache, so a Room
 * switched off stops intercepting the contact's messages there too instead of
 * for up to its TTL. Each process is a fresh module graph with its own client.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { asInstanceSlug, asInstanceUuid, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-roombus-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function aProcess() {
  vi.resetModules();
  const bus = await import("../database/cache-invalidation.js");
  const client = await import("../database/client.js");
  const rooms = await import("./room.store.js");
  await bus.startCacheInvalidation(client.queryClient);
  return { bus, client, rooms };
}

const started: Array<Awaited<ReturnType<typeof aProcess>>> = [];
let slug: InstanceSlug;
let instanceId: InstanceUuid;

describe.skipIf(!DB_AVAILABLE)("Room cache across processes (integration)", () => {
  beforeAll(async () => {
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    slug = asInstanceSlug(`${MARKER}-agent`);
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, 'Room bus agent', ${workspaceId}) RETURNING id`;
    instanceId = asInstanceUuid(id);
  });

  afterEach(async () => {
    for (const p of started.splice(0)) {
      await p.bus.stopCacheInvalidation();
      await p.client.queryClient.end();
      await p.client.analyticsClient.end();
    }
  });

  afterAll(async () => {
    await queryClient`DELETE FROM instance_room WHERE instance_id = ${instanceId}`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
  });

  it("a Room switched off on one process stops intercepting on the other", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    await a.rooms.upsertRoom(instanceId, { enabled: true, outboundChannel: "telegram", outboundTarget: "42" });
    expect((await b.rooms.getCachedRoomBySlug(slug))?.enabled).toBe(true);

    await a.rooms.upsertRoom(instanceId, { enabled: false });

    await vi.waitFor(async () => expect((await b.rooms.getCachedRoomBySlug(slug))?.enabled).toBe(false));
  });

  it("a Room deleted on one process is gone on the other", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    await a.rooms.upsertRoom(instanceId, { enabled: true, outboundChannel: "telegram", outboundTarget: "42" });
    expect(await b.rooms.getCachedRoomBySlug(slug)).not.toBeNull();

    await a.rooms.deleteRoom(instanceId);

    await vi.waitFor(async () => expect(await b.rooms.getCachedRoomBySlug(slug)).toBeNull());
  });
});
