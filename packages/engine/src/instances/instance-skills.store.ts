// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Instance skills data store — instance <-> skill assignments
// ---------------------------------------------------------------------------

import { eq, and, sql, inArray, type Placeholder } from "drizzle-orm";
import { db, type DbExecutor } from "../database/client.js";
import { alias } from "drizzle-orm/pg-core";
import { instanceSkills } from "./instance-skills.schema.js";
import { skills, skillVersions } from "../skills/schema.js";
import { recomputeInstanceTools } from "./instance-tools.store.js";
import { DEFAULT_SKILL_SLUGS } from "./defaults.js";
import { asInstanceUuid, type InstanceUuid } from "./identifiers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InstanceSkillRow {
  id: string;
  instanceId: InstanceUuid;
  skillId: string;
  skillSlug: string;
  skillName: string;
  skillVersionId: string;
  pinnedVersion: string;
  currentVersion: string | null;
  enabled: boolean;
  autoLoad: boolean;
  hasUpdate: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * What "served right now" means for this agent's skills: enabled in
 * `instance_skills` and the skill itself active. Assignment and env rows
 * deliberately survive a revoke or an archive so a re-grant restores the
 * configuration, so their existence is not authority. Any path that hands out
 * something belonging to a skill (its content, its script, its credentials)
 * filters with this predicate.
 */
export function servedSkillFor(instanceId: InstanceUuid | Placeholder) {
  return and(
    eq(instanceSkills.instanceId, instanceId),
    eq(instanceSkills.enabled, true),
    eq(skills.status, "active"),
  );
}

/** Narrow `slugs` to the skills this agent is served right now ({@link servedSkillFor}). */
export async function filterServedSkillSlugs(
  instanceId: InstanceUuid,
  slugs: string[],
): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();

  const rows = await db
    .select({ slug: skills.slug })
    .from(instanceSkills)
    .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
    .where(and(servedSkillFor(instanceId), inArray(skills.slug, slugs)));

  return new Set(rows.map((r) => r.slug));
}

