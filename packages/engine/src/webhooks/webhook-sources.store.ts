// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../database/client.js";
import { eventSources, eventDefinitions } from "./webhooks.schema.js";
import { encrypt, decrypt, generateToken } from "../crypto/index.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { asInstanceUuid, type InstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";

const webhookLog = createLogger();

export interface EventSource {
  id: string;
  instanceId: InstanceUuid;
  name: string;
  sourceType: string;
  config: Record<string, unknown>;
  enabled: boolean;
  webhookToken: string;
  createdAt: Date | null;
}

export interface EventDefinition {
  id: string;
  eventSourceId: string;
  name: string;
  matchingPrompt: string;
  interpretationPrompt: string;
  action: string;
  contextPrompt: string | null;
  outboundChannel: string | null;
  outboundTarget: string | null;
  enabled: boolean;
}

export const eventSourceConfigSchemas: Record<string, z.ZodType> = {
  hubspot: z.object({
    clientSecret: z.string().min(1),
  }),
};

function generateWebhookToken(): string {
  return generateToken(32);
}

export async function listEventSources(slug: InstanceSlug): Promise<EventSource[]> {
  const instanceId = await resolveInstanceId(slug);
  if (!instanceId) return [];

  const rows = await db
    .select()
    .from(eventSources)
    .where(eq(eventSources.instanceId, instanceId));

  return rows.map((r) => {
    try {
      return { ...r, instanceId: asInstanceUuid(r.instanceId), config: JSON.parse(decrypt(r.config)) as Record<string, unknown> };
    } catch {
      webhookLog.warn("WebhookSources", `failed to decrypt config for source ${r.id}, using empty config`);
      return { ...r, instanceId: asInstanceUuid(r.instanceId), config: {} as Record<string, unknown> };
    }
  });
}

export interface EventSourceWithDefinitions extends EventSource {
  definitions: EventDefinition[];
}

export async function listEventSourcesWithDefinitions(slug: InstanceSlug): Promise<EventSourceWithDefinitions[]> {
  const sources = await listEventSources(slug);
  if (sources.length === 0) return [];

  const sourceIds = sources.map((s) => s.id);
  const allDefs = await db
    .select()
    .from(eventDefinitions)
    .where(inArray(eventDefinitions.eventSourceId, sourceIds));

  const defsBySource = new Map<string, EventDefinition[]>();
  for (const def of allDefs) {
    const list = defsBySource.get(def.eventSourceId) ?? [];
    list.push(def as EventDefinition);
    defsBySource.set(def.eventSourceId, list);
  }

  return sources.map((s) => ({
    ...s,
    definitions: defsBySource.get(s.id) ?? [],
  }));
}

export async function createEventSource(
  instanceId: InstanceUuid,
  data: { name: string; sourceType: string; config: Record<string, unknown>; enabled?: boolean },
): Promise<{ id: string; webhookToken: string }> {
  const schema = eventSourceConfigSchemas[data.sourceType];
  if (schema) schema.parse(data.config);

  const webhookToken = generateWebhookToken();
  const encryptedConfig = encrypt(JSON.stringify(data.config));

  const rows = await db
    .insert(eventSources)
    .values({
      instanceId,
      name: data.name,
      sourceType: data.sourceType,
      config: encryptedConfig,
      enabled: data.enabled ?? true,
      webhookToken,
    })
    .returning({ id: eventSources.id, webhookToken: eventSources.webhookToken });

  return rows[0];
}

export async function updateEventSource(
  id: string,
  instanceId: InstanceUuid,
  data: { name?: string; config?: Record<string, unknown>; enabled?: boolean },
): Promise<boolean> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) set.name = data.name;
  if (data.enabled !== undefined) set.enabled = data.enabled;
  if (data.config !== undefined) {
    const rows = await db
      .select({
        sourceType: eventSources.sourceType,
        config: eventSources.config,
      })
      .from(eventSources)
      .where(and(eq(eventSources.id, id), eq(eventSources.instanceId, instanceId)))
      .limit(1);

    const current = rows[0];
    if (!current) return false;
    let existingConfig: Record<string, unknown> = {};
    try {
      existingConfig = JSON.parse(decrypt(current.config)) as Record<string, unknown>;
    } catch {
      webhookLog.warn("WebhookSources", `failed to decrypt config for source ${id}, preserving only incoming keys`);
    }

    const mergedConfig = { ...existingConfig, ...data.config };
    const schema = eventSourceConfigSchemas[current.sourceType];
    if (schema) schema.parse(mergedConfig);
    set.config = encrypt(JSON.stringify(mergedConfig));
  }

  const updated = await db.update(eventSources).set(set)
    .where(and(eq(eventSources.id, id), eq(eventSources.instanceId, instanceId)))
    .returning({ id: eventSources.id });
  return updated.length > 0;
}

