// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq, and } from "drizzle-orm";
import { instanceSkillEnv } from "./skill-env.schema.js";
import type { ExportInstanceData } from "./export.schema.js";
import { urlCredentialsMessage, type ImportWarning, type TxClient } from "./import.types.js";

type BundledSkillEnv = ExportInstanceData["skillEnv"][number];

function skillEnvUrlWarning(env: BundledSkillEnv): ImportWarning | null {
  const removed = env.removedUrlCredentials ?? [];
  if (removed.length === 0) return null;
  return {
    type: "skill_env_required",
    message: urlCredentialsMessage(`Skill env "${env.skillSlug}.${env.key}"`, removed),
  };
}

async function importOneSkillEnvVar(
  tx: TxClient,
  instanceId: string,
  env: BundledSkillEnv,
): Promise<ImportWarning | null> {
  if (env.encrypted) {
    return {
      type: "skill_env_required",
      message: `Skill env "${env.skillSlug}.${env.key}" (encrypted) needs to be configured`,
    };
  }

  // Non-encrypted values can be imported directly
  await tx
    .insert(instanceSkillEnv)
    .values({
      instanceId,
      skillSlug: env.skillSlug,
      key: env.key,
      value: env.value ?? "",
      encrypted: false,
    })
    .onConflictDoUpdate({
      target: [instanceSkillEnv.instanceId, instanceSkillEnv.skillSlug, instanceSkillEnv.key],
      set: { value: env.value ?? "", encrypted: false, updatedAt: new Date() },
    });

  return skillEnvUrlWarning(env);
}

export async function importSkillEnv(
  tx: TxClient,
  instanceId: string,
  envVars: ExportInstanceData["skillEnv"],
): Promise<ImportWarning[]> {
  const warnings: ImportWarning[] = [];

  for (const env of envVars) {
    const warning = await importOneSkillEnvVar(tx, instanceId, env);
    if (warning) warnings.push(warning);
  }

  return warnings;
}

/** Returns the rows it deleted. */
async function deleteNonEncryptedSkillEnv(tx: TxClient, instanceId: string) {
  const nonEncryptedRows = await tx
    .select({ skillSlug: instanceSkillEnv.skillSlug, key: instanceSkillEnv.key, value: instanceSkillEnv.value })
    .from(instanceSkillEnv)
    .where(
      and(
        eq(instanceSkillEnv.instanceId, instanceId),
        eq(instanceSkillEnv.encrypted, false),
      ),
    );

  if (nonEncryptedRows.length > 0) {
    await tx
      .delete(instanceSkillEnv)
      .where(
        and(
          eq(instanceSkillEnv.instanceId, instanceId),
          eq(instanceSkillEnv.encrypted, false),
        ),
      );
  }

  return nonEncryptedRows;
}

/**
 * Returns a warning for each value imported without part of its URL. Where the
 * target already has a value for such an entry, its own is kept: it is complete.
 */
export async function importSkillEnvOverwrite(
  tx: TxClient,
  instanceId: string,
  envVars: ExportInstanceData["skillEnv"],
): Promise<ImportWarning[]> {
  const warnings: ImportWarning[] = [];
  // Delete only non-encrypted env vars (keep encrypted ones intact), then
  // import non-encrypted values from the bundle.
  const previous = await deleteNonEncryptedSkillEnv(tx, instanceId);

  for (const env of envVars) {
    if (env.encrypted) continue;

    const warning = skillEnvUrlWarning(env);
    const own = warning
      ? previous.find((row) => row.skillSlug === env.skillSlug && row.key === env.key)?.value
      : undefined;
    const inserted = await tx
      .insert(instanceSkillEnv)
      .values({
        instanceId,
        skillSlug: env.skillSlug,
        key: env.key,
        value: own || (env.value ?? ""),
        encrypted: false,
      })
      .onConflictDoNothing()
      .returning({ key: instanceSkillEnv.key });
    // Nothing inserted: the target holds this key as an encrypted value.
    if (warning && !own && inserted.length > 0) warnings.push(warning);
  }

  return warnings;
}
