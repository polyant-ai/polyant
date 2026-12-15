// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A slug a deleted agent freed, on a real database: no create, import or boot
 * seed gives it to another agent for a day, and each does once the day is over.
 * The passing of the day is the quarantine row moved back in time. Self-skips
 * without a database; CI_REQUIRE_DB makes an absent one a failure there.
 */

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { AgentCreateRefusedError, createAgent } from "./create-agent.js";
import { ImportSlugTakenError, importNewInstance } from "./import.service.js";
import { deleteInstance, ensureInstance } from "./store.js";
import { asInstanceSlug } from "./identifiers.js";
import { deleteEndedSlugQuarantines, quarantineAgentSlug } from "./slug-quarantine.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-slugq-${Date.now()}`;
let orgId: string;
let n = 0;
const freshSlug = () => `${MARKER}-${++n}`;

function bundle(slug: string) {
  return {
    version: "1.3",
    exportedAt: "2026-07-28T00:00:00.000Z",
    type: "instance" as const,
    instance: {
      slug, name: "Imported", description: null, status: "active", provider: "openai", model: "gpt-4o",
      memoryEnabled: false, knowledgeEnabled: false, langsmithEnabled: false, authEnabled: false,
      prompts: [], skills: [], manualTools: [], secrets: [], channels: [], skillEnv: [], room: null, eventSources: [],
    },
  };
}

/** Move the slug's quarantine back by `hours`. */
async function age(slug: string, hours: number): Promise<void> {
  await queryClient`UPDATE freed_agent_slugs SET freed_at = freed_at - ${hours} * interval '1 hour' WHERE slug = ${slug}`;
}

async function agentId(slug: string): Promise<string | undefined> {
  const [row] = await queryClient<{ id: string }[]>`SELECT id FROM instances WHERE slug = ${slug}`;
  return row?.id;
}

