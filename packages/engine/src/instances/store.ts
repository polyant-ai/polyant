// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, asc, desc, eq, getTableColumns, sql, inArray } from "drizzle-orm";
import { NO_TRANSACTION, db, type DbExecutor, type DbTransaction } from "../database/client.js";
import { seedInstancePrompts } from "./prompts.store.js";
import { enableToolsByName, seedInstanceTools } from "./instance-tools.store.js";
import { KNOWLEDGE_DEFAULT_TOOL_NAMES } from "./defaults.js";
import { seedInstanceSkills } from "./instance-skills.store.js";
import { DEFAULT_EMBEDDING_DIM, embeddingProviderFor } from "../embeddings-gateway/config.js";
import type { EmbeddingProvider } from "../embeddings-gateway/types.js";
import { instances } from "./schema.js";
import { ACTIVE_AGENT_STATUS } from "./agent-status.js";
import { conversationState } from "../conversations/schema.js";
import { modelExchangeBlobs, modelExchanges } from "../request-path/exchanges.schema.js";
import { a2aTasks } from "../server/a2a/a2a-tasks.schema.js";
import { oauthStates } from "../server/oauth/oauth-states.schema.js";
import { activeTriggers } from "../webhooks/active-triggers.schema.js";
import { flushBufferedInsertQueues } from "../utils/buffered-insert-queue.js";
import { principalSecrets } from "../conversations/principal-secrets.schema.js";
import { memories } from "../memory/schema.js";
import { knowledgeDocuments } from "../knowledge/schema.js";
import { scheduledTasks } from "../scheduled-tasks/schema.js";
import { organizations, workspaces } from "../organizations/organization.schema.js";
import { findDefaultWorkspaceId } from "../organizations/organizations.store.js";
import {
  buildOrgScopedAgentFilter,
  tenantScopedAgentCondition,
  type TenantScope,
} from "../authz/scope-filter.js";
import { asInstanceSlug, asInstanceUuid, type InstanceSlug, type InstanceUuid } from "./identifiers.js";
import { UPDATABLE_INSTANCE_KEYS, type UpdatableInstanceFields } from "./instance-fields.js";
import { createLogger } from "../utils/create-logger.js";
import { runAgentDeletionSteps } from "./agent-deletion-steps.js";
import { assertAgentSlugUsable, AgentSlugQuarantinedError, lockAgentSlugForDelete, quarantineAgentSlug } from "./slug-quarantine.js";

const log = createLogger();

export { UPDATABLE_INSTANCE_KEYS, type UpdatableInstanceFields };

// Every agent belongs to exactly one workspace, and a workspace to exactly one
// organization. Which workspace a NEW agent lands in is decided by the caller's
// organization (`resolveWorkspaceIdForPrincipal`), never by the deployment-wide
// default workspace — that single `is_default` row belongs to the organization
// seeded by migration 0051, so using it for an org-B caller is a cross-tenant
// write. Only system paths with no principal (boot seeding) may use it.

/** Anything that can run a `select` — the shared `db` or a transaction handle. */
type Executor = Pick<typeof db, "select">;

/**
 * The organization a caller acts within: its own `orgId` claim, or — when the
 * principal carries none (legacy JWT minted before the claim existed,
 * gateway-forwarded identity) — the deployment's only organization, where the
 * answer is unambiguous.
 *
 * Returns null when it cannot be decided (no claim AND several organizations);
 * callers MUST fail closed on null instead of picking the seed organization.
 */
export async function resolvePrincipalOrgId(
  orgId: string | undefined,
  executor: Executor,
): Promise<string | null> {
  if (orgId) return orgId;
  // limit(2) — we only need to know whether the deployment is single-org.
  const rows = await executor.select({ id: organizations.id }).from(organizations).limit(2);
  return rows.length === 1 ? rows[0].id : null;
}

/**
 * The workspace an agent created by this caller must land in: the caller
 * organization's default workspace, else its oldest one.
 *
 * Throws when the organization (or a workspace inside it) cannot be resolved —
 * a create/import must fail rather than silently file the agent under another
 * tenant.
 */
