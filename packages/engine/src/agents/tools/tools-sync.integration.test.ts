// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The tool catalog sync and its on-demand repair against a live Postgres. It
 * exercises the real upsert, DELETE and enabled-anywhere guard and proves the
 * safety contract:
 *   - a namespaced plugin tool ENABLED on an instance is preserved (no FK wipe);
 *   - a namespaced tool referenced by NOBODY is pruned;
 *   - virtual `agent:*` rows are never touched;
 *   - a flat core tool absent from the registry but enabled on an instance keeps
 *     its row and the enablement (a rollback or an older replica must not wipe it);
 *   - unreferenced flat core rows absent from the registry are still pruned.
 *
 * Self-skips when no migrated database is reachable (so a bare `npm test`
 * without a DB stays green). Run it for real with a database up:
 *   docker compose up -d postgres && npm run db:migrate && npm run test:integration
 */

import { describe, it, expect, afterAll } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { db } from "../../database/client.js";
import { instances } from "../../instances/schema.js";
import { workspaces } from "../../organizations/organization.schema.js";
import { instanceTools } from "../../instances/instance-tools.schema.js";
import { toolRemovals, tools } from "./tools.schema.js";
import { skills, skillTools } from "../../skills/schema.js";
import { resolveCatalogToolIds, syncToolsToDb, writtenByNewerRelease } from "./tools-sync.js";
import { lockToolsCatalog } from "./tools-catalog-lock.js";
import { _resetRegistryForTests, _registerToolForTests, type RegistryLoadState } from "./registry.js";
import { asInstanceUuid, type InstanceUuid } from "../../instances/identifiers.js";
import { lockToolsTable, resolveDatabaseAvailability } from "../../database/test-db.js";

const SLUG = "itest-tools-sync";
const CORE = "itestSyncCore"; // in registry → kept
const ORPHAN = "itestsync:orphan"; // namespaced, not enabled → pruned
const KEPT = "itestsync:kept"; // namespaced, enabled on the instance → kept
const SKILL_LINKED = "itestsync:skillLinked"; // namespaced, linked only by a skill → kept
const AGENT = "agent:itestsync-fake"; // virtual agent row → kept
const FLAT_GONE = "itestSyncFlatGone"; // flat, absent from registry, unreferenced → pruned
const FLAT_ENABLED = "itestSyncFlatEnabled"; // flat, absent from registry, enabled → kept
const META = "itestSyncMeta"; // in registry, every flag set → its row carries them
const REPAIRABLE = "itestSyncRepairable"; // in registry, row missing → resolve rebuilds it
const NEWER_ONLY = "itestSyncNewerOnly"; // written by a newer release, unknown here, unreferenced → kept
const OLDER_ONLY = "itestSyncOlderOnly"; // written by an older release, unknown here, unreferenced → pruned
const DROPPED = "itestSyncDropped"; // in this release's registry, removed by a newer release → not put back
const PLUGIN_TOOL = "itestsync:fromPlugin"; // a plugin's tool, unseen by a boot whose plugin failed to load
const OTHER_DROPPED = "itestother:dropped"; // another plugin's tool its release really dropped
const ALL_NAMES = [CORE, ORPHAN, KEPT, SKILL_LINKED, AGENT, FLAT_GONE, FLAT_ENABLED, META, REPAIRABLE, NEWER_ONLY, OLDER_ONLY, DROPPED, PLUGIN_TOOL, OTHER_DROPPED];
const SKILL_SLUG = "itest-tools-sync-skill";

/** The registry of the release under test; `withDropped` adds the tool a newer release removes. */
function registerTools({ withDropped, withPlugin = false }: { withDropped: boolean; withPlugin?: boolean }): void {
  _resetRegistryForTests();
  if (withPlugin) {
    _registerToolForTests(
      defineTool({ name: PLUGIN_TOOL, description: "plugin tool", parameters: z.object({}), execute: async () => ({}) }),
    );
  }
  if (withDropped) {
    _registerToolForTests(
      defineTool({ name: DROPPED, description: "dropped later", parameters: z.object({}), execute: async () => ({}) }),
    );
  }
  _registerToolForTests(
    defineTool({ name: CORE, description: "core", parameters: z.object({}), execute: async () => ({}) }),
  );
  _registerToolForTests(
    defineTool({
      name: META,
      description: "meta harness tool",
      category: "room",
      requiredSecrets: ["ITEST_SYNC_KEY"],
      metaTool: true,
      harness: true,
      parameters: z.object({}),
      execute: async () => ({}),
    }),
  );
  _registerToolForTests(
    defineTool({ name: REPAIRABLE, description: "repairable", parameters: z.object({}), execute: async () => ({}) }),
  );
}