describe.skipIf(!DB_AVAILABLE)("slug quarantine after an agent is deleted (integration)", () => {
  beforeAll(async () => {
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'slugq', false) RETURNING id`;
    orgId = org.id;
    await queryClient`INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'slugq', false)`;
  });

  afterAll(async () => {
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM freed_agent_slugs WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug = ${MARKER}`;
    await queryClient`DELETE FROM organizations WHERE slug = ${MARKER}`;
  });

  it("refuses to create an agent under a slug deleted a moment ago, saying when it can be reused", async () => {
    const slug = freshSlug();
    const first = await createAgent({ slug, name: "First" }, { orgId, workspaceSlug: MARKER });
    expect(await deleteInstance(asInstanceSlug(slug))).toBe(true);

    const refusal = await createAgent({ slug, name: "Second" }, { orgId, workspaceSlug: MARKER }).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(AgentCreateRefusedError);
    expect((refusal as AgentCreateRefusedError).reason).toBe("conflict");
    expect((refusal as Error).message).toMatch(/used by a deleted agent and can be reused after \d{4}-\d{2}-\d{2}T/);
    expect(await agentId(slug)).toBeUndefined();
    const [row] = await queryClient<{ previous_agent_id: string }[]>`SELECT previous_agent_id FROM freed_agent_slugs WHERE slug = ${slug}`;
    expect(row?.previous_agent_id).toBe(first.id);
  });

  it("refuses until the quarantine is over, and creates the agent after", async () => {
    const slug = freshSlug();
    await createAgent({ slug, name: "First" }, { orgId, workspaceSlug: MARKER });
    await deleteInstance(asInstanceSlug(slug));

    await age(slug, 23);
    const refusal = await createAgent({ slug, name: "Second" }, { orgId, workspaceSlug: MARKER }).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(AgentCreateRefusedError);
    expect((refusal as AgentCreateRefusedError).reusableAt?.getTime()).toBeGreaterThan(Date.now());
    await age(slug, 1);
    await expect(createAgent({ slug, name: "Second" }, { orgId, workspaceSlug: MARKER })).resolves.toMatchObject({ slug });
  });

  it("refuses an import under a quarantined slug, and allows it once the quarantine is over", async () => {
    const slug = freshSlug();
    await createAgent({ slug, name: "First" }, { orgId, workspaceSlug: MARKER });
    await deleteInstance(asInstanceSlug(slug));

    const refusal = await importNewInstance(bundle(slug), orgId).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ImportSlugTakenError);
    expect((refusal as Error).message).toMatch(/used by a deleted agent/);
    // When the slug frees up, for the panel to say: a day after the delete.
    const reusableAt = (refusal as ImportSlugTakenError).reusableAt;
    expect(reusableAt?.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    await age(slug, 24);
    await expect(importNewInstance(bundle(slug), orgId)).resolves.toBeDefined();
    expect(await agentId(slug)).toBeDefined();
  });

  it("does not bring back a deleted seed agent at boot during its quarantine", async () => {
    const slug = freshSlug();
    await ensureInstance({ slug: asInstanceSlug(slug), name: "Seed" });
    await deleteInstance(asInstanceSlug(slug));

    await ensureInstance({ slug: asInstanceSlug(slug), name: "Seed" });
    expect(await agentId(slug)).toBeUndefined();

    await age(slug, 24);
    await ensureInstance({ slug: asInstanceSlug(slug), name: "Seed" });
    expect(await agentId(slug)).toBeDefined();
  });

  it("a create racing the delete waits for it and is refused, never handed the freed slug", async () => {
    const slug = freshSlug();
    await createAgent({ slug, name: "First" }, { orgId, workspaceSlug: MARKER });

    /** Backends of this database waiting on a lock, whose statement matches `pattern`. */
    const waiting = async (pattern: string) => {
      const [{ n }] = await queryClient<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${pattern}`;
      return n;
    };

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Another session holds the agent's row: the delete stops at its last statement,
    // with everything before it done, until that session lets go.
    const blocker = queryClient.begin(async (tx) => {
      await tx`SELECT 1 FROM instances WHERE slug = ${slug} FOR UPDATE`;
      await held;
    });
    const deleting = deleteInstance(asInstanceSlug(slug));
    await vi.waitFor(async () => expect(await waiting('%delete from "instances"%')).toBe(1), { timeout: 5_000 });

    const creating = createAgent({ slug, name: "Racer" }, { orgId, workspaceSlug: MARKER }).catch((err: unknown) => err);
    // The create is stuck too: on the slug's lock, or (without it) on the row being deleted.
    await vi.waitFor(async () => {
      expect((await waiting("%pg_advisory_xact_lock%")) + (await waiting('%insert into "instances"%'))).toBeGreaterThan(0);
    }, { timeout: 5_000 });
    release();
    await blocker;

    expect(await deleting).toBe(true);
    expect(await creating).toBeInstanceOf(AgentCreateRefusedError);
    expect(await agentId(slug)).toBeUndefined();
  });

  it("a quarantine starts when the delete happens, not when its transaction began", async () => {
    const slug = freshSlug();
    const startedLater = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_sleep(0.3)`);
      await quarantineAgentSlug(tx, slug, randomUUID());
      const [row] = await tx.execute<{ ms: number }>(sql`
        SELECT (EXTRACT(EPOCH FROM (freed_at - now())) * 1000)::float8 AS ms FROM freed_agent_slugs WHERE slug = ${slug}`);
      return row!.ms;
    });
    expect(startedLater).toBeGreaterThanOrEqual(250);
  });

  it("the daily housekeeping deletes only the quarantines that are over", async () => {
    const ended = freshSlug();
    const running = freshSlug();
    for (const slug of [ended, running]) {
      await createAgent({ slug, name: "x" }, { orgId, workspaceSlug: MARKER });
      await deleteInstance(asInstanceSlug(slug));
    }
    await age(ended, 25);

    await deleteEndedSlugQuarantines(db);

    const rows = await queryClient<{ slug: string }[]>`
      SELECT slug FROM freed_agent_slugs WHERE slug IN (${ended}, ${running})`;
    expect(rows.map((r) => r.slug)).toEqual([running]);
  });
});
