// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, type DbExecutor } from "../database/client.js";
import { preparedRead } from "../database/prepared-read.js";
import { instanceMcpServers } from "./mcp-servers.schema.js";
import { encrypt, decrypt } from "../crypto/index.js";
import { isSafeMcpUrl } from "../agents/tools/mcp/mcp-url-guard.js";
import { type InstanceUuid } from "./identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { sharedMcpRefreshClaimKey, underRefreshClaim } from "../server/oauth/refresh-claim.js";

const log = createLogger();

/**
 * `none` is a real mode, not the absence of one: plenty of MCP servers are public
 * or sit behind network isolation and want no credential at all. Making it
 * explicit means the panel never asks for a token it will not use, and the
 * config schema can REFUSE one — an unused secret stored at rest is a liability,
 * not a convenience.
 */
export const MCP_AUTH_MODES = ["none", "static", "oauth"] as const;
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number];

// No credential to carry. `allowList` still applies — which tools an agent may
// call is a separate question from how it authenticates. `.strict()` so a token
// sent by mistake is a 400 rather than a secret silently persisted.
const noneConfigSchema = z.object({
  allowList: z.array(z.string()).optional(),
}).strict();

const staticConfigSchema = z.object({
  auth: z.union([
    z.object({ type: z.literal("bearer"), token: z.string().min(1) }),
    z.object({ type: z.literal("header"), headerName: z.string().min(1), token: z.string().min(1) }),
  ]),
  allowList: z.array(z.string()).optional(),
});

/**
 * An endpoint the OAuth flow will REQUEST. `server.url` gets the SSRF guard, so
 * these have to as well: they steer the very same client, and a config field is
 * written once and read on every turn. The check is literal-only (no DNS) —
 * `assertSafeMcpUrlResolved` is the connection path's job.
 */
const safeOAuthEndpoint = z
  .string()
  .refine(isSafeMcpUrl, "must be an http(s) URL that is not a private, loopback or metadata host");

/**
 * The DCR (RFC 7591) registration response, written back by the SDK through
 * `saveClientInformation`. Spelled out rather than `z.record(z.string(), z.unknown())`: an
 * open record made the schema a pass-through, so an import bundle could seed a
 * fabricated `dcrClient` — which `clientInformation()` PREFERS over
 * `staticClient` — and point its three endpoint fields anywhere. Unknown keys
 * are stripped (zod's default), which is what the comment in
 * `mcp-servers.import.ts` promises.
 */
const dcrClientSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  client_id_issued_at: z.number().optional(),
  client_secret_expires_at: z.number().optional(),
  issuer: safeOAuthEndpoint.optional(),
  authorization_server: safeOAuthEndpoint.optional(),
  token_endpoint: safeOAuthEndpoint.optional(),
});

/** The authorization-server metadata the SDK caches through `saveAuthorizationServerInformation`. */
const authServerInfoSchema = z.object({
  // `issuer` is an identifier, not something we request — validated as a
  // non-empty string, not as a reachable endpoint.
  issuer: z.string().min(1).optional(),
  authorizationServerUrl: safeOAuthEndpoint,
  tokenEndpoint: safeOAuthEndpoint,
});

/**
 * Which account an oauth server acts as. `conversation` (the default, and what
 * an absent value means) asks whoever is chatting to authorize, and keeps the
 * token for that conversation only. `shared` uses the one account an admin
 * connected from the panel, for every conversation of the agent.
 */
export const MCP_OAUTH_ACCOUNTS = ["conversation", "shared"] as const;
export type McpOAuthAccount = (typeof MCP_OAUTH_ACCOUNTS)[number];

const oauthConfigSchema = z.object({
  account: z.enum(MCP_OAUTH_ACCOUNTS).optional(),
  scopes: z.array(z.string()).optional(),
  staticClient: z
    .object({
      clientId: z.string().min(1),
      clientSecret: z.string().optional(),
      // The authorization server this client was registered with, as its
      // metadata names it. The SDK sends a client secret only to that issuer,
      // so a client with a secret cannot connect without it until a first
      // connection has stored the server's information (`authServerInfo`).
      issuer: z.string().min(1).optional(),
    })
    .optional(),
  dcrClient: dcrClientSchema.optional(),
  authServerInfo: authServerInfoSchema.optional(),
  allowList: z.array(z.string()).optional(),
});

export type McpServerConfig =
  | z.infer<typeof noneConfigSchema>
  | z.infer<typeof staticConfigSchema>
  | z.infer<typeof oauthConfigSchema>;

/** Validate a config blob against its auth mode; throws ZodError on mismatch. */
export function mcpServerConfigSchema(authMode: McpAuthMode, config: unknown): McpServerConfig {
  if (authMode === "none") return noneConfigSchema.parse(config);
  if (authMode === "static") return staticConfigSchema.parse(config);
  return oauthConfigSchema.parse(config);
}