export async function resolveWorkspaceIdForPrincipal(
  orgId: string | undefined,
  executor: Executor,
  workspaceSlug?: string,
): Promise<string> {
  const organizationId = await resolvePrincipalOrgId(orgId, executor);
  if (!organizationId) {
    throw new Error(
      "Cannot resolve the caller's organization — refusing to create the agent in another tenant's workspace.",
    );
  }

  // An addressed workspace wins, but ONLY inside the caller's own organization —
  // the slug arrives from the URL the browser is on, so it is caller-controlled
  // input and a match on slug alone would let one tenant file an agent under
  // another's workspace. Unknown-or-foreign is a hard failure rather than a
  // silent fall back to the default, because filing the agent somewhere other
  // than the address bar says is the bug this exists to fix.
  if (workspaceSlug) {
    const [addressed] = await executor
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(eq(workspaces.organizationId, organizationId), eq(workspaces.slug, workspaceSlug)),
      )
      .limit(1);
    if (!addressed) {
      throw new Error(
        `Workspace "${workspaceSlug}" does not belong to the caller's organization.`,
      );
    }
    return addressed.id;
  }

  const [row] = await executor
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(desc(workspaces.isDefault), asc(workspaces.createdAt))
    .limit(1);
  if (!row) {
    throw new Error(`Organization "${organizationId}" owns no workspace to create the agent in.`);
  }
  return row.id;
}

/**
 * The columns every agent read selects: all of `instances` except the icon, a
 * data URI of up to 100 KB that only its own route and the export need
 * (`findInstanceIcon`). Whether there is one is enough for everyone else.
 */
function selectInstanceColumns() {
  const { icon, ...columnsWithoutIcon } = getTableColumns(instances);
  return { ...columnsWithoutIcon, hasIcon: sql<boolean>`(${icon} IS NOT NULL)` };
}

type InstanceRow = Omit<typeof instances.$inferSelect, "icon"> & { hasIcon: boolean };

/**
 * An agent as the rest of the engine sees it: every column of `instances` but
 * the icon, with the branded identifiers and the closed vocabularies narrowed.
 * Derived from the table so a new column is declared once; the field
 * documentation lives on the schema columns.
 */
export type Instance = Omit<InstanceRow, "id" | "slug" | "embeddingProvider"> & {
  id: InstanceUuid;
  slug: InstanceSlug;
  /** Embedding provider, independent of the chat `provider`. */
  embeddingProvider: EmbeddingProvider;
};

function toInstance(row: InstanceRow): Instance {
  return {
    ...row,
    id: asInstanceUuid(row.id),
    slug: asInstanceSlug(row.slug),
    // text column whose values the engine restricts to a closed vocabulary
    embeddingProvider: row.embeddingProvider as EmbeddingProvider,
  };
}

/**
 * Return the active agents of one tenant. The `scope` is REQUIRED and reuses the
 * shared tenancy predicate, so "which agents belong to this tenant" stays
 * defined in exactly one place.
 *
 * It used to be `orgId?: string`, where omitting it returned every agent in the
 * deployment — "reserved for system paths with no principal", except nothing
 * reserved it: the absent argument and the system path were spelled the same
 * way. A system path now writes `allTenantsScope(reason)`.
 */
export async function listActiveInstances(scope: TenantScope): Promise<Instance[]> {
  return db
    .select(selectInstanceColumns())
    .from(instances)
    .where(and(eq(instances.status, ACTIVE_AGENT_STATUS), tenantScopedAgentCondition(scope, "slug")))
    .then((rows) => rows.map(toInstance));
}

/** Find an instance by slug. Returns undefined if not found. */
export async function findInstanceBySlug(slug: InstanceSlug): Promise<Instance | undefined> {
  const rows = await db.select(selectInstanceColumns()).from(instances).where(eq(instances.slug, slug)).limit(1);
  return rows[0] ? toInstance(rows[0]) : undefined;
}