/** Seed instance + catalog rows at module load (top-level await) so `it.skipIf`
 *  sees the resolved value — a beforeAll assignment would be too late.
 *  Runs only once the database answered; a seeding error then fails the file
 *  instead of turning it into a skip. */
async function setup(): Promise<InstanceUuid> {
  const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
  if (!ws) throw new Error("no default workspace: is the test database migrated?");

  const rows = await db
    .insert(instances)
    .values({ slug: SLUG, name: "itest tools-sync", workspaceId: ws.id })
    .onConflictDoNothing()
    .returning({ id: instances.id });
  const uuid = rows[0]
    ? rows[0].id
    : (
        await db.select({ id: instances.id }).from(instances).where(eq(instances.slug, SLUG)).limit(1)
      )[0]?.id;
  if (!uuid) throw new Error(`could not create or find the ${SLUG} agent`);
  const instanceUuid = asInstanceUuid(uuid);

  // Deterministic registry: only CORE is loaded, so ORPHAN/KEPT/FLAT_GONE count
  // as "absent from the registry" and the main (non-empty) delete branch runs.
  registerTools({ withDropped: false });

  // Clean leftovers from a prior failed run, then seed catalog rows + enable KEPT.
  await db.delete(tools).where(inArray(tools.name, ALL_NAMES));
  await db.delete(toolRemovals).where(inArray(toolRemovals.name, ALL_NAMES));
  await db.delete(skills).where(eq(skills.slug, SKILL_SLUG));
  const seeded = await db
    .insert(tools)
    .values([
      { name: ORPHAN, description: "orphan plugin tool" },
      { name: KEPT, description: "enabled plugin tool" },
      { name: SKILL_LINKED, description: "plugin tool a skill links" },
      { name: AGENT, description: "virtual agent row", category: "agent" },
      { name: FLAT_GONE, description: "removed core tool" },
      { name: FLAT_ENABLED, description: "core tool a newer release added" },
    ])
    .returning({ id: tools.id, name: tools.name });

  const keptId = seeded.find((r) => r.name === KEPT)!.id;
  const flatEnabledId = seeded.find((r) => r.name === FLAT_ENABLED)!.id;
  await db.insert(instanceTools).values([
    { instanceId: instanceUuid, toolId: keptId, source: "manual" },
    { instanceId: instanceUuid, toolId: flatEnabledId, source: "manual" },
  ]);
  // A renamed tool whose plugin is not installed yet, linked by a skill but
  // enabled on no agent: the prune used to delete it, and the link with it.
  const [skill] = await db
    .insert(skills)
    .values({ slug: SKILL_SLUG, name: "itest tools-sync skill" })
    .returning({ id: skills.id });
  const linkedId = seeded.find((r) => r.name === SKILL_LINKED)!.id;
  await db.insert(skillTools).values({ skillId: skill!.id, toolId: linkedId });
  return instanceUuid;
}

// It prunes namespaced tool rows: exclusive, so no suite seeding its own is running.
const releaseToolsLock = await lockToolsTable("exclusive");
afterAll(async () => {
  await releaseToolsLock();
});

const DB_AVAILABLE = await resolveDatabaseAvailability();
const instanceUuid = DB_AVAILABLE ? await setup() : undefined;

afterAll(async () => {
  if (!instanceUuid) return;
  await db.delete(instances).where(eq(instances.id, instanceUuid)); // cascades instance_tools
  await db.delete(skills).where(eq(skills.slug, SKILL_SLUG)); // cascades skill_tools
  await db.delete(tools).where(inArray(tools.name, ALL_NAMES));
  await db.delete(toolRemovals).where(inArray(toolRemovals.name, ALL_NAMES));
  _resetRegistryForTests();
});