/** Get all skills for an instance with version info and upgrade availability. */
export async function getInstanceSkills(instanceId: InstanceUuid): Promise<InstanceSkillRow[]> {
  // Two roles of `skill_versions` in one query: the version this agent pinned,
  // and the skill's current one, to tell whether an update is available.
  const pinnedVer = alias(skillVersions, "pinned_version");
  const currentVer = alias(skillVersions, "current_version");

  const rows = await db
    .select({
      id: instanceSkills.id,
      instanceId: instanceSkills.instanceId,
      skillId: instanceSkills.skillId,
      skillSlug: skills.slug,
      skillName: skills.name,
      skillVersionId: instanceSkills.skillVersionId,
      pinnedVersion: pinnedVer.version,
      currentVersionId: skills.currentVersionId,
      currentVersion: currentVer.version,
      enabled: instanceSkills.enabled,
      autoLoad: instanceSkills.autoLoad,
      createdAt: instanceSkills.createdAt,
      updatedAt: instanceSkills.updatedAt,
    })
    .from(instanceSkills)
    .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
    .innerJoin(pinnedVer, eq(instanceSkills.skillVersionId, pinnedVer.id))
    .leftJoin(currentVer, eq(skills.currentVersionId, currentVer.id))
    .where(eq(instanceSkills.instanceId, instanceId));

  return rows.map((row) => ({
    id: row.id,
    instanceId: asInstanceUuid(row.instanceId),
    skillId: row.skillId,
    skillSlug: row.skillSlug,
    skillName: row.skillName,
    skillVersionId: row.skillVersionId,
    pinnedVersion: row.pinnedVersion,
    currentVersion: row.currentVersion ?? null,
    enabled: row.enabled,
    autoLoad: row.autoLoad,
    hasUpdate: row.currentVersionId !== null && row.currentVersionId !== row.skillVersionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

/**
 * The metadata of the skill version this agent is pinned to, the one its turns
 * run (and whose `requiredEnv` they read), or null when the agent has no
 * assignment of that skill.
 */
export async function getPinnedSkillMetadata(instanceId: InstanceUuid, skillSlug: string): Promise<unknown | null> {
  const [row] = await db
    .select({ metadata: skillVersions.metadata })
    .from(instanceSkills)
    .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
    .innerJoin(skillVersions, eq(instanceSkills.skillVersionId, skillVersions.id))
    .where(and(eq(instanceSkills.instanceId, instanceId), eq(skills.slug, skillSlug)))
    .limit(1);
  return row?.metadata ?? null;
}

/** What the panel shows of one of the agent's skills: the text of the version it would run. */
export interface AgentSkillContent {
  version: string;
  content: string;
  requiredTools: string[];
}

/**
 * The content of a skill as this agent sees it: the version the agent is pinned to
 * when it has one, else the skill's current version (the one enabling it would pin).
 * `null` when the skill does not exist or is archived — the same rule
 * `listAgentSkills` lists by, so the panel never reads a skill it cannot list.
 */
export async function getAgentSkillContent(
  instanceId: InstanceUuid,
  skillSlug: string,
): Promise<AgentSkillContent | null> {
  const [skill] = await db
    .select({
      currentVersionId: skills.currentVersionId,
      pinnedVersionId: instanceSkills.skillVersionId,
    })
    .from(skills)
    .leftJoin(
      instanceSkills,
      and(eq(instanceSkills.skillId, skills.id), eq(instanceSkills.instanceId, instanceId)),
    )
    .where(and(eq(skills.slug, skillSlug), eq(skills.status, "active")))
    .limit(1);
  const versionId = skill?.pinnedVersionId ?? skill?.currentVersionId;
  if (!versionId) return null;

  const [version] = await db
    .select({ version: skillVersions.version, content: skillVersions.content, metadata: skillVersions.metadata })
    .from(skillVersions)
    .where(eq(skillVersions.id, versionId))
    .limit(1);
  if (!version) return null;
  const meta = version.metadata as { requiredTools?: string[] } | null;
  return { version: version.version, content: version.content, requiredTools: meta?.requiredTools ?? [] };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Enable a skill for an instance.
 * Pins to the skill's current_version_id, then recomputes instance tools.
 */
export async function enableSkill(instanceId: InstanceUuid, skillSlug: string): Promise<void> {
  const [skill] = await db
    .select({ id: skills.id, currentVersionId: skills.currentVersionId })
    .from(skills)
    .where(eq(skills.slug, skillSlug))
    .limit(1);

  if (!skill) throw new Error(`Skill "${skillSlug}" not found`);
  if (!skill.currentVersionId) throw new Error(`Skill "${skillSlug}" has no published version`);

  await db
    .insert(instanceSkills)
    .values({
      instanceId,
      skillId: skill.id,
      skillVersionId: skill.currentVersionId,
      enabled: true,
    })
    .onConflictDoUpdate({
      target: [instanceSkills.instanceId, instanceSkills.skillId],
      set: { enabled: true, updatedAt: sql`now()` },
    });

  await recomputeInstanceTools(instanceId);
}

/**
 * Disable a skill for an instance.
 * Marks as disabled (keeps the row for history), then recomputes instance tools.
 */
export async function disableSkill(instanceId: InstanceUuid, skillSlug: string): Promise<void> {
  const [skill] = await db
    .select({ id: skills.id })
    .from(skills)
    .where(eq(skills.slug, skillSlug))
    .limit(1);

  if (!skill) return;

  await db
    .update(instanceSkills)
    .set({ enabled: false, updatedAt: sql`now()` })
    .where(
      and(
        eq(instanceSkills.instanceId, instanceId),
        eq(instanceSkills.skillId, skill.id),
      ),
    );

  await recomputeInstanceTools(instanceId);
}

/**
 * Shared helper: look up skill + assignment, resolve target version, pin it, recompute tools.
 * `resolveTargetVersionId` receives the skill row and returns the target version ID (or null to abort).
 */
async function pinSkillVersion(
  instanceId: InstanceUuid,
  skillSlug: string,
  resolveTargetVersionId: (skill: { id: string; currentVersionId: string | null }) => Promise<string | null>,
): Promise<void> {
  const [skill] = await db
    .select({ id: skills.id, currentVersionId: skills.currentVersionId })
    .from(skills)
    .where(eq(skills.slug, skillSlug))
    .limit(1);

  if (!skill) return;

  const targetVersionId = await resolveTargetVersionId(skill);
  if (!targetVersionId) return;

  const [assignment] = await db
    .select({ skillVersionId: instanceSkills.skillVersionId })
    .from(instanceSkills)
    .where(
      and(
        eq(instanceSkills.instanceId, instanceId),
        eq(instanceSkills.skillId, skill.id),
      ),
    )
    .limit(1);

  if (!assignment) return;

  const oldVersionId = assignment.skillVersionId;

  await db
    .update(instanceSkills)
    .set({ skillVersionId: targetVersionId, updatedAt: sql`now()` })
    .where(
      and(
        eq(instanceSkills.instanceId, instanceId),
        eq(instanceSkills.skillId, skill.id),
      ),
    );

  if (oldVersionId !== targetVersionId) {
    await recomputeInstanceTools(instanceId);
  }
}

/**
 * Upgrade a skill to the latest version.
 * Updates skill_version_id to current_version_id, recomputes tools if deps changed.
 */
export async function upgradeSkill(instanceId: InstanceUuid, skillSlug: string): Promise<void> {
  await pinSkillVersion(instanceId, skillSlug, async (skill) => skill.currentVersionId);
}

/**
 * Rollback a skill to a specific version.
 * Sets skill_version_id to the specified version, recomputes if deps changed.
 */
export async function rollbackSkill(
  instanceId: InstanceUuid,
  skillSlug: string,
  versionId: string,
): Promise<void> {
  await pinSkillVersion(instanceId, skillSlug, async (skill) => {
    // Verify the version exists and belongs to this skill
    const [version] = await db
      .select({ id: skillVersions.id })
      .from(skillVersions)
      .where(
        and(
          eq(skillVersions.id, versionId),
          eq(skillVersions.skillId, skill.id),
        ),
      )
      .limit(1);

    if (!version) throw new Error(`Version "${versionId}" not found for skill "${skillSlug}"`);
    return versionId;
  });
}

/**
 * Set the autoLoad flag for a skill on an instance.
 * When autoLoad is true, the full skill content is injected into the system prompt.
 */
export async function setAutoLoad(
  instanceId: InstanceUuid,
  skillSlug: string,
  autoLoad: boolean,
): Promise<void> {
  const [skill] = await db
    .select({ id: skills.id })
    .from(skills)
    .where(eq(skills.slug, skillSlug))
    .limit(1);

  if (!skill) throw new Error(`Skill "${skillSlug}" not found`);

  await db
    .update(instanceSkills)
    .set({ autoLoad, updatedAt: sql`now()` })
    .where(
      and(
        eq(instanceSkills.instanceId, instanceId),
        eq(instanceSkills.skillId, skill.id),
      ),
    );
}

/**
 * Seed default skills for a new instance.
 * Enables DEFAULT_SKILL_SLUGS, pinning each to the current version.
 * Silently skips skills that don't exist in DB yet.
 */
export async function seedInstanceSkills(
  instanceId: InstanceUuid,
  executor?: DbExecutor,
): Promise<void> {
  if (DEFAULT_SKILL_SLUGS.length === 0) return;

  // Every write here must stay on the caller's transaction: an insert issued on
  // a second pooled connection cannot see the uncommitted `instances` row that
  // same transaction is still holding.
  const exec = executor ?? db;

  const defaultSkills = await exec
    .select({ id: skills.id, slug: skills.slug, currentVersionId: skills.currentVersionId })
    .from(skills)
    .where(inArray(skills.slug, DEFAULT_SKILL_SLUGS));

  for (const skill of defaultSkills) {
    if (!skill.currentVersionId) continue;

    await exec
      .insert(instanceSkills)
      .values({
        instanceId,
        skillId: skill.id,
        skillVersionId: skill.currentVersionId,
        enabled: true,
      })
      .onConflictDoUpdate({
        target: [instanceSkills.instanceId, instanceSkills.skillId],
        set: { enabled: true, updatedAt: sql`now()` },
      });
  }

  await recomputeInstanceTools(instanceId, executor);
}