/** An agent's icon (a data URI), or null when it has none or does not exist. */
export async function findInstanceIcon(slug: InstanceSlug): Promise<string | null> {
  const [row] = await db.select({ icon: instances.icon }).from(instances).where(eq(instances.slug, slug)).limit(1);
  return row?.icon ?? null;
}

/**
 * Resolve several agent-handoff targets in ONE query: identity plus the
 * organization that owns them.
 *
 * `buildTools` synthesises an `ask_<slug>` tool per `agent:` entry, and it used
 * to spend three serialized round trips per entry — `findInstanceBySlug`, then
 * `agentsShareOrganization`, which is itself two `readAgentScope` reads, one of
 * them for the CALLER and therefore identical on every iteration. That runs on
 * the request path of every turn, before the model is even called: an
 * orchestrator wired to twenty sub-agents paid sixty round trips per message,
 * inside the span the pipeline reports as `toolBuildingMs`.
 *
 * The join to `workspaces` is what carries the organization, and it is an INNER
 * join on purpose: an agent whose workspace row is missing resolves to nothing
 * and is therefore skipped by the caller — fail-closed, matching `readAgentScope`.
 */
export async function findAgentHandoffTargets(
  slugs: InstanceSlug[],
): Promise<Map<string, { id: string; slug: string; name: string; description: string | null; status: string; organizationId: string }>> {
  if (slugs.length === 0) return new Map();
  const rows = await db
    .select({
      id: instances.id,
      slug: instances.slug,
      name: instances.name,
      description: instances.description,
      status: instances.status,
      organizationId: workspaces.organizationId,
    })
    .from(instances)
    .innerJoin(workspaces, eq(instances.workspaceId, workspaces.id))
    .where(inArray(instances.slug, slugs));
  return new Map(rows.map((r) => [r.slug, r]));
}

/** Find an instance by id (UUID). Returns undefined if not found. */
export async function findInstanceById(id: string): Promise<Instance | undefined> {
  const rows = await db.select(selectInstanceColumns()).from(instances).where(eq(instances.id, id)).limit(1);
  return rows[0] ? toInstance(rows[0]) : undefined;
}

/** Insert an instance if the slug doesn't already exist. Boot seeding only —
 *  a system path with no principal, hence the deployment default workspace. */
export async function ensureInstance(data: {
  slug: InstanceSlug;
  name: string;
  description?: string;
}): Promise<void> {
  const workspaceId = await findDefaultWorkspaceId(NO_TRANSACTION);
  await db.transaction(async (tx) => {
    // A seed slug an operator deleted is not brought back while its quarantine runs.
    try {
      await assertAgentSlugUsable(tx, data.slug);
    } catch (err) {
      if (err instanceof AgentSlugQuarantinedError) return;
      throw err;
    }
    await tx
      .insert(instances)
      .values({
        slug: data.slug,
        name: data.name,
        description: data.description ?? null,
        embeddingDim: DEFAULT_EMBEDDING_DIM,
        workspaceId,
      })
      .onConflictDoNothing({ target: instances.slug });
  });
}

/** Seed the default instances. Call once at startup. */
export async function seedInstances(): Promise<void> {
  await ensureInstance({
    slug: asInstanceSlug("default"),
    name: "Default Assistant",
    description: "Default instance — professional and concise",
  });
  await ensureInstance({
    slug: asInstanceSlug("creative"),
    name: "Creative Assistant",
    description: "Example alternative instance — informal and playful",
  });
  log.info("instances", "Instances seeded (default, creative)");
}

