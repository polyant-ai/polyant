// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, inArray, like, not, notInArray, sql } from "drizzle-orm";
import { gt, valid } from "semver";
import { getToolRegistry, registryLoadState, requiredSecretKeys, type RegistryLoadState, type ToolDefinition } from "./registry.js";
import { db, type DbTransaction } from "../../database/client.js";
import { lockToolsCatalog } from "./tools-catalog-lock.js";
import { getEngineVersion } from "../../plugin-system/plugin-load.js";
import { toolRemovals, tools } from "./tools.schema.js";
import { instanceTools } from "../../instances/instance-tools.schema.js";
import { skillTools } from "../../skills/schema.js";

/**
 * Set of tool names that are considered "global" — always available to every
 * instance regardless of per-instance tool configuration.
 *
 * Includes both current and future (post-rename) names so the sync works
 * across the Fase 1 → Fase 4 transition.
 */
const GLOBAL_TOOLS = new Set<string>([]);

/** The catalog row a registry definition maps to — one place, so the boot sync
 *  and the on-demand repair below can never write a row two different ways. */
function catalogRow(name: string, def: ToolDefinition, release: string) {
  return {
    syncedByRelease: release,
    name,
    description: def.description,
    category: def.category ?? "general",
    // DB stores only the flat list of secret keys (jsonb string[]). The richer
    // shape (type/choices/label/...) lives in-memory in the registry and is
    // exposed via the API — no need to persist it.
    requiredSecrets: requiredSecretKeys(def.requiredSecrets),
    isMeta: def.metaTool ?? false,
    isGlobal: GLOBAL_TOOLS.has(name),
    isHarness: def.harness ?? false,
  };
}

/**
 * True when `rowRelease` (the release that wrote a catalog row) is newer than
 * `release`. A row with no release, or one that is not a version, is older: any
 * release may rewrite it. An unreadable running release ("0.0.0") is older than
 * every real one, so it writes nothing a real release wrote.
 */
export function writtenByNewerRelease(rowRelease: string | null, release: string): boolean {
  if (!rowRelease || !valid(rowRelease)) return false;
  return !valid(release) || gt(rowRelease, release);
}

/**
 * The names `release` must leave alone, read under the catalog lock: the rows a newer
 * release wrote, and the tools a newer release removed.
 */
async function namesOfNewerReleases(tx: DbTransaction, release: string) {
  const rows = await tx.select({ name: tools.name, release: tools.syncedByRelease }).from(tools);
  const removals = await tx.select({ name: toolRemovals.name, release: toolRemovals.removedByRelease }).from(toolRemovals);
  return {
    written: rows.filter((r) => writtenByNewerRelease(r.release, release)).map((r) => r.name),
    removed: new Set(removals.filter((r) => writtenByNewerRelease(r.release, release)).map((r) => r.name)),
  };
}

/**
 * Upsert every tool from the in-memory registry into the `tools` DB table, and
 * delete the rows of tools that no longer exist in the registry and that no
 * agent or skill references.
 *
 * Each row records the release that wrote it. A process of an older release
 * (one restarting during or after a rolling deploy) neither rewrites nor
 * deletes a row a newer release wrote: its definitions are the older ones, and
 * the tools it does not know are the ones the newer release added. A pruned row
 * leaves a removal behind (`tool_removals`) with the release that pruned it, so an
 * older release that still has the tool does not put it back; a release at least
 * as new that has it again writes the row and clears the removal. A plugin the
 * boot could not see (`RegistryLoadState`) keeps its rows, every plugin's when
 * a plugin directory had no readable manifest, and no tool it loaded but
 * disabled is recorded as removed: only a tool absent from what the boot did
 * load was dropped by the release. Every write of
 * the catalog holds one advisory lock (`lockToolsCatalog`), so the releases read
 * here are still the ones on the rows when they are written.
 */