export async function deleteEventSource(id: string, instanceId: InstanceUuid): Promise<boolean> {
  const deleted = await db.delete(eventSources)
    .where(and(eq(eventSources.id, id), eq(eventSources.instanceId, instanceId)))
    .returning({ id: eventSources.id });
  return deleted.length > 0;
}

export async function rotateWebhookToken(id: string, instanceId: InstanceUuid): Promise<string | null> {
  const newToken = generateWebhookToken();
  const updated = await db.update(eventSources).set({ webhookToken: newToken, updatedAt: new Date() })
    .where(and(eq(eventSources.id, id), eq(eventSources.instanceId, instanceId)))
    .returning({ webhookToken: eventSources.webhookToken });
  return updated[0]?.webhookToken ?? null;
}

/**
 * The current webhook token for one source, scoped to its owning instance so
 * a caller can never reveal a token belonging to another instance by id
 * alone. Returns `null` when the source does not exist or does not belong to
 * this instance — the controller maps that to a 404, same shape as every
 * other id-scoped lookup here.
 */
export async function getEventSourceWebhookToken(id: string, instanceId: InstanceUuid): Promise<string | null> {
  const rows = await db
    .select({ webhookToken: eventSources.webhookToken })
    .from(eventSources)
    .where(and(eq(eventSources.id, id), eq(eventSources.instanceId, instanceId)))
    .limit(1);
  return rows[0]?.webhookToken ?? null;
}

export async function findByWebhookToken(
  token: string,
): Promise<{ source: EventSource; instanceId: InstanceUuid; configReadable: boolean } | null> {
  const rows = await db
    .select()
    .from(eventSources)
    .where(eq(eventSources.webhookToken, token))
    .limit(1);

  if (!rows[0]) return null;

  let config: Record<string, unknown> = {};
  // `configReadable` lets the ingest handler fail closed: an undecryptable
  // config means we can't tell whether the source requires auth, so it must
  // not be treated as an open source (which would bypass the auth gate).
  let configReadable = true;
  try {
    config = JSON.parse(decrypt(rows[0].config)) as Record<string, unknown>;
  } catch {
    configReadable = false;
    webhookLog.warn("WebhookSources", `failed to decrypt config for token ${token.slice(0, 8)}...`);
  }
  const rowInstanceId = asInstanceUuid(rows[0].instanceId);
  return { source: { ...rows[0], config, instanceId: rowInstanceId }, instanceId: rowInstanceId, configReadable };
}

async function verifyEventSourceOwnership(eventSourceId: string, instanceId: InstanceUuid): Promise<boolean> {
  const rows = await db
    .select({ id: eventSources.id })
    .from(eventSources)
    .where(and(eq(eventSources.id, eventSourceId), eq(eventSources.instanceId, instanceId)))
    .limit(1);
  return rows.length > 0;
}

export async function listDefinitions(eventSourceId: string, instanceId: InstanceUuid): Promise<EventDefinition[]> {
  if (!(await verifyEventSourceOwnership(eventSourceId, instanceId))) return [];

  const rows = await db
    .select()
    .from(eventDefinitions)
    .where(eq(eventDefinitions.eventSourceId, eventSourceId));
  return rows as EventDefinition[];
}

/**
 * One event source of an agent with its enabled definitions, in one read: what
 * the webhook ingress serves once the token has named the source. Null when the
 * source is not the agent's.
 */
export async function getEventSourceConfig(
  instanceId: InstanceUuid,
  eventSourceId: string,
): Promise<{ name: string; sourceType: string; enabled: boolean; definitions: EventDefinition[] } | null> {
  const rows = await db
    .select({ source: eventSources, definition: eventDefinitions })
    .from(eventSources)
    .leftJoin(
      eventDefinitions,
      and(eq(eventDefinitions.eventSourceId, eventSources.id), eq(eventDefinitions.enabled, true)),
    )
    .where(and(eq(eventSources.id, eventSourceId), eq(eventSources.instanceId, instanceId)));
  if (!rows[0]) return null;
  const { name, sourceType, enabled } = rows[0].source;
  const definitions = rows.flatMap((r) => (r.definition ? [r.definition as EventDefinition] : []));
  return { name, sourceType, enabled, definitions };
}