/**
 * Return all instances (any status), ordered by name (case-insensitive). Pass
 * the caller's resolved `orgId` to restrict the list to that organization's
 * agents; omitting it returns every agent — reserved for system paths with no
 * principal (boot channel startup).
 *
 * `workspaceSlug` narrows further to one workspace of that organization. It only
 * ever narrows: the org filter is ANDed underneath, so a slug belonging to
 * another tenant matches nothing rather than reaching across.
 *
 * A workspace slug is NOT globally unique, so it is meaningless — and, without
 * the org filter beside it, cross-tenant — on its own. The overloads make that
 * unrepresentable: the unconstrained system listing takes no arguments, and a
 * `workspaceSlug` can only be supplied alongside an `orgId`. The runtime guard
 * below fails closed for a JS caller that evades the overloads.
 */
export async function listAllInstances(): Promise<Instance[]>;
export async function listAllInstances(
  orgId: string,
  workspaceSlug?: string,
): Promise<Instance[]>;
export async function listAllInstances(
  orgId?: string,
  workspaceSlug?: string,
): Promise<Instance[]> {
  if (workspaceSlug && !orgId) {
    throw new Error("listAllInstances: workspaceSlug requires an orgId");
  }
  const orgFilter = orgId ? buildOrgScopedAgentFilter(orgId, "slug") : undefined;
  const workspaceFilter = workspaceSlug
    ? sql`${instances.workspaceId} in (
        select w.id from workspaces w where w.slug = ${workspaceSlug}
      )`
    : undefined;
  return db
    .select(selectInstanceColumns())
    .from(instances)
    // Explicit rather than leaning on `and(undefined, undefined)` collapsing to
    // `undefined`: an unconstrained listing is the system-caller path, and it
    // should not depend on a library edge case to stay unconstrained.
    .where(orgFilter || workspaceFilter ? and(orgFilter, workspaceFilter) : undefined)
    .orderBy(sql`LOWER(${instances.name})`)
    .then((rows) => rows.map(toInstance));
}

/**
 * Agent slug -> owning workspace slug for every agent the scope reaches. Lets a
 * caller that only holds an agent slug (the live activity stream) address the
 * agent's own workspace.
 */
export async function listAgentWorkspaceSlugs(scope: TenantScope): Promise<Map<string, string>> {
  const rows = await db
    .select({ slug: instances.slug, workspaceSlug: workspaces.slug })
    .from(instances)
    .innerJoin(workspaces, eq(instances.workspaceId, workspaces.id))
    .where(tenantScopedAgentCondition(scope, "instances.slug"));
  return new Map(rows.map((r) => [r.slug, r.workspaceSlug]));
}

/** Create a new instance and return it. */
export async function createInstance(data: {
  slug: InstanceSlug;
  name: string;
  description?: string;
  provider?: string;
  model?: string;
  /** Caller's organization — decides the owning workspace. Never client-supplied. */
  orgId?: string;
  /**
   * The workspace the caller is addressing, from the URL they are on. Validated
   * against `orgId` before use, so a foreign slug fails rather than filing the
   * agent under another tenant. Omitted → the organization's default workspace.
   */
  workspaceSlug?: string;
}, executor: DbExecutor): Promise<Instance> {
  const rows = await executor
    .insert(instances)
    .values({
      slug: data.slug,
      name: data.name,
      description: data.description ?? null,
      provider: data.provider ?? null,
      model: data.model ?? null,
      // New instances default to 1024d; the DB default (1536) stays for legacy rows.
      embeddingDim: DEFAULT_EMBEDDING_DIM,
      // A new agent needs its API key to be reached; turning that off is a
      // deliberate, confirmed act in the panel. Channels need no seeding: none
      // exists until someone configures it, so a new agent starts with all off, Web included (no `web` row means off).
      authEnabled: true,
      // Default the embedder to match the chat provider (bedrock chat → bedrock
      // embeddings, else openai). It is independently changeable afterwards.
      embeddingProvider: embeddingProviderFor(data.provider),
      workspaceId: await resolveWorkspaceIdForPrincipal(data.orgId, executor, data.workspaceSlug),
    })
    .returning(selectInstanceColumns());
  return toInstance(rows[0]);
}