describe("syncToolsToDb (integration): namespaced-orphan pruning", () => {
  it.skipIf(!instanceUuid)(
    "prunes unreferenced namespaced rows, keeps enabled, skill-linked and agent:* rows",
    async () => {
      await syncToolsToDb();

      const remaining = new Set(
        (await db.select({ name: tools.name }).from(tools).where(inArray(tools.name, ALL_NAMES))).map(
          (r) => r.name,
        ),
      );

      expect(remaining.has(ORPHAN)).toBe(false); // orphan pruned
      expect(remaining.has(FLAT_GONE)).toBe(false); // flat-gone pruned
      expect(remaining.has(KEPT)).toBe(true); // enabled → preserved (no FK wipe)
      expect(remaining.has(SKILL_LINKED)).toBe(true); // linked by a skill → preserved
      expect(remaining.has(AGENT)).toBe(true); // virtual agent row untouched
      expect(remaining.has(CORE)).toBe(true); // in registry → upserted
    },
  );

  it.skipIf(!instanceUuid)(
    "keeps a core tool the running release does not know while an agent has it enabled",
    async () => {
      await syncToolsToDb();

      const enabled = await db
        .select({ name: tools.name })
        .from(instanceTools)
        .innerJoin(tools, eq(tools.id, instanceTools.toolId))
        .where(eq(instanceTools.instanceId, instanceUuid!));
      expect(enabled.map((r) => r.name).sort()).toEqual([FLAT_ENABLED, KEPT].sort());
    },
  );

  it.skipIf(!instanceUuid)("writes each registry definition's flags into its catalog row", async () => {
    await syncToolsToDb();

    const rows = await db
      .select({
        name: tools.name,
        category: tools.category,
        requiredSecrets: tools.requiredSecrets,
        isMeta: tools.isMeta,
        isHarness: tools.isHarness,
        isGlobal: tools.isGlobal,
      })
      .from(tools)
      .where(inArray(tools.name, [CORE, META]));
    expect(rows.find((r) => r.name === META)).toEqual({
      name: META,
      category: "room",
      requiredSecrets: ["ITEST_SYNC_KEY"],
      isMeta: true,
      isHarness: true,
      isGlobal: false,
    });
    // A definition that declares nothing gets the defaults.
    expect(rows.find((r) => r.name === CORE)).toEqual({
      name: CORE,
      category: "general",
      requiredSecrets: [],
      isMeta: false,
      isHarness: false,
      isGlobal: false,
    });
  });
});

