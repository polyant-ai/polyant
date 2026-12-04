// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The remove_workspace_file_tools migration against a real Postgres, followed
 * by the boot sync. The break it catches: an agent that had readFile enabled
 * before the upgrade keeps the name in its enabled tools and the Tools tab
 * forever, because the boot sync never prunes a catalog row something still
 * references, and a skill keeps asking for a tool no release offers.
 *
 * Self-skips when no migrated database is reachable.
 */

import { describe, it, expect, afterAll } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { db } from "../../database/client.js";
import { resolveDatabaseAvailability, lockToolsTable } from "../../database/test-db.js";
import { instances } from "../../instances/schema.js";
import { workspaces } from "../../organizations/organization.schema.js";
import { instanceTools } from "../../instances/instance-tools.schema.js";
import { skills, skillVersions, skillTools } from "../../skills/schema.js";
import { tools } from "./tools.schema.js";
import { syncToolsToDb } from "./tools-sync.js";
import { _resetRegistryForTests, _registerToolForTests } from "./registry.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = "itest-remove-file-tools";
const SKILL_SLUG = "itest-remove-file-tools-skill";
const CORE = "itestRemoveFileToolsCore";
const REMOVED = ["readFile", "writeFile", "listDirectory"];
const NAMES = [CORE, ...REMOVED];

async function runMigration() {
  const dir = new URL("../../database/migrations/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /_remove_workspace_file_tools\.sql$/.test(f));
  expect(files).toHaveLength(1);
  const statements = readFileSync(new URL(files[0]!, dir), "utf8").split("--> statement-breakpoint");
  for (const statement of statements) await db.execute(sql.raw(statement));
}

async function enabledNames(instanceId: string) {
  const rows = await db
    .select({ name: tools.name })
    .from(instanceTools)
    .innerJoin(tools, eq(tools.id, instanceTools.toolId))
    .where(eq(instanceTools.instanceId, instanceId));
  return rows.map((r) => r.name).sort();
}

// It prunes tool rows: exclusive, so no suite seeding its own is running.
const releaseToolsLock = await lockToolsTable("exclusive");
afterAll(async () => {
  await releaseToolsLock();
});

let instanceId: string | undefined;

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  if (instanceId) await db.delete(instances).where(eq(instances.id, instanceId));
  await db.delete(skills).where(eq(skills.slug, SKILL_SLUG));
  await db.delete(tools).where(inArray(tools.name, NAMES));
  _resetRegistryForTests();
});

describe("migration remove_workspace_file_tools (integration)", () => {
  it.skipIf(!DB_AVAILABLE)("leaves no enabled, linked or required file tool after the upgrade and the first boot", async () => {
    await db.delete(skills).where(eq(skills.slug, SKILL_SLUG));
    await db.delete(instances).where(eq(instances.slug, SLUG));
    await db.delete(tools).where(inArray(tools.name, NAMES));

    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    expect(ws).toBeDefined();
    [{ id: instanceId }] = await db
      .insert(instances)
      .values({ slug: SLUG, name: "itest remove file tools", workspaceId: ws!.id })
      .returning({ id: instances.id });

    // The catalog as the previous release left it: the core tool and the file tools.
    const seeded = await db
      .insert(tools)
      .values([
        { name: CORE, description: "core" },
        { name: "readFile", description: "old" },
        { name: "listDirectory", description: "old" },
      ])
      .returning({ id: tools.id, name: tools.name });
    const id = (name: string) => seeded.find((r) => r.name === name)!.id;
    await db.insert(instanceTools).values(
      [CORE, "readFile", "listDirectory"].map((name) => ({ instanceId: instanceId!, toolId: id(name), source: "manual" })),
    );

    const [skill] = await db.insert(skills).values({ slug: SKILL_SLUG, name: "itest remove skill" }).returning({ id: skills.id });
    const [version] = await db
      .insert(skillVersions)
      .values({
        skillId: skill!.id,
        version: "0.1.0",
        content: "x",
        metadata: { requiredTools: ["readFile", CORE, "writeFile"], other: "kept" },
      })
      .returning({ id: skillVersions.id });
    const [untouched] = await db
      .insert(skillVersions)
      .values({ skillId: skill!.id, version: "0.2.0", content: "x", metadata: { requiredTools: [CORE] } })
      .returning({ id: skillVersions.id });
    await db.insert(skillTools).values([
      { skillId: skill!.id, toolId: id("readFile") },
      { skillId: skill!.id, toolId: id(CORE) },
    ]);

    await runMigration();
    // A second run finds nothing left and changes nothing.
    await runMigration();

    // The first boot of the new release: the file tools are not in the registry.
    _resetRegistryForTests();
    _registerToolForTests(defineTool({ name: CORE, description: "core", parameters: z.object({}), execute: async () => ({}) }));
    await syncToolsToDb();

    expect(await enabledNames(instanceId!)).toEqual([CORE]);
    const left = await db.select({ name: tools.name }).from(tools).where(inArray(tools.name, REMOVED));
    expect(left).toEqual([]);

    const links = await db
      .select({ name: tools.name })
      .from(skillTools)
      .innerJoin(tools, eq(tools.id, skillTools.toolId))
      .where(eq(skillTools.skillId, skill!.id));
    expect(links.map((r) => r.name)).toEqual([CORE]);

    const metaOf = async (versionId: string) =>
      (await db.select({ metadata: skillVersions.metadata }).from(skillVersions).where(eq(skillVersions.id, versionId)))[0]
        ?.metadata;
    expect(await metaOf(version!.id)).toEqual({ requiredTools: [CORE], other: "kept" });
    expect(await metaOf(untouched!.id)).toEqual({ requiredTools: [CORE] });
  });
});