/**
 * Create an agent AND seed its configuration, atomically.
 *
 * These were four independent statements: the `instances` row, then prompts,
 * tools and skills. A crash, a pool timeout or a 500 between any two left a
 * COMMITTED agent with a partial configuration — no prompt sections, so the
 * pipeline builds a system prompt from nothing; or no `instance_tools` rows,
 * which `buildTools` reads as "exactly zero tools" by design and the agent runs
 * tool-less. Nothing repairs it: there is no reconcile job, the slug is now
 * taken, and the operator's natural retry returns 409.
 *
 * The asymmetry was the tell — `importNewInstance` does the same work plus six
 * more tables inside a single `db.transaction`, step-numbered, and
 * `recomputeInstanceTools` wraps its own diff explicitly "to avoid a momentary
 * empty state". Only the create path, which predates both, was left outside.
 */
export async function createInstanceWithDefaults(
  data: Parameters<typeof createInstance>[0],
): Promise<Instance> {
  return db.transaction(async (tx) => {
    // A slug a deleted agent freed is not given out during its quarantine.
    await assertAgentSlugUsable(tx, data.slug);
    const instance = await createInstance(data, tx);
    await seedInstancePrompts(instance.id, tx);
    await seedInstanceTools(instance.id, tx);
    await seedInstanceSkills(instance.id, tx);
    return instance;
  });
}

/** Update an instance by slug. Touches updatedAt. Returns the updated instance or undefined if not found. */
export async function updateInstance(
  slug: InstanceSlug,
  data: UpdatableInstanceFields,
): Promise<Instance | undefined> {
  // Runtime whitelist: TS types do not protect against extra keys arriving via
  // a JSON body (NestJS does not strip them), so only known columns are written.
  const patch: Partial<UpdatableInstanceFields> = {};
  for (const key of UPDATABLE_INSTANCE_KEYS) {
    if (data[key] !== undefined) {
      (patch as Record<string, unknown>)[key] = data[key];
    }
  }
  if (patch.knowledgeEnabled !== true) {
    const rows = await db
      .update(instances)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(eq(instances.slug, slug))
      .returning(selectInstanceColumns());
    return rows[0] ? toInstance(rows[0]) : undefined;
  }

  // Knowledge is being turned on. Only the off -> on transition assigns the
  // knowledge tools: re-saving an agent that already has Knowledge on must not
  // bring back a tool its author removed. Turning Knowledge off deletes
  // nothing; the supervisor hides the tools while it is off.
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({ knowledgeEnabled: instances.knowledgeEnabled })
      .from(instances)
      .where(eq(instances.slug, slug))
      .for("update");
    const rows = await tx
      .update(instances)
      .set({ ...patch, updatedAt: sql`now()` })
      .where(eq(instances.slug, slug))
      .returning(selectInstanceColumns());
    if (!rows[0]) return undefined;
    if (before && !before.knowledgeEnabled) {
      await enableToolsByName(asInstanceUuid(rows[0].id), KNOWLEDGE_DEFAULT_TOOL_NAMES, tx);
    }
    return toInstance(rows[0]);
  });
}

/** Rows per statement in `drainInstanceHistory`. */
const DRAIN_BATCH = { conversations: 500, memories: 5000, documents: 50, logs: 5000 } as const;

// Keep the keys in SQL (large agents exceed 65,535 bind parameters). Some
// records have no instance_id, so their last link goes with the conversation.
function deleteConversationBatch(slug: InstanceSlug, limit: number | null) {
  return sql`WITH batch AS (
    SELECT conversation_id FROM conversations WHERE instance_id = ${slug} LIMIT ${limit} FOR UPDATE
  ), children AS (
    UPDATE pipeline_traces SET parent_conversation_id = NULL, parent_trace_id = NULL
    WHERE parent_conversation_id IN (SELECT conversation_id FROM batch)
  ), state AS (
    DELETE FROM conversation_state WHERE scope = 'conversation' AND scope_key IN (SELECT conversation_id FROM batch)
  ), secrets AS (
    DELETE FROM principal_secrets WHERE scope = 'conversation' AND scope_key IN (SELECT conversation_id FROM batch)
  ), messages AS (
    DELETE FROM conversation_messages WHERE conversation_id IN (SELECT conversation_id FROM batch)
  )
  DELETE FROM conversations WHERE conversation_id IN (SELECT conversation_id FROM batch)`;
}

