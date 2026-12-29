// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Instance tools data store — enabled tools per instance
// ---------------------------------------------------------------------------

import { eq, and, inArray, sql } from "drizzle-orm";
import { db, type DbExecutor } from "../database/client.js";
import { preparedRead } from "../database/prepared-read.js";
import { instanceTools } from "./instance-tools.schema.js";
import { instanceSkills } from "./instance-skills.schema.js";
import { tools } from "../agents/tools/tools.schema.js";
import { skillVersions } from "../skills/schema.js";
import { DEFAULT_TOOL_NAMES } from "./defaults.js";
import { type InstanceUuid } from "./identifiers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SkillVersionMetadata {
  requiredTools?: string[];
  requiredEnv?: unknown[];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// The order matters: the tools that hand over to other agents are equipped in it,
// and the tool list opens the prompt-cache prefix. Without ORDER BY it follows the
// rows' physical order, which changes when a row is rewritten.
const enabledToolNamesQuery = preparedRead("enabled_tool_names", () =>
  db
    .select({ name: tools.name })
    .from(instanceTools)
    .innerJoin(tools, eq(instanceTools.toolId, tools.id))
    .where(eq(instanceTools.instanceId, sql.placeholder("instanceId")))
    .orderBy(tools.name));

/** Get the set of enabled tool names for an instance. */
export async function getEnabledToolNames(instanceId: InstanceUuid): Promise<Set<string>> {
  const rows = await enabledToolNamesQuery().execute({ instanceId });

  return new Set(rows.map((r) => r.name));
}

/** An instance's tool rows: which tool, under which name, and why it is enabled. */
export async function listInstanceToolRows(
  instanceId: InstanceUuid,
): Promise<{ toolId: string; name: string; source: string }[]> {
  return db
    .select({ toolId: instanceTools.toolId, name: tools.name, source: instanceTools.source })
    .from(instanceTools)
    .innerJoin(tools, eq(instanceTools.toolId, tools.id))
    .where(eq(instanceTools.instanceId, instanceId));
}

/**
 * Add `addToolIds` as manual rows and remove `removeToolIds`, in ONE
 * transaction. As two independent statements, a failure after the insert left
 * the agent holding both the newly enabled tools and the ones the operator had
 * just switched off. What this controls is precisely what the agent may do.
 */
export async function applyManualToolChanges(
  instanceId: InstanceUuid,
  addToolIds: readonly string[],
  removeToolIds: readonly string[],
): Promise<void> {
  if (addToolIds.length === 0 && removeToolIds.length === 0) return;
  await db.transaction(async (tx) => {
    if (addToolIds.length > 0) {
      await tx
        .insert(instanceTools)
        .values(addToolIds.map((toolId) => ({ instanceId, toolId, source: "manual" as const })))
        .onConflictDoNothing();
    }
    if (removeToolIds.length > 0) {
      await tx
        .delete(instanceTools)
        .where(and(eq(instanceTools.instanceId, instanceId), inArray(instanceTools.toolId, [...removeToolIds])));
    }
  });
}

// ---------------------------------------------------------------------------
// Recompute
// ---------------------------------------------------------------------------

/** The ids of the tools every agent gets (`tools.is_global`); the same rows for every agent. */
export async function listGlobalToolIds(executor: DbExecutor = db): Promise<string[]> {
  const rows = await executor.select({ id: tools.id }).from(tools).where(eq(tools.isGlobal, true));
  return rows.map((r) => r.id);
}

/**
 * Recompute the full set of enabled tools for an instance.
 *
 * Algorithm:
 * 1. Gather global tools (is_global = true)
 * 2. Gather skill-required tools from PINNED versions
 * 3. Gather manually-added tools
 * 4. Replace all rows in a transaction
 */