export interface McpServerRecord {
  id: string;
  slug: string;
  name: string;
  url: string;
  authMode: McpAuthMode;
  enabled: boolean;
  config: McpServerConfig;
  /**
   * When an admin connected the shared account, and who. Null while nothing is
   * connected. The tokens themselves never leave the store through a record.
   */
  sharedAccount: { connectedAt: string; connectedBy: string | null } | null;
}

/** Whether `config` asks for the shared account. Only an oauth config can. */
export function usesSharedAccount(authMode: McpAuthMode, config: McpServerConfig): boolean {
  return authMode === "oauth" && (config as { account?: McpOAuthAccount }).account === "shared";
}

function decryptConfig(encrypted: string): Record<string, unknown> {
  if (!encrypted || !encrypted.includes(":")) return {};
  try {
    return JSON.parse(decrypt(encrypted)) as Record<string, unknown>;
  } catch (err) {
    log.error("mcp-servers", "Failed to decrypt config", err);
    return {};
  }
}

function toRecord(row: typeof instanceMcpServers.$inferSelect): McpServerRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    authMode: row.authMode as McpAuthMode,
    enabled: row.enabled,
    config: decryptConfig(row.config) as McpServerConfig,
    sharedAccount:
      row.sharedTokens && row.sharedConnectedAt
        ? { connectedAt: row.sharedConnectedAt.toISOString(), connectedBy: row.sharedConnectedBy }
        : null,
  };
}

export interface SetMcpServerInput {
  slug: string;
  name: string;
  url: string;
  authMode: McpAuthMode;
  enabled: boolean;
  config: Record<string, unknown>;
}

export async function setMcpServer(instanceId: InstanceUuid, input: SetMcpServerInput): Promise<void> {
  const validated = mcpServerConfigSchema(input.authMode, input.config); // strips unknown keys before persisting
  const encryptedConfig = encrypt(JSON.stringify(validated));
  // A connected shared account survives an edit only while the server still
  // asks for it at the same address: tokens issued for one server are never
  // presented to another, and a server that stopped using them keeps none.
  const keepShared = usesSharedAccount(input.authMode, validated)
    ? sql`${instanceMcpServers.url} = ${input.url}`
    : sql`false`;
  await db
    .insert(instanceMcpServers)
    .values({ instanceId, slug: input.slug, name: input.name, url: input.url, authMode: input.authMode, enabled: input.enabled, config: encryptedConfig })
    .onConflictDoUpdate({
      target: [instanceMcpServers.instanceId, instanceMcpServers.slug],
      set: {
        name: input.name,
        url: input.url,
        authMode: input.authMode,
        enabled: input.enabled,
        config: encryptedConfig,
        sharedTokens: sql`case when ${keepShared} then ${instanceMcpServers.sharedTokens} end`,
        sharedConnectedAt: sql`case when ${keepShared} then ${instanceMcpServers.sharedConnectedAt} end`,
        sharedConnectedBy: sql`case when ${keepShared} then ${instanceMcpServers.sharedConnectedBy} end`,
        updatedAt: new Date(),
      },
    });
}

export async function getMcpServer(instanceId: InstanceUuid, slug: string): Promise<McpServerRecord | null> {
  const rows = await db.select().from(instanceMcpServers).where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
  return rows[0] ? toRecord(rows[0]) : null;
}

export async function listMcpServers(instanceId: InstanceUuid): Promise<McpServerRecord[]> {
  const rows = await db.select().from(instanceMcpServers).where(eq(instanceMcpServers.instanceId, instanceId));
  return rows.map(toRecord);
}

// Ordered: the servers' order is the order of the MCP tools in every request, and
// the tools open the prompt-cache prefix. Without ORDER BY Postgres returns rows in
// physical order, which changes whenever a row is updated (health checks, edits),
// so the tool list reshuffled between requests and every cached prefix was lost.
const enabledMcpServersQuery = preparedRead("enabled_mcp_servers", () =>
  db
    .select()
    .from(instanceMcpServers)
    .where(and(eq(instanceMcpServers.instanceId, sql.placeholder("instanceId")), eq(instanceMcpServers.enabled, true)))
    .orderBy(instanceMcpServers.slug));

export async function listEnabledMcpServers(instanceId: InstanceUuid): Promise<McpServerRecord[]> {
  const rows = await enabledMcpServersQuery().execute({ instanceId });
  return rows.map(toRecord);
}

export async function deleteMcpServer(instanceId: InstanceUuid, slug: string): Promise<void> {
  await db.delete(instanceMcpServers).where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
}

/** Read-modify-write of the encrypted config (used to persist DCR client info). */
export async function mergeMcpServerConfig(instanceId: InstanceUuid, slug: string, patch: Record<string, unknown>): Promise<void> {
  const current = await getMcpServer(instanceId, slug);
  if (!current) return;
  const merged = mcpServerConfigSchema(current.authMode, { ...(current.config as Record<string, unknown>), ...patch });
  await db
    .update(instanceMcpServers)
    .set({ config: encrypt(JSON.stringify(merged)), updatedAt: new Date() })
    .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
}

