// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Import service — creates/overwrites agents from exported bundles.
//
// A bundle is a set of configuration sections (`config-sections/`). Importing
// applies every section the bundle carries, in registry order, inside one
// transaction; importing a new agent is applying them to an empty one. A 1.x
// bundle is first split into the same sections.
// ---------------------------------------------------------------------------

import { eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { instances } from "./schema.js";
import { resolveWorkspaceIdForPrincipal } from "./store.js";
import { recomputeInstanceTools } from "./instance-tools.store.js";
import { invalidatePromptsCache } from "./prompts.store.js";
import { invalidateHooksCache } from "../hooks/hooks.store.js";
import { asInstanceSlug, asInstanceUuid, isValidInstanceSlug, type InstanceUuid } from "./identifiers.js";
import { isAgentActive } from "./agent-status.js";
import { applyAgentStatusChange } from "./agent-channels.js";
import { invalidateInstanceConfigCache } from "./config-resolver.js";
import { isKnownEmbeddingProvider, knownEmbeddingProviders } from "../embeddings-gateway/config.js";
import { INSTANCE_BUNDLE_VERSION, instanceBundleSchema, type AgentSettings } from "./export.schema.js";
import { importChannels } from "./channels.import.js";
import { invalidateWebChannelState } from "./channels.store.js";
import { invalidateRoom } from "../room/room.store.js";
import { importMcpServers } from "./mcp-servers.import.js";
import { findSection, readSectionData, registeredSections } from "./config-sections/registry.js";
import { legacyBundleSections } from "./config-sections/legacy-bundle.js";
import { settingsSection } from "./config-sections/settings.section.js";
import type { AgentConfigSection, AgentRef } from "./config-sections/section.js";
import type { ImportWarning, ImportResult, TxClient } from "./import.types.js";
import { createLogger } from "../utils/create-logger.js";
import { AgentSlugQuarantinedError, assertAgentSlugUsable } from "./slug-quarantine.js";
import { isUniqueViolation } from "../utils/db-errors.js";

const log = createLogger();

export type { ImportWarning, ImportResult } from "./import.types.js";
export { importChannels, importMcpServers };

/** A section of a bundle, read into the format its registered section applies. */
export interface ParsedSection {
  readonly section: AgentConfigSection;
  readonly data: unknown;
}

/** A bundle as the importer applies it, whatever format it was written in. */
export interface ParsedBundle {
  /** The agent's slug and name, as the bundle header gives them. */
  readonly identity: { readonly slug: string; readonly name: string };
  /** The sections the bundle carries that this deployment knows, in application order. */
  readonly sections: readonly ParsedSection[];
  /** One per section this deployment does not know: it is skipped. */
  readonly warnings: readonly ImportWarning[];
}

/**
 * Parse a bundle of any supported format into the sections it carries.
 *
 * Every section is upgraded and validated before anything is written, so a
 * malformed or too-new section fails the whole import up front. A section this
 * deployment does not know (one another edition registers) is skipped with a
 * warning; a known section the bundle does not carry is left as it is.
 */
export function parseInstanceBundle(rawBundle: unknown): ParsedBundle {
  const bundle = instanceBundleSchema.parse(rawBundle);
  const envelopes = bundle.version === INSTANCE_BUNDLE_VERSION ? bundle.sections : legacyBundleSections(bundle);
  const warnings: ImportWarning[] = Object.keys(envelopes)
    .filter((name) => !findSection(name))
    .sort()
    .map((name) => ({ type: "section_unknown" as const, message: `Section "${name}" is not known to this deployment — skipped` }));
  const sections = registeredSections()
    .filter((section) => Object.hasOwn(envelopes, section.name))
    .map((section) => ({ section, data: readSectionData(section, envelopes[section.name]!) }));
  return { identity: { slug: bundle.instance.slug, name: bundle.instance.name }, sections, warnings };
}

/** Apply every parsed section to `agent`, in order, inside the caller's transaction. */
export async function applyAgentSections(
  agent: AgentRef,
  sections: readonly ParsedSection[],
  tx: TxClient,
): Promise<ImportWarning[]> {
  const warnings: ImportWarning[] = [];
  for (const { section, data } of sections) warnings.push(...(await section.apply(agent, data, tx)));
  return warnings;
}

function settingsOf(bundle: ParsedBundle): AgentSettings | undefined {
  return bundle.sections.find((s) => s.section.name === settingsSection.name)?.data as AgentSettings | undefined;
}

// ---------------------------------------------------------------------------
// Import as new instance
// ---------------------------------------------------------------------------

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
  const bundle = parseInstanceBundle(rawBundle);
  const warnings: ImportWarning[] = [...bundle.warnings];
  const settings = settingsOf(bundle);
  const embeddingProvider = settings?.embeddingProvider ?? "openai";

  // The embedder is the ONE setting this import writes that the deployment may not
  // be able to honour, and the only one whose failure is silent: an unknown name
  // used to reach `resolveEmbeddingContext`, miss every branch and fall through
  // to OpenAI, so a snapshot taken on a deployment serving another embedder
  // would quietly send its memories and its knowledge base to a provider the
  // agent was never configured for. The chat provider needs no check here: an
  // unserved one fails loudly on the first turn.
  if (!isKnownEmbeddingProvider(embeddingProvider)) {
    throw new Error(
      `Embedding provider "${embeddingProvider}" is not available in this deployment. ` +
        `Available embedders: ${knownEmbeddingProviders().join(", ")}.`,
    );
  }

  // The slug and name are the ones the person confirmed before importing, which
  // may differ from the exported agent's. A taken slug is refused: renaming it
  // behind their back would leave them looking for an agent they did not name.
  const slug = bundle.identity.slug;
  if (!isValidInstanceSlug(slug)) {
    throw new Error(
      `Invalid slug "${slug}". Use 1-100 lowercase letters, digits, hyphens or underscores (e.g. "my-assistant").`,
    );
  }
  const name = bundle.identity.name.trim();
  if (!name) throw new Error("The agent name cannot be empty.");

  const instanceId = await db.transaction(async (tx) => {
    // The agent lands in the CALLER's workspace (see store.ts rationale).
    const workspaceId = await resolveWorkspaceIdForPrincipal(orgId, tx);
    // A slug a deleted agent freed is not given out during its quarantine.
    await assertAgentSlugUsable(tx, slug).catch((err: unknown) => {
      throw err instanceof AgentSlugQuarantinedError ? new ImportSlugTakenError(slug, err.message, err.reusableAt) : err;
    });
    // An empty agent: identity, tenancy and the embedder, which only a new agent
    // takes (no vectors to lose). The sections then make it the bundle's agent.
    // The unique constraint is the duplicate check: a probe before the insert
    // would leave a window for a concurrent create of the same slug.
    const [inst] = await tx
      .insert(instances)
      .values({
        name,
        slug,
        embeddingProvider,
        ...(settings ? { embeddingDim: settings.embeddingDim } : {}),
        workspaceId,
      })
      .returning({ id: instances.id })
      .catch((err: unknown) => {
        throw isUniqueViolation(err) ? new ImportSlugTakenError(slug) : err;
      });

    const id = asInstanceUuid(inst.id);
    warnings.push(...(await applyAgentSections({ id, slug: asInstanceSlug(slug) }, bundle.sections, tx)));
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
  const bundle = parseInstanceBundle(rawBundle);
  const warnings: ImportWarning[] = [...bundle.warnings];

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

  await db.transaction(async (tx) => {
    // The target keeps its slug and takes the bundle's name, as it always has.
    const name = bundle.identity.name.trim();
    if (name) await tx.update(instances).set({ name }).where(eq(instances.id, instanceId));

    const agent = { id: instanceId, slug: asInstanceSlug(targetSlug) };
    warnings.push(...(await applyAgentSections(agent, bundle.sections, tx)));

    const [written] = await tx.select({ status: instances.status }).from(instances).where(eq(instances.id, instanceId));
    if (written) writtenStatus = written.status;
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
    invalidateRoom(asInstanceSlug(slug));
  }
}