export async function recomputeInstanceTools(
  instanceId: InstanceUuid,
  executor?: DbExecutor,
  /**
   * The global tool ids, when the caller recomputes many agents and has read
   * them once (`listGlobalToolIds`); omitted, each call reads them itself.
   */
  precomputed?: { readonly globalToolIds: readonly string[] },
): Promise<void> {
  // Reads and the final diff must run on the CALLER's transaction when there is
  // one: a write issued on a second pooled connection cannot see the
  // uncommitted `instances` row that same transaction is still holding.
  const exec = executor ?? db;

  // 1. Get enabled skills with their PINNED version metadata
  const enabledSkills = await exec
    .select({
      skillVersionId: instanceSkills.skillVersionId,
      metadata: skillVersions.metadata,
    })
    .from(instanceSkills)
    .innerJoin(skillVersions, eq(instanceSkills.skillVersionId, skillVersions.id))
    .where(
      and(
        eq(instanceSkills.instanceId, instanceId),
        eq(instanceSkills.enabled, true),
      ),
    );

  // 2. Collect required tool names from pinned versions
  const skillRequiredToolNames = new Set<string>();
  for (const row of enabledSkills) {
    const meta = row.metadata as SkillVersionMetadata | null;
    if (meta?.requiredTools) {
      for (const toolName of meta.requiredTools) {
        skillRequiredToolNames.add(toolName);
      }
    }
  }

  // 3. Resolve tool IDs for skill-required tools
  let skillToolIds: { id: string; name: string }[] = [];
  if (skillRequiredToolNames.size > 0) {
    skillToolIds = await exec
      .select({ id: tools.id, name: tools.name })
      .from(tools)
      .where(inArray(tools.name, [...skillRequiredToolNames]));
  }

  // 4. Get global tool IDs
  const globalToolIds = precomputed?.globalToolIds ?? (await listGlobalToolIds(exec));

  // 5. Get manual tool rows (preserve them)
  const manualRows = await exec
    .select({ toolId: instanceTools.toolId })
    .from(instanceTools)
    .where(
      and(
        eq(instanceTools.instanceId, instanceId),
        eq(instanceTools.source, "manual"),
      ),
    );

  // 6. Build desired set: globals(source:global) + skill(source:skill) + manuals(source:manual)
  const desiredRows: { instanceId: string; toolId: string; source: string }[] = [];
  const seenToolIds = new Set<string>();

  for (const id of globalToolIds) {
    if (!seenToolIds.has(id)) {
      seenToolIds.add(id);
      desiredRows.push({ instanceId, toolId: id, source: "global" });
    }
  }

  for (const row of skillToolIds) {
    if (!seenToolIds.has(row.id)) {
      seenToolIds.add(row.id);
      desiredRows.push({ instanceId, toolId: row.id, source: "skill" });
    }
  }

  for (const row of manualRows) {
    if (!seenToolIds.has(row.toolId)) {
      seenToolIds.add(row.toolId);
      desiredRows.push({ instanceId, toolId: row.toolId, source: "manual" });
    }
  }

  // 7. Diff-based update in transaction (avoids momentary empty state). Inside
  // a caller transaction the atomicity is already the caller's, so reuse it
  // rather than opening a second connection.
  if (executor) {
    await applyToolRowDiff(executor, instanceId, desiredRows);
    return;
  }

  await db.transaction(async (tx) => {
    await applyToolRowDiff(tx, instanceId, desiredRows);
  });
}

/** Replace an instance's tool rows with `desiredRows`, deleting and inserting only the difference. */
async function applyToolRowDiff(
  tx: DbExecutor,
  instanceId: InstanceUuid,
  desiredRows: { instanceId: string; toolId: string; source: string }[],
): Promise<void> {
  const current = await tx
    .select({ toolId: instanceTools.toolId, source: instanceTools.source })
    .from(instanceTools)
    .where(eq(instanceTools.instanceId, instanceId));

  const currentSet = new Set(current.map((r) => `${r.toolId}:${r.source}`));
  const desiredSet = new Set(desiredRows.map((r) => `${r.toolId}:${r.source}`));

  // Only delete rows not in the desired set
  const toDelete = current.filter((r) => !desiredSet.has(`${r.toolId}:${r.source}`));
  if (toDelete.length > 0) {
    await tx.delete(instanceTools).where(
      and(
        eq(instanceTools.instanceId, instanceId),
        inArray(instanceTools.toolId, toDelete.map((r) => r.toolId)),
      ),
    );
  }

  // Only insert rows not in the current set
  const toInsert = desiredRows.filter((r) => !currentSet.has(`${r.toolId}:${r.source}`));
  if (toInsert.length > 0) {
    await tx.insert(instanceTools).values(toInsert);
  }
}

/**
 * Enable `toolNames` for an instance as manual rows. Idempotent: a tool that is
 * already assigned (under any source) is left as it is, and names missing from
 * the tool catalog are skipped.
 */
export async function enableToolsByName(
  instanceId: InstanceUuid,
  toolNames: string[],
  executor: DbExecutor,
): Promise<void> {
  const toolRows = await executor
    .select({ id: tools.id })
    .from(tools)
    .where(inArray(tools.name, toolNames));
  if (toolRows.length === 0) return;
  await executor
    .insert(instanceTools)
    .values(toolRows.map((t) => ({ instanceId, toolId: t.id, source: "manual" as const })))
    .onConflictDoNothing();
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

/**
 * Seed instance tools using DEFAULT_TOOL_NAMES, as manual rows.
 *
 * MUST be given the caller's executor: on the create path the instance row is
 * still uncommitted inside `createInstanceWithDefaults`'s transaction, so an
 * insert on a different pooled connection cannot see it and dies on the FK.
 */
export async function seedInstanceTools(
  instanceId: InstanceUuid,
  executor: DbExecutor,
): Promise<void> {
  await enableToolsByName(instanceId, DEFAULT_TOOL_NAMES, executor);
}