// Rollup tables carry no identifiers and stay; the narrow per-call table is keyed by conversation.
function deleteToolCallEventsBatch(agentId: InstanceUuid, limit: number | null) {
  return sql`DELETE FROM tool_call_events WHERE (message_id, call_index, called_at) IN (
    SELECT message_id, call_index, called_at FROM tool_call_events WHERE agent_id = ${agentId} LIMIT ${limit})`;
}

/**
 * Cut an agent's kept telemetry loose from the conversations it served: the rows stay for cost and
 * latency numbers, but lose the identifiers and the delivered text that point at a person, the trace's own
 * `conversation_id` included (it can carry a contact address).
 */
function detachAiLogsBatch(agentId: InstanceUuid, limit: number | null) {
  return sql`UPDATE ai_logs SET conversation_id = NULL, message_id = NULL, parent_ref = NULL
    WHERE id IN (
      SELECT id FROM ai_logs WHERE agent_id = ${agentId}
        AND (conversation_id IS NOT NULL OR message_id IS NOT NULL OR parent_ref IS NOT NULL)
      LIMIT ${limit})`;
}

function detachPipelineTracesBatch(agentId: InstanceUuid, limit: number | null) {
  return sql`UPDATE pipeline_traces SET conversation_id = NULL, message_id = NULL, parent_conversation_id = NULL, parent_trace_id = NULL,
      delivered_text = NULL, intermediate_text = NULL
    WHERE id IN (
      SELECT id FROM pipeline_traces WHERE agent_id = ${agentId}
        AND (conversation_id IS NOT NULL OR message_id IS NOT NULL OR parent_conversation_id IS NOT NULL OR parent_trace_id IS NOT NULL
          OR delivered_text IS NOT NULL OR intermediate_text IS NOT NULL)
      LIMIT ${limit})`;
}

/**
 * Remove an agent's history a batch at a time, each batch its own statement,
 * inside the transaction that deletes the agent.
 *
 * One statement per table over an agent with tens of thousands of conversations
 * could meet the pool's statement timeout, which bounds each statement: batches
 * stay under it. They run in the deletion's transaction, so a deletion that
 * fails takes none of the history with it. What arrives while this runs, the
 * statements after it remove.
 */
async function drainInstanceHistory(slug: InstanceSlug, agentId: InstanceUuid, tx: DbExecutor): Promise<void> {
  const batches = [
    sql`DELETE FROM model_exchanges WHERE id IN (
          SELECT id FROM model_exchanges WHERE agent_id = ${agentId} LIMIT ${DRAIN_BATCH.logs})`,
    detachAiLogsBatch(agentId, DRAIN_BATCH.logs),
    detachPipelineTracesBatch(agentId, DRAIN_BATCH.logs),
    deleteConversationBatch(slug, DRAIN_BATCH.conversations),
    // After the conversations: nothing can record a tool call for a conversation that is gone.
    deleteToolCallEventsBatch(agentId, DRAIN_BATCH.logs),
    sql`DELETE FROM memories WHERE id IN (
          SELECT id FROM memories WHERE instance_id = ${slug} LIMIT ${DRAIN_BATCH.memories})`,
    // knowledge_chunks cascade via their document_id FK.
    sql`DELETE FROM knowledge_documents WHERE id IN (
          SELECT id FROM knowledge_documents WHERE instance_id = ${slug} LIMIT ${DRAIN_BATCH.documents})`,
  ];
  for (const batch of batches) {
    while (((await tx.execute(batch)) as unknown as { count: number }).count > 0) {
      // Until a batch finds nothing left.
    }
  }
}

/**
 * Delete an instance by slug. Returns true if a row was deleted.
 *
 * Runs in a transaction: the slug's lock, then `deleteInstanceRows`.
 */
