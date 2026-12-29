// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Import service — creates/overwrites instances from exported bundles.
//
// This file is the public face: the two orchestrators below, plus
// re-exports of the per-domain importers other modules reach for directly
// (`importChannels`, `importMcpServers` — unit-tested against a fake `tx`).
// Each domain's actual import logic lives in its own `{entity}.import.ts`
// file next to this one (see report for the split rationale).
// ---------------------------------------------------------------------------

import { eq, and, sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { instances } from "./schema.js";
import { claimAgentSlug, resolveWorkspaceIdForPrincipal } from "./store.js";
import { UPDATABLE_INSTANCE_KEYS } from "./instance-fields.js";
import { instanceSkills } from "./instance-skills.schema.js";
import { instanceTools } from "./instance-tools.schema.js";
import { instanceChannels } from "./channels.schema.js";
import { instanceRoom } from "../room/room.schema.js";
import { instanceHooks } from "../hooks/hooks.schema.js";
import { invalidateHooksCache } from "../hooks/hooks.store.js";
import { eventSources } from "../webhooks/webhooks.schema.js";
import { scheduledTasks } from "../scheduled-tasks/schema.js";
import { instanceMcpServers } from "./mcp-servers.schema.js";
import { recomputeInstanceTools } from "./instance-tools.store.js";
import { invalidatePromptsCache } from "./prompts.store.js";
import { asInstanceSlug, asInstanceUuid, isValidInstanceSlug, type InstanceUuid } from "./identifiers.js";
import { isAgentActive } from "./agent-status.js";
import { applyAgentStatusChange } from "./agent-channels.js";
import { invalidateInstanceConfigCache } from "./config-resolver.js";
import {
  assertDimSupported,
  defaultDimForProvider,
  isKnownEmbeddingProvider,
  knownEmbeddingProviders,
} from "../embeddings-gateway/config.js";
import type { EmbeddingDim } from "../embeddings-gateway/types.js";
import { clampTemperature, DEFAULT_PROVIDER } from "../ai-gateway/config.js";
import { assertModelConfig, InvalidInstanceSettingsError } from "./instance-update.js";
import { instanceBundleSchema, type ExportInstanceData } from "./export.schema.js";
import { importPrompts } from "./prompts.import.js";
import { importSkillAssignments } from "./skill-assignments.import.js";
import { importManualTools } from "./manual-tools.import.js";
import { importChannels } from "./channels.import.js";
import { WEB_CHANNEL_TYPE, invalidateWebChannelState } from "./channels.store.js";
import { importSkillEnv, importSkillEnvOverwrite } from "./skill-env.import.js";
import { hooksDiffer, importHooks } from "./hooks.import.js";
import { listHooks } from "../hooks/hooks.store.js";
import { importRoom } from "./room.import.js";
import { importEventSources } from "./event-sources.import.js";
import { importScheduledTasks } from "./scheduled-tasks.import.js";
import { importMcpServers } from "./mcp-servers.import.js";
import { importSecrets } from "./secrets.import.js";
import type { ImportWarning, ImportResult } from "./import.types.js";
import { resolveInstanceId } from "./resolve-instance-id.js";
import { createLogger } from "../utils/create-logger.js";
import { AgentSlugQuarantinedError } from "./slug-quarantine.js";
import { isUniqueViolation } from "../utils/db-errors.js";

const log = createLogger();

export type { ImportWarning, ImportResult } from "./import.types.js";
export { importChannels, importMcpServers };

/**
 * Parse a bundle. Its agent settings follow the schema the settings page uses
 * (`instance-settings.schema.ts`), so a value the page would refuse fails the
 * whole import, naming the field, before anything is written.
 */
function parseBundle(rawBundle: unknown): ExportInstanceData {
  const bundle = instanceBundleSchema.parse(rawBundle);
  const data = bundle.instance;
  // Before 1.3 Web was not a channel: every agent's HTTP endpoint was online,
  // so a bundle without the `web` row restores it switched on, as it was.
  // From 1.3 on the row is always present and says what it means.
  const channels =
    bundle.version !== "1.3" && !data.channels.some((c) => c.channelType === WEB_CHANNEL_TYPE)
      ? [...data.channels, { channelType: WEB_CHANNEL_TYPE, enabled: true, config: {} }]
      : data.channels;
  return {
    ...data,
    channels,
    temperature: clampTemperature(data.temperature),
  };
}

/**
 * Whether this import would add, change or remove hooks: on `targetSlug`, or on
 * the new agent it creates. The route asks for the hook permission when it does.
 */
export async function importChangesHooks(rawBundle: unknown, targetSlug?: string): Promise<boolean> {
  const { hooks } = parseBundle(rawBundle);
  const id = targetSlug ? await resolveInstanceId(asInstanceSlug(targetSlug)) : undefined;
  const existing = id ? await listHooks(id) : [];
  return hooksDiffer(
    hooks,
    existing.map(({ event, actionType, actionConfig, enabled, position, timeoutMs }) => ({
      event,
      actionType,
      actionConfig: { ...actionConfig },
      enabled,
      position,
      timeoutMs,
    })),
  );
}

// ---------------------------------------------------------------------------
// Import as new instance
// ---------------------------------------------------------------------------

/**
 * The agent's own scalar columns, as a bundle supplies them.
 *
 * ONE list, shared by the insert (import-new) and the update
 * (import-overwrite) path: they carried a copy each, ~30 fields transcribed
 * twice, and `export-coverage.guardrail.test.ts` compares export against
 * import — not insert against update. A field added to one list and forgotten
 * in the other restores an agent differently depending on which path ran, with
 * nothing failing.
 *
 * `embeddingProvider`/`embeddingDim` are deliberately NOT here: they are set
 * only on a fresh agent (no vectors to lose). Switching an existing agent's
 * embedder wipes every memory and knowledge vector, which is gated behind
 * `confirmWipe` on `PATCH /api/instances/:slug` and out of scope for an import.
 */
export function instanceScalarFields(data: ExportInstanceData) {
  // Absent from an older bundle, an optional field is `undefined`, which leaves
  // the column out of the statement: a new agent gets the default and an
  // overwrite keeps the target's own value.
  const fields = Object.fromEntries(IMPORTED_SCALAR_KEYS.map((key) => [key, data[key]])) as Pick<
    ExportInstanceData,
    (typeof IMPORTED_SCALAR_KEYS)[number]
  >;
  return { ...fields, icon: data.icon ?? null };
}

/** Every writable column except the embedder, which only a fresh agent sets. */
const IMPORTED_SCALAR_KEYS = UPDATABLE_INSTANCE_KEYS.filter(
  (key): key is Exclude<(typeof UPDATABLE_INSTANCE_KEYS)[number], "embeddingProvider"> =>
    key !== "embeddingProvider",
);

/** Whether the settings page would refuse the bundle's provider/model pair on this deployment. */
function isModelRefused(data: ExportInstanceData): boolean {
  try {
    assertModelConfig(data.provider, data.model);
    return false;
  } catch (err) {
    if (err instanceof InvalidInstanceSettingsError) return true;
    throw err;
  }
}

function describeModel({ provider, model }: ExportInstanceData): string {
  return `${model ? `Model "${model}"` : "The default model"} of provider "${provider || DEFAULT_PROVIDER}"`;
}

/** The columns that follow the chosen model: an overwrite that keeps the target's model keeps them too. */
const KEPT_MODEL_FIELDS = {
  provider: undefined,
  model: undefined,
  thinkingEnabled: undefined,
  thinkingLevel: undefined,
  temperature: undefined,
  fastMode: undefined,
};

/** A new agent's slug is already used by another agent of this deployment. */
export class ImportSlugTakenError extends Error {
  constructor(
    slug: string,
    message = `Slug "${slug}" already exists`,
    /** Set when the slug is in a deleted agent's quarantine: when it can be reused. */
    readonly reusableAt?: Date,
  ) {
    super(message);
    this.name = "ImportSlugTakenError";
  }
}

/**
 * Create a brand-new agent from an exported bundle.
 *
 * @param orgId the CALLER's organization (from the request principal), which
 *   decides the owning workspace. It is resolved fail-closed: an unresolvable
 *   organization throws instead of falling back to the deployment default
 *   workspace, which belongs to the seed organization (cross-tenant write).
 */
export async function importNewInstance(
  rawBundle: unknown,
  orgId?: string,
): Promise<ImportResult> {
  const data = parseBundle(rawBundle);
  const warnings: ImportWarning[] = [];

  // An embedder or dimension the deployment cannot honour refuses the whole
  // import: memories and knowledge must only go to the embedder the agent names.
  // An unavailable chat model is a warning instead (below): it is stored as
  // written, because picking another would send data to a provider nobody chose.
  if (!isKnownEmbeddingProvider(data.embeddingProvider)) {
    throw new Error(
      `Embedding provider "${data.embeddingProvider}" is not available in this deployment. ` +
        `Available embedders: ${knownEmbeddingProviders().join(", ")}.`,
    );
  }
  const embeddingDim = (data.embeddingDim ?? defaultDimForProvider(data.embeddingProvider)) as EmbeddingDim;
  assertDimSupported(data.embeddingProvider, embeddingDim);

  if (isModelRefused(data)) {
    warnings.push({
      type: "model_unavailable",
      message:
        `${describeModel(data)} is not available in this deployment. ` +
        "The agent was imported with it: choose an available one in its settings.",
    });
  }

  // The slug and name are the ones the person confirmed before importing, which
  // may differ from the exported agent's. A taken slug is refused: renaming it
  // behind their back would leave them looking for an agent they did not name.
  const slug = data.slug;
  if (!isValidInstanceSlug(slug)) {
    throw new Error(
      `Invalid slug "${slug}". Use 1-100 lowercase letters, digits, hyphens or underscores (e.g. "my-assistant").`,
    );
  }

  // Run everything in a transaction
  const instanceId = await db.transaction(async (tx) => {
    // 1. Create instance in the CALLER's workspace (see store.ts rationale).
    const workspaceId = await resolveWorkspaceIdForPrincipal(orgId, tx);
    await claimAgentSlug(tx, slug).catch((err: unknown) => {
      throw err instanceof AgentSlugQuarantinedError ? new ImportSlugTakenError(slug, err.message, err.reusableAt) : err;
    });
    // The unique constraint is the duplicate check: a probe before the insert
    // would leave a window for a concurrent create of the same slug.
    const [inst] = await tx
      .insert(instances)
      .values({
        ...instanceScalarFields(data),
        name: data.name.trim(),
        slug,
        // Embedding provider/dim only set here (fresh instance — no vectors to
        // lose). Overwrite import intentionally never touches them.
        embeddingProvider: data.embeddingProvider,
        embeddingDim,
        workspaceId,
      })
      .returning({ id: instances.id })
      .catch((err: unknown) => {
        throw isUniqueViolation(err) ? new ImportSlugTakenError(slug) : err;
      });

    const id = asInstanceUuid(inst.id);

    // 2. Import prompts
    await importPrompts(tx, id, data.prompts);

    // 3. Import skill assignments
    const skillWarnings = await importSkillAssignments(tx, id, data.skills);
    warnings.push(...skillWarnings);

    // 4. Import manual tools (after skills, before recompute)
    const toolWarnings = await importManualTools(tx, id, data.manualTools);
    warnings.push(...toolWarnings);

    // 5. Import channels (non-secret config only; credentialed channels stay disabled)
    const channelWarnings = await importChannels(tx, id, data.channels);
    warnings.push(...channelWarnings);

    // 6. Import skill env vars (non-encrypted only)
    const envWarnings = await importSkillEnv(tx, id, data.skillEnv);
    warnings.push(...envWarnings);

    // 7. Import hooks
    const hookWarnings = await importHooks(tx, id, data.hooks);
    warnings.push(...hookWarnings);

    // 8. Import room config
    if (data.room) {
      await importRoom(tx, id, data.room);
    }

    // 9. Import event sources + definitions
    const esWarnings = await importEventSources(tx, id, data.eventSources);
    warnings.push(...esWarnings);

    // 10. Import scheduled tasks
    // NB: scheduled_tasks.instance_id is the SLUG, not the UUID — see the
    // export service for the rationale.
    if (data.scheduledTasks && data.scheduledTasks.length > 0) {
      await importScheduledTasks(tx, slug, data.scheduledTasks);
    }

    // 11. Import MCP servers (non-secret config only; credentialed servers stay disabled)
    const mcpWarnings = await importMcpServers(tx, id, data.mcpServers);
    warnings.push(...mcpWarnings);

    // 12. Secrets — readable parameters are written, credentials are asked for
    warnings.push(...(await importSecrets(tx, id, data.secrets)));

    return id;
  });

  await finishCommittedImport(instanceId, slug, warnings);

  return { slug, instanceId, warnings };
}

// ---------------------------------------------------------------------------
// Import overwrite existing instance
// ---------------------------------------------------------------------------

export async function importOverwriteInstance(
  targetSlug: string,
  rawBundle: unknown,
): Promise<ImportResult> {
  const data = parseBundle(rawBundle);
  const warnings: ImportWarning[] = [];

  // Verify target exists
  const [existing] = await db
    .select({ id: instances.id, status: instances.status })
    .from(instances)
    .where(eq(instances.slug, targetSlug))
    .limit(1);

  if (!existing) throw new Error(`Instance "${targetSlug}" not found`);
  const instanceId = asInstanceUuid(existing.id);
  // The status the bundle leaves the agent in: the bundle's, or the target's own.
  let writtenStatus = existing.status;
  const keepModel = isModelRefused(data);
  if (keepModel) {
    warnings.push({
      type: "model_unavailable",
      message:
        `${describeModel(data)} is not available in this deployment. ` +
        "The agent kept its own provider, model and model settings.",
    });
  }

  await db.transaction(async (tx) => {
    // 1. Update instance metadata
    const [written] = await tx
      .update(instances)
      .set({
        ...instanceScalarFields(data),
        ...(keepModel ? KEPT_MODEL_FIELDS : {}),
        // They describe the target's LangSmith key, and a bundle carries no key.
        langsmithRegion: undefined,
        langsmithWorkspaceId: undefined,
        // NB: embeddingProvider/embeddingDim are deliberately NOT updated here —
        // see `instanceScalarFields`.
        updatedAt: sql`now()`,
      })
      .where(eq(instances.id, instanceId))
      .returning({ status: instances.status });
    if (written) writtenStatus = written.status;

    // 2. Replace prompts (upsert by sectionKey)
    await importPrompts(tx, instanceId, data.prompts);

    // 3. Replace skill assignments
    await tx.delete(instanceSkills).where(eq(instanceSkills.instanceId, instanceId));
    const skillWarnings = await importSkillAssignments(tx, instanceId, data.skills);
    warnings.push(...skillWarnings);

    // 4. Delete manual tools (recompute will handle the rest)
    await tx
      .delete(instanceTools)
      .where(
        and(
          eq(instanceTools.instanceId, instanceId),
          eq(instanceTools.source, "manual"),
        ),
      );
    const toolWarnings = await importManualTools(tx, instanceId, data.manualTools);
    warnings.push(...toolWarnings);

    // 5. Replace channels (non-secret config only; credentialed channels stay disabled)
    await tx.delete(instanceChannels).where(eq(instanceChannels.instanceId, instanceId));
    const channelWarnings = await importChannels(tx, instanceId, data.channels);
    warnings.push(...channelWarnings);

    // 6. Replace skill env (non-encrypted only; keep existing encrypted)
    warnings.push(...(await importSkillEnvOverwrite(tx, instanceId, data.skillEnv)));
    const envWarnings = data.skillEnv
      .filter((e) => e.encrypted)
      .map((e) => ({
        type: "skill_env_required" as const,
        message: `Skill env "${e.skillSlug}.${e.key}" (encrypted) needs to be configured`,
      }));
    warnings.push(...envWarnings);

    // 7. Replace hooks
    await tx.delete(instanceHooks).where(eq(instanceHooks.instanceId, instanceId));
    const hookWarnings = await importHooks(tx, instanceId, data.hooks);
    warnings.push(...hookWarnings);

    // 8. Replace room config
    await tx.delete(instanceRoom).where(eq(instanceRoom.instanceId, instanceId));
    if (data.room) {
      await importRoom(tx, instanceId, data.room);
    }

    // 9. Replace event sources + definitions
    await tx.delete(eventSources).where(eq(eventSources.instanceId, instanceId));
    const esWarnings = await importEventSources(tx, instanceId, data.eventSources);
    warnings.push(...esWarnings);

    // 10. Replace scheduled tasks
    // NB: scheduled_tasks.instance_id is the SLUG, not the UUID — see the
    // export service for the rationale.
    await tx.delete(scheduledTasks).where(eq(scheduledTasks.instanceId, targetSlug));
    if (data.scheduledTasks && data.scheduledTasks.length > 0) {
      await importScheduledTasks(tx, targetSlug, data.scheduledTasks);
    }

    // 11. Replace MCP servers (non-secret config only; credentialed servers stay disabled)
    await tx.delete(instanceMcpServers).where(eq(instanceMcpServers.instanceId, instanceId));
    const mcpWarnings = await importMcpServers(tx, instanceId, data.mcpServers);
    warnings.push(...mcpWarnings);

    // 12. Secrets — readable parameters are written, credentials are asked for
    warnings.push(...(await importSecrets(tx, instanceId, data.secrets)));
  });

  await finishCommittedImport(instanceId, targetSlug, warnings);
  // A bundle can activate or deactivate the agent, like a settings save.
  const active = isAgentActive({ status: writtenStatus });
  if (active !== isAgentActive(existing)) await applyAgentStatusChange(targetSlug, active);

  return { slug: targetSlug, instanceId, warnings };
}

/**
 * The work after an import has committed: recompute tool access, then drop the caches
 * that hold the agent's previous configuration.
 *
 * The import is already durable here, so a failing recompute must neither skip the
 * cache invalidation (the agent would keep running on its old prompts and hooks) nor
 * fail the request for data that was written. It is reported as a warning instead.
 */
async function finishCommittedImport(instanceId: InstanceUuid, slug: string, warnings: ImportWarning[]): Promise<void> {
  try {
    // Outside the import transaction: it opens its own.
    await recomputeInstanceTools(instanceId);
  } catch (err) {
    log.error("import", `tool recompute failed for agent ${instanceId} after a committed import`, err);
    warnings.push({
      type: "tool_recompute_failed",
      message: "The agent was imported, but its tool access could not be recomputed; save its tools again to apply it.",
    });
  } finally {
    invalidatePromptsCache(instanceId);
    invalidateInstanceConfigCache(asInstanceSlug(slug));
    invalidateWebChannelState(instanceId);
    invalidateHooksCache(asInstanceSlug(slug));
  }
}