export async function syncToolsToDb(
  release: string = getEngineVersion(),
  load: RegistryLoadState = registryLoadState(),
): Promise<void> {
  const registry = getToolRegistry();
  const registryNames: string[] = [];

  await db.transaction(async (tx) => {
    await lockToolsCatalog(tx);
    const { written: newer, removed: removedByNewer } = await namesOfNewerReleases(tx, release);
    const newerNames = new Set(newer);
    const written: string[] = [];

    for (const [name, def] of registry) {
      registryNames.push(name);
      if (newerNames.has(name) || removedByNewer.has(name)) continue;
      const row = catalogRow(name, def, release);
      written.push(name);

      await tx
        .insert(tools)
        .values(row)
        .onConflictDoUpdate({
          target: tools.name,
          set: { ...row, syncedAt: new Date() },
        });
    }

    // A row absent from the registry is pruned only when nothing references it.
    // An agent's enablement and a skill's tool link both point at the row with
    // `onDelete: cascade`, so deleting a referenced row would delete them too,
    // and a later boot that knows the tool again would not bring them back.
    // That happens to core tools as well as plugin ones: a rollback, or an
    // older replica restarting during a deploy, does not know a tool the newer
    // release added; a plugin can fail to load transiently (version skew,
    // PLUGIN_DIRS unmounted, import crash). A referenced row simply stays: the
    // runtime offers only the tools the registry holds, and the next boot that
    // loads the tool finds its enablements intact. Unreferenced rows (a removed
    // tool nobody uses) are pruned instead of lingering as catalog clutter.
    // Virtual `agent:*` rows legitimately have no registry entry and are
    // managed by syncAgentTool().
    /*
      `selectDistinct`, because the row count of `instance_tools` is agents ×
      enabled tools while the number of DISTINCT tools is bounded by the
      registry. 500 agents × 60 tools bound 30 000 parameters into the
      statement below, of which at most ~60 were unique; past roughly 1 100
      agents that exceeds PostgreSQL's 65 535-parameter limit and
      `syncToolsToDb` throws inside the boot transaction, so the catalog never
      syncs at all.
    */
    const enabledRows = await tx.selectDistinct({ id: instanceTools.toolId }).from(instanceTools);
    const linkedRows = await tx.selectDistinct({ id: skillTools.toolId }).from(skillTools);
    const referencedToolIds = [...new Set([...enabledRows, ...linkedRows].map((r) => r.id))];

    const pruned = await tx
      .delete(tools)
      .where(
        and(
          // Registry empty (catastrophic load failure): preserve every namespaced row.
          registryNames.length > 0 ? notInArray(tools.name, registryNames) : not(like(tools.name, "%:%")),
          not(like(tools.name, "agent:%")),
          referencedToolIds.length > 0 ? notInArray(tools.id, referencedToolIds) : undefined,
          newer.length > 0 ? notInArray(tools.name, newer) : undefined,
          // Plugins it could not see keep their rows: by namespace when it knows
          // which, every namespaced row when a plugin directory had no manifest.
          load.unreadable.length > 0 ? not(like(tools.name, "%:%")) : undefined,
          ...[...load.skippedNamespaces].map((ns) => sql`left(${tools.name}, ${ns.length + 1}) <> ${`${ns}:`}`),
        ),
      )
      .returning({ name: tools.name });

    // The tools this release wrote are no longer removed; the ones it pruned are.
    if (written.length > 0) await tx.delete(toolRemovals).where(inArray(toolRemovals.name, written));
    const removals = pruned.filter((r) => !removedByNewer.has(r.name) && !load.disabled.has(r.name));
    if (removals.length > 0) {
      await tx
        .insert(toolRemovals)
        .values(removals.map((r) => ({ name: r.name, removedByRelease: release })))
        .onConflictDoUpdate({ target: toolRemovals.name, set: { removedByRelease: release, removedAt: new Date() } });
    }
  });
}

/**
 * Resolve catalog ids for `names`, materializing any row the REGISTRY holds and
 * the catalog is missing. Returns name → id; a name in neither is absent from
 * the map, and the caller refuses it.
 *
 * This exists because the two sides of the Tools tab read different sources: the
 * list offers what the registry holds, the write resolves ids through the
 * catalog. The catalog is a mirror maintained at boot, so any drift turned every
 * enable of an affected tool into a SILENT no-op — the insert resolved zero ids,
 * the endpoint answered 200, and the panel reported a successful save with every
 * switch back to off. (Drift is not hypothetical: one boot whose registry lost
 * the core tools prunes every flat catalog row, and `instance_tools.tool_id`
 * cascades, so the agents lose the enablement too.)
 *
 * Repairing the mirror here — rather than only refusing — keeps "the registry is
 * the authority, the catalog is its mirror" true at the moment the disagreement
 * is discovered, instead of requiring a reboot to make the panel honest again.
 */
export async function resolveCatalogToolIds(
  names: readonly string[],
): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();

  const select = async (executor: DbTransaction | typeof db, wanted: readonly string[]) =>
    wanted.length === 0
      ? []
      : await executor
          .select({ id: tools.id, name: tools.name })
          .from(tools)
          .where(inArray(tools.name, [...wanted]));

  const byName = new Map((await select(db, names)).map((r) => [r.name, r.id]));

  // Missing rows the registry can rebuild. A name the registry does not hold
  // either (a stale `agent:{slug}` the channel no longer publishes, a tool that
  // was removed) is deliberately left unresolved, and so is one a newer release
  // removed: this release would put back a tool the newer one no longer has.
  const registry = getToolRegistry();
  const repairable = names.filter((name) => !byName.has(name) && registry.has(name));
  if (repairable.length === 0) return byName;

  const release = getEngineVersion();
  const repaired = await db.transaction(async (tx) => {
    await lockToolsCatalog(tx);
    const { removed: removedByNewer } = await namesOfNewerReleases(tx, release);
    const allowed = repairable.filter((name) => !removedByNewer.has(name));
    for (const name of allowed) {
      await tx
        .insert(tools)
        .values(catalogRow(name, registry.get(name)!, release))
        .onConflictDoNothing({ target: tools.name });
    }
    if (allowed.length > 0) await tx.delete(toolRemovals).where(inArray(toolRemovals.name, allowed));
    return select(tx, allowed);
  });

  for (const row of repaired) byName.set(row.name, row.id);
  return byName;
}