export async function deleteInstance(slug: InstanceSlug): Promise<boolean> {
  await flushBufferedInsertQueues();
  return db.transaction(async (tx) => {
    // The slug's lock first: a create of the same slug waits for this delete,
    // then finds the slug quarantined.
    await lockAgentSlugForDelete(tx, slug);
    return (await deleteInstanceRows(tx, slug)) !== null;
  });
}

/**
 * Delete one agent's rows inside the caller's transaction, which must already hold the slug's
 * delete lock (`lockAgentSlugForDelete`). Returns the deleted agent's id, or null when there was none. Steps registered
 * through `registerAgentDeletionStep` run in it, before and after the history drain.
 *
 * Operational/PII data is keyed by the instance SLUG in
 * `text` columns with no FK to `instances`, so the DB cascade never reaches it —
 * it must be deleted explicitly here. Config/lifecycle tables (secrets, channels,
 * prompts, tools, skills, room, webhooks) use a `uuid` FK with ON DELETE CASCADE
 * and are cleaned up automatically by the final `DELETE FROM instances`.
 *
 * Audit/telemetry (`tool_audit_logs`, `hook_executions`, `pipeline_traces`, `ai_logs`) is
 * INTENTIONALLY PRESERVED as a historical record; retention ages it out. `ai_logs` and
 * `pipeline_traces` are kept for their numbers but lose the identifiers and delivered text
 * that point at a conversation or a person.
 */
export async function deleteInstanceRows(tx: DbTransaction, slug: InstanceSlug): Promise<InstanceUuid | null> {
  const [agent] = await tx.select({ id: instances.id }).from(instances).where(eq(instances.slug, slug));
  if (!agent) return null;
  const agentId = asInstanceUuid(agent.id);
  await runAgentDeletionSteps("beforeHistory", tx, { slug, agentId });
  await drainInstanceHistory(slug, agentId, tx);
  // LIMIT NULL takes all remaining conversations, including any opened during the drain.
  await tx.execute(deleteConversationBatch(slug, null));
  await tx.execute(deleteToolCallEventsBatch(agentId, null));
  await tx.execute(detachAiLogsBatch(agentId, null));
  await tx.execute(detachPipelineTracesBatch(agentId, null));
  await tx.delete(modelExchanges).where(eq(modelExchanges.agentId, agentId));
  // The identity outlives the agent (soft-deleted), so the cascade never fires: its blobs go here.
  await tx.delete(modelExchangeBlobs).where(eq(modelExchangeBlobs.agentId, agentId));
  await tx.delete(a2aTasks).where(eq(a2aTasks.slug, slug));
  await tx.delete(activeTriggers).where(sql`starts_with(${activeTriggers.contactKey}, ${slug + ":"})`);
  // OAuth tools use the slug, MCP authorizations the UUID.
  await tx.delete(oauthStates).where(sql`${oauthStates.instanceId} IN (
    ${slug}, ${agentId})`);
  await tx.delete(memories).where(eq(memories.instanceId, slug));
  // knowledge_chunks cascade via their document_id FK.
  await tx.delete(knowledgeDocuments).where(eq(knowledgeDocuments.instanceId, slug));
  // scheduled_task_runs cascade via their task_id FK.
  await tx.delete(scheduledTasks).where(eq(scheduledTasks.instanceId, slug));
  // conversation_state is slug-keyed operational/PII data — drop it too.
  await tx.delete(conversationState).where(eq(conversationState.instanceId, slug));
  // principal_secrets (encrypted OAuth tokens) are slug-keyed too.
  await tx.delete(principalSecrets).where(eq(principalSecrets.instanceId, slug));
  await runAgentDeletionSteps("afterHistory", tx, { slug, agentId });

  const result = await tx.delete(instances).where(eq(instances.id, agentId)).returning({ id: instances.id });
  if (!result[0]) return null;
  await quarantineAgentSlug(tx, slug, result[0].id);
  return agentId;
}