describe("syncToolsToDb (integration): a process of an older release", () => {
  const RUNNING = "2.0.0";
  const NEWER = "2.1.0";

  it.skipIf(!instanceUuid)("neither rewrites nor deletes the rows a newer release wrote", async () => {
    await syncToolsToDb(RUNNING);
    await db.update(tools).set({ description: "newer definition", syncedByRelease: NEWER }).where(eq(tools.name, CORE));
    await db.insert(tools).values([
      { name: NEWER_ONLY, description: "a tool the newer release added", syncedByRelease: NEWER },
      { name: OLDER_ONLY, description: "a tool an older release had", syncedByRelease: "1.0.0" },
    ]);
    try {
      await syncToolsToDb(RUNNING);

      const rows = await db
        .select({ name: tools.name, description: tools.description, release: tools.syncedByRelease })
        .from(tools)
        .where(inArray(tools.name, [CORE, META, NEWER_ONLY, OLDER_ONLY]));
      const byName = new Map(rows.map((r) => [r.name, r]));
      expect(byName.get(CORE)).toEqual({ name: CORE, description: "newer definition", release: NEWER });
      expect(byName.get(NEWER_ONLY)?.release).toBe(NEWER);
      expect(byName.has(OLDER_ONLY)).toBe(false);
      // The rows no newer release wrote are still this release's to write.
      expect(byName.get(META)?.release).toBe(RUNNING);

      // The newer release itself rewrites its row as usual.
      await syncToolsToDb(NEWER);
      const [core] = await db.select({ description: tools.description }).from(tools).where(eq(tools.name, CORE));
      expect(core?.description).toBe("core");
    } finally {
      await db.update(tools).set({ syncedByRelease: null }).where(inArray(tools.name, ALL_NAMES));
      await db.delete(tools).where(inArray(tools.name, [NEWER_ONLY, OLDER_ONLY]));
    }
  });

  it.skipIf(!instanceUuid)("leaves every row to the newest release when the processes of two releases boot at once", async () => {
    try {
      for (let round = 0; round < 5; round++) {
        await db.update(tools).set({ syncedByRelease: null }).where(inArray(tools.name, ALL_NAMES));
        const results = await Promise.allSettled(
          [NEWER, RUNNING, NEWER, RUNNING].map((release) => syncToolsToDb(release)),
        );
        expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
        const rows = await db
          .select({ release: tools.syncedByRelease })
          .from(tools)
          .where(inArray(tools.name, [CORE, META, REPAIRABLE]));
        expect(rows.map((r) => r.release)).toEqual([NEWER, NEWER, NEWER]);
      }
    } finally {
      await db.update(tools).set({ syncedByRelease: null }).where(inArray(tools.name, ALL_NAMES));
    }
  });

  it.skipIf(!instanceUuid)("does not put back a tool a newer release removed, by sync or by repair", async () => {
    // The older release; the repair runs as the engine's own release, older than NEWER too.
    const OLD = "0.0.1";
    try {
      // The older release had the tool; the newer one no longer has it and prunes it.
      registerTools({ withDropped: true });
      await syncToolsToDb(OLD);
      registerTools({ withDropped: false });
      await syncToolsToDb(NEWER);
      const names = async () => (await db.select({ name: tools.name }).from(tools).where(eq(tools.name, DROPPED))).length;
      expect(await names()).toBe(0);

      // An engine of the older release restarts: it has the tool, and leaves it out.
      registerTools({ withDropped: true });
      await syncToolsToDb(OLD);
      expect(await names()).toBe(0);
      expect((await resolveCatalogToolIds([DROPPED])).has(DROPPED)).toBe(false);
      expect(await names()).toBe(0);

      // A release at least as new that has the tool again writes it back.
      await syncToolsToDb(NEWER);
      expect(await names()).toBe(1);
      expect(await db.select().from(toolRemovals).where(eq(toolRemovals.name, DROPPED))).toEqual([]);
    } finally {
      registerTools({ withDropped: false });
      await db.delete(tools).where(eq(tools.name, DROPPED));
      await db.delete(toolRemovals).where(inArray(toolRemovals.name, ALL_NAMES));
      await db.update(tools).set({ syncedByRelease: null }).where(inArray(tools.name, ALL_NAMES));
    }
  });

  it.skipIf(!instanceUuid)("a newer boot that could not load a plugin leaves its tools, so a rollback still has them", async () => {
    const OLD = "0.0.1";
    const load = (over: Partial<RegistryLoadState> = {}): RegistryLoadState => ({
      skippedNamespaces: new Set(),
      unreadable: [],
      disabled: new Set(),
      ...over,
    });
    const complete = load();
    const rows = async (name: string) => db.select({ name: tools.name }).from(tools).where(eq(tools.name, name));
    try {
      registerTools({ withDropped: false, withPlugin: true });
      await syncToolsToDb(OLD, complete);
      expect(await rows(PLUGIN_TOOL)).toHaveLength(1);

      // The newer release boots with the plugin's mount missing: no manifest, so no
      // namespace, and every plugin's rows stay.
      registerTools({ withDropped: false });
      await syncToolsToDb(NEWER, load({ unreadable: ["/plugins/broken"] }));
      expect(await rows(PLUGIN_TOOL)).toHaveLength(1);
      expect(await db.select().from(toolRemovals).where(eq(toolRemovals.name, PLUGIN_TOOL))).toEqual([]);

      // It boots again with the plugin's manifest read but its tools not loaded,
      // while another plugin really dropped a tool: only the skipped plugin keeps its rows.
      await db.insert(tools).values({ name: OTHER_DROPPED, description: "dropped by its plugin", syncedByRelease: OLD });
      await syncToolsToDb(NEWER, load({ skippedNamespaces: new Set(["itestsync"]) }));
      expect(await rows(PLUGIN_TOOL)).toHaveLength(1);
      expect(await db.select().from(toolRemovals).where(eq(toolRemovals.name, PLUGIN_TOOL))).toEqual([]);
      expect(await rows(OTHER_DROPPED)).toHaveLength(0);
      expect(await db.select({ release: toolRemovals.removedByRelease }).from(toolRemovals).where(eq(toolRemovals.name, OTHER_DROPPED)))
        .toEqual([{ release: NEWER }]);

      // A tool it loaded but disabled for a missing variable is pruned, not recorded as removed.
      registerTools({ withDropped: false });
      await db.insert(tools).values({ name: DROPPED, description: "disabled here", syncedByRelease: OLD });
      await syncToolsToDb(NEWER, load({ disabled: new Set([DROPPED, PLUGIN_TOOL]) }));
      expect(await db.select().from(toolRemovals).where(inArray(toolRemovals.name, [DROPPED, PLUGIN_TOOL]))).toEqual([]);

      // Rolled back, the older release has both again and writes them back.
      registerTools({ withDropped: true, withPlugin: true });
      await syncToolsToDb(OLD, complete);
      expect(await rows(PLUGIN_TOOL)).toHaveLength(1);
      expect(await rows(DROPPED)).toHaveLength(1);
    } finally {
      registerTools({ withDropped: false });
      await db.delete(tools).where(inArray(tools.name, [DROPPED, PLUGIN_TOOL, OTHER_DROPPED]));
      await db.delete(toolRemovals).where(inArray(toolRemovals.name, ALL_NAMES));
      await db.update(tools).set({ syncedByRelease: null }).where(inArray(tools.name, ALL_NAMES));
    }
  });

  it("compares releases by semver, a missing or unreadable one counting as older", () => {
    expect(writtenByNewerRelease("1.10.0", "1.9.0")).toBe(true);
    expect(writtenByNewerRelease("1.9.0", "1.10.0")).toBe(false);
    expect(writtenByNewerRelease("1.9.0", "1.9.0")).toBe(false);
    expect(writtenByNewerRelease(null, "1.9.0")).toBe(false);
    expect(writtenByNewerRelease("garbage", "1.9.0")).toBe(false);
    expect(writtenByNewerRelease("1.0.0", "0.0.0")).toBe(true);
  });
});

