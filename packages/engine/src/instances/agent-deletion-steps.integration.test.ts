// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Steps registered for agent deletion run inside the deletion transaction, with the agent's slug
 * and UUID, in phase order. A step that fails takes the whole deletion back with it.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { asInstanceSlug } from "./identifiers.js";
import { registerAgentDeletionStep } from "./agent-deletion-steps.js";
import { deleteInstance } from "./store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-delsteps-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const OK = `${MARKER}-ok`;
const FAILS = `${MARKER}-fails`;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM conversations WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

async function seedAgent(slug: string, workspaceId: string): Promise<string> {
  const [{ id }] = await queryClient<{ id: string }[]>`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${slug}, ${workspaceId}) RETURNING id`;
  await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${slug + ":web:1"}, ${slug})`;
  return id;
}

const agentRows = async (slug: string) =>
  (await queryClient`SELECT 1 FROM instances WHERE slug = ${slug}`).length;
const conversationRows = async (slug: string) =>
  (await queryClient`SELECT 1 FROM conversations WHERE instance_id = ${slug}`)
    .length;

describe.skipIf(!DB_AVAILABLE)("agent deletion steps (integration)", () => {
  const ids = new Map<string, string>();
  const unregister: Array<() => void> = [];

  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    ids.set(OK, await seedAgent(OK, workspaceId));
    ids.set(FAILS, await seedAgent(FAILS, workspaceId));
  });

  afterEach(() => {
    while (unregister.length) unregister.pop()?.();
  });

  afterAll(async () => {
    await teardown();
  });

  it("runs each step in its phase, in the deletion's transaction, with the agent's slug and id", async () => {
    const seen: string[] = [];
    unregister.push(
      registerAgentDeletionStep({
        phase: "afterHistory",
        async run(tx, { slug, agentId }) {
          const [{ n }] = (await tx.execute(
            `SELECT count(*)::int AS n FROM conversations WHERE instance_id = '${slug}'` as never,
          )) as unknown as Array<{ n: number }>;
          seen.push(
            `after:${slug}:${agentId}:conversations=${n}:agents=${await agentRows(slug)}`,
          );
        },
      }),
      registerAgentDeletionStep({
        phase: "beforeHistory",
        async run(tx, { slug, agentId }) {
          const [{ n }] = (await tx.execute(
            `SELECT count(*)::int AS n FROM conversations WHERE instance_id = '${slug}'` as never,
          )) as unknown as Array<{ n: number }>;
          seen.push(`before:${slug}:${agentId}:conversations=${n}`);
        },
      }),
    );

    expect(await deleteInstance(asInstanceSlug(OK))).toBe(true);

    const id = ids.get(OK);
    expect(seen).toEqual([
      `before:${OK}:${id}:conversations=1`,
      `after:${OK}:${id}:conversations=0:agents=1`,
    ]);
    expect(await agentRows(OK)).toBe(0);
  });

  it("rolls the deletion back when a step fails", async () => {
    unregister.push(
      registerAgentDeletionStep({
        phase: "afterHistory",
        async run() {
          throw new Error("step failed");
        },
      }),
    );

    await expect(deleteInstance(asInstanceSlug(FAILS))).rejects.toThrow(
      "step failed",
    );

    expect(await agentRows(FAILS)).toBe(1);
    expect(await conversationRows(FAILS)).toBe(1);
  });

  it("stops running a step once it is unregistered", async () => {
    let runs = 0;
    registerAgentDeletionStep({
      phase: "beforeHistory",
      async run() {
        runs += 1;
      },
    })();

    expect(await deleteInstance(asInstanceSlug(FAILS))).toBe(true);
    expect(runs).toBe(0);
  });
});