/** The shared account's OAuth tokens, decrypted, or null when none is connected. */
export async function getMcpSharedTokens(instanceId: InstanceUuid, slug: string): Promise<string | null> {
  return (await getStoredMcpSharedTokens(instanceId, slug))?.tokens ?? null;
}

/** The shared account's tokens decrypted, with the ciphertext a refresh's save is checked against. */
export async function getStoredMcpSharedTokens(
  instanceId: InstanceUuid,
  slug: string,
): Promise<{ tokens: string; cipher: string } | null> {
  const [row] = await db
    .select({ tokens: instanceMcpServers.sharedTokens })
    .from(instanceMcpServers)
    .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
  return row?.tokens ? { tokens: decrypt(row.tokens), cipher: row.tokens } : null;
}

/**
 * Store the shared account's tokens. `connectedBy` is set when an admin
 * completes a connection, and omitted on a refresh, which keeps who connected
 * and when. A pooled connection reads its tokens through the provider on every
 * request, so a refresh reaches it without a reconnect.
 */
export async function saveMcpSharedTokens(
  instanceId: InstanceUuid,
  slug: string,
  tokens: string,
  connected?: { by: string | null },
): Promise<void> {
  await db
    .update(instanceMcpServers)
    .set({
      sharedTokens: encrypt(tokens),
      ...(connected ? { sharedConnectedAt: new Date(), sharedConnectedBy: connected.by } : {}),
    })
    .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
}

/**
 * Replace the shared account's tokens on a refresh, in the caller's transaction,
 * only while the stored ciphertext is still `cipher`, the tokens the refresh
 * started from: a reconnection or a disconnect that lands while the refresh
 * waits on the provider stays. Returns whether it wrote.
 */
export async function replaceMcpSharedTokens(
  instanceId: InstanceUuid,
  slug: string,
  cipher: string,
  tokens: string,
  executor: DbExecutor,
): Promise<boolean> {
  const rows = await executor
    .update(instanceMcpServers)
    .set({ sharedTokens: encrypt(tokens) })
    .where(
      and(
        eq(instanceMcpServers.instanceId, instanceId),
        eq(instanceMcpServers.slug, slug),
        eq(instanceMcpServers.sharedTokens, cipher),
      ),
    )
    .returning({ id: instanceMcpServers.id });
  return rows.length > 0;
}

/**
 * Forget the shared account. Returns whether one was connected.
 *
 * With `ifTokens` (the SDK's invalidation after a refused refresh), only while
 * the stored tokens are still those: a refresh the provider refused must not
 * erase the tokens a concurrent refresh, on this node or another, saved in the
 * meantime. The check and the clear run in one transaction holding the
 * account's refresh claim row locked, so no refresh starts on the account in
 * between, however long the clear waits; while another refresh holds it
 * (it may be renewing these very tokens with corrected client credentials) the
 * account is left to that refresh. Without `ifTokens` (an admin's disconnect) it
 * clears at once, and a refresh still waiting on the provider then finds the
 * account forgotten and saves nothing.
 */
export async function clearMcpSharedTokens(
  instanceId: InstanceUuid,
  slug: string,
  ifTokens?: { access_token: string; refresh_token?: string },
): Promise<boolean> {
  if (!ifTokens) return clearShared(instanceId, slug);
  const cleared = await underRefreshClaim(sharedMcpRefreshClaimKey(instanceId, slug), async (tx) => {
    const [row] = await tx
      .select({ tokens: instanceMcpServers.sharedTokens })
      .from(instanceMcpServers)
      .where(and(eq(instanceMcpServers.instanceId, instanceId), eq(instanceMcpServers.slug, slug)));
    if (!row?.tokens) return false;
    const stored = JSON.parse(decrypt(row.tokens)) as { access_token?: string; refresh_token?: string };
    if (stored.access_token !== ifTokens.access_token || stored.refresh_token !== ifTokens.refresh_token) return false;
    return clearShared(instanceId, slug, row.tokens, tx);
  });
  return cleared ?? false;
}

/** Clear the shared account; with `cipher`, only while it still stores that ciphertext. */
async function clearShared(instanceId: InstanceUuid, slug: string, cipher?: string, executor: DbExecutor = db): Promise<boolean> {
  const cleared = await executor
    .update(instanceMcpServers)
    .set({ sharedTokens: null, sharedConnectedAt: null, sharedConnectedBy: null })
    .where(
      and(
        eq(instanceMcpServers.instanceId, instanceId),
        eq(instanceMcpServers.slug, slug),
        cipher === undefined
          ? sql`${instanceMcpServers.sharedTokens} is not null`
          : eq(instanceMcpServers.sharedTokens, cipher),
      ),
    )
    .returning({ id: instanceMcpServers.id });
  return cleared.length > 0;
}