describe("resolveCatalogToolIds (integration)", () => {
  it.skipIf(!instanceUuid)("returns the id of a row the catalog already holds", async () => {
    await syncToolsToDb();
    const [row] = await db.select({ id: tools.id }).from(tools).where(eq(tools.name, CORE));

    expect((await resolveCatalogToolIds([CORE])).get(CORE)).toBe(row!.id);
  });

  // The panel offers what the REGISTRY holds, the write resolves through the
  // CATALOG: a missing mirror row used to resolve nothing and report success.
  it.skipIf(!instanceUuid)("rebuilds a catalog row the registry holds but the catalog is missing", async () => {
    await db.delete(tools).where(eq(tools.name, REPAIRABLE));

    const id = (await resolveCatalogToolIds([REPAIRABLE])).get(REPAIRABLE);

    const [row] = await db.select({ id: tools.id, description: tools.description }).from(tools).where(eq(tools.name, REPAIRABLE));
    expect(row).toEqual({ id, description: "repairable" });
  });

  it.skipIf(!instanceUuid)("repairs only under the catalog lock, so no sync reads the releases and writes around it", async () => {
    await db.delete(tools).where(eq(tools.name, REPAIRABLE));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const syncInProgress = db.transaction(async (tx) => {
      await lockToolsCatalog(tx);
      locked();
      await held;
    });
    await isLocked;

    const repair = resolveCatalogToolIds([REPAIRABLE]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await db.select({ id: tools.id }).from(tools).where(eq(tools.name, REPAIRABLE))).toEqual([]);
    release();
    await syncInProgress;

    expect((await repair).has(REPAIRABLE)).toBe(true);
  });

  it.skipIf(!instanceUuid)("leaves a name neither the catalog nor the registry holds unresolved, and writes no row", async () => {
    const ghost = "itestSyncGhost";

    expect((await resolveCatalogToolIds([ghost])).has(ghost)).toBe(false);
    expect(await db.select({ id: tools.id }).from(tools).where(eq(tools.name, ghost))).toEqual([]);
  });

  it("resolves an empty list to an empty map", async () => {
    expect((await resolveCatalogToolIds([])).size).toBe(0);
  });
});
