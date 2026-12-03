// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The conversation title cache across two engine processes over one Postgres:
 * a reset (a rename away from the conversation's id) or a new title made in one
 * process reaches the other's cache. Without it the other process kept the old
 * title of a reset channel conversation, and the conversation that reuses the
 * id never got a title of its own. Each process is a fresh module graph with its
 * own Postgres client.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { orgScope, type TenantScope } from "../authz/scope-filter.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-titlebus-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function aProcess() {
  vi.resetModules();
  const bus = await import("../database/cache-invalidation.js");
  const client = await import("../database/client.js");
  const { conversationStore } = await import("./store.js");
  await bus.startCacheInvalidation(client.queryClient);
  return { bus, client, store: conversationStore };
}

const started: Array<Awaited<ReturnType<typeof aProcess>>> = [];
let scope: TenantScope;
let agent: string;
let n = 0;

async function newConversation(title: string): Promise<string> {
  const id = `${MARKER}-${++n}`;
  await queryClient`INSERT INTO conversations (conversation_id, instance_id, title) VALUES (${id}, ${agent}, ${title})`;
  return id;
}

describe.skipIf(!DB_AVAILABLE)("conversation title cache across processes (integration)", () => {
  beforeAll(async () => {
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    agent = `${MARKER}-agent`;
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${agent}, 'Title bus agent', ${workspaceId})`;
    scope = orgScope(orgId);
  });

  afterEach(async () => {
    for (const p of started.splice(0)) {
      await p.bus.stopCacheInvalidation();
      await p.client.queryClient.end();
      await p.client.analyticsClient.end();
    }
  });

  afterAll(async () => {
    await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
  });

  it("a reset made on one process leaves no title for the reused id on the other", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    const id = await newConversation("Before the reset");
    expect(await b.store.getTitle(id)).toBe("Before the reset");

    expect(await a.store.renameConversation(id, `${id}-archived`, scope)).toBe(true);

    await vi.waitFor(async () => expect(await b.store.getTitle(id)).toBeNull());
  });

  it("a title set on one process is the one the other reads", async () => {
    const a = await aProcess();
    const b = await aProcess();
    started.push(a, b);
    const id = await newConversation("Old title");
    expect(await b.store.getTitle(id)).toBe("Old title");

    await a.store.updateTitle(id, "New title");

    await vi.waitFor(async () => expect(await b.store.getTitle(id)).toBe("New title"));
  });
});