/** The agent's event definitions among `ids`, with their source's type: what a Room cycle interprets. */
export async function getDefinitionsWithSourceType(
  instanceId: InstanceUuid,
  ids: string[],
): Promise<Array<{ id: string; name: string; interpretationPrompt: string; sourceType: string }>> {
  if (ids.length === 0) return [];
  return db
    .select({
      id: eventDefinitions.id,
      name: eventDefinitions.name,
      interpretationPrompt: eventDefinitions.interpretationPrompt,
      sourceType: eventSources.sourceType,
    })
    .from(eventDefinitions)
    .innerJoin(eventSources, eq(eventDefinitions.eventSourceId, eventSources.id))
    .where(and(inArray(eventDefinitions.id, ids), eq(eventSources.instanceId, instanceId)));
}

export interface CreateDefinitionData {
  name: string;
  matchingPrompt: string;
  interpretationPrompt: string;
  action?: string;
  contextPrompt?: string;
  outboundChannel?: string;
  outboundTarget?: string;
  enabled?: boolean;
}

export async function createDefinition(
  eventSourceId: string,
  instanceId: InstanceUuid,
  data: CreateDefinitionData,
): Promise<{ id: string }> {
  if (!(await verifyEventSourceOwnership(eventSourceId, instanceId))) {
    throw new Error("Event source not found or does not belong to this instance");
  }

  const rows = await db
    .insert(eventDefinitions)
    .values({
      eventSourceId,
      name: data.name,
      matchingPrompt: data.matchingPrompt,
      interpretationPrompt: data.interpretationPrompt,
      action: data.action ?? "backlog",
      contextPrompt: data.contextPrompt ?? null,
      outboundChannel: data.outboundChannel ?? null,
      outboundTarget: data.outboundTarget ?? null,
      enabled: data.enabled ?? true,
    })
    .returning({ id: eventDefinitions.id });

  return rows[0];
}

export interface UpdateDefinitionData {
  name?: string;
  matchingPrompt?: string;
  interpretationPrompt?: string;
  action?: string;
  contextPrompt?: string | null;
  outboundChannel?: string | null;
  outboundTarget?: string | null;
  enabled?: boolean;
}

export async function updateDefinition(
  id: string,
  eventSourceId: string,
  instanceId: InstanceUuid,
  data: UpdateDefinitionData,
): Promise<void> {
  if (!(await verifyEventSourceOwnership(eventSourceId, instanceId))) return;

  // updateDefinitionSchema deliberately allows a patch to touch only one of
  // outboundChannel/outboundTarget, deferring coherence to the row as it will
  // exist after the merge. Fetch-merge-validate that merged state here, before
  // writing: a raw partial `set()` could otherwise persist e.g. a channel with
  // no target, which the webhook engine then silently refuses to fire on
  // forever (webhook-engine.ts), with no error ever surfaced to this caller.
  if (data.outboundChannel !== undefined || data.outboundTarget !== undefined) {
    const rows = await db
      .select({ outboundChannel: eventDefinitions.outboundChannel, outboundTarget: eventDefinitions.outboundTarget })
      .from(eventDefinitions)
      .where(and(eq(eventDefinitions.id, id), eq(eventDefinitions.eventSourceId, eventSourceId)))
      .limit(1);
    const current = rows[0];
    if (!current) return;

    const mergedChannel = data.outboundChannel !== undefined ? data.outboundChannel : current.outboundChannel;
    const mergedTarget = data.outboundTarget !== undefined ? data.outboundTarget : current.outboundTarget;
    if (!!mergedChannel !== !!mergedTarget) {
      throw new Error("outboundChannel and outboundTarget must both be set or both be empty after this update");
    }
  }

  await db.update(eventDefinitions).set({ ...data, updatedAt: new Date() }).where(and(eq(eventDefinitions.id, id), eq(eventDefinitions.eventSourceId, eventSourceId)));
}

export async function deleteDefinition(id: string, eventSourceId: string, instanceId: InstanceUuid): Promise<void> {
  if (!(await verifyEventSourceOwnership(eventSourceId, instanceId))) return;

  await db.delete(eventDefinitions).where(and(eq(eventDefinitions.id, id), eq(eventDefinitions.eventSourceId, eventSourceId)));
}
