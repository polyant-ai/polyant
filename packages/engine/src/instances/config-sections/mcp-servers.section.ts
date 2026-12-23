// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { instanceMcpServers } from "../mcp-servers.schema.js";
import { usesSharedAccount, type McpAuthMode, type McpServerConfig } from "../mcp-servers.store.js";
import {
  importMcpServers,
  mcpAuthModeWarning,
  mcpUrlWarning,
  pickMcpAllowList,
  validateMcpServerConfig,
} from "../mcp-servers.import.js";
import { mergeMaskedMcpSecrets } from "../../server/instances/mcp-config-mask.js";
import { decrypt, encrypt } from "../../crypto/index.js";
import { stripMcpSecrets } from "../mcp-secrets.js";
import { exportMcpServerSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { ImportWarning } from "../import.types.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportMcpServerSchema);
type McpServers = z.infer<typeof schema>;

function decryptConfig(encrypted: string): Record<string, unknown> {
  if (!encrypted || !encrypted.includes(":")) return {};
  try {
    return JSON.parse(decrypt(encrypted)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The agent's MCP servers and their non-secret settings. Natural key: the
 * server's slug.
 *
 * Tokens and client secrets never leave the deployment. Applying the section
 * to a server the agent already has keeps its stored secrets while the server
 * stays at the same origin with the same auth mode, and keeps its connected
 * shared account while the address is unchanged, as an edit in the panel does.
 * A server whose remaining configuration cannot run is written disabled.
 */
export const mcpServersSection: AgentConfigSection<McpServers> = {
  name: "mcpServers",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx.select().from(instanceMcpServers).where(eq(instanceMcpServers.instanceId, agent.id));
    return rows
      .map((r) => ({
        slug: r.slug,
        name: r.name,
        url: r.url,
        authMode: r.authMode,
        enabled: r.enabled,
        config: stripMcpSecrets(r.authMode as McpAuthMode, decryptConfig(r.config)),
      }))
      .sort((a, b) => byCodeUnit(a.slug, b.slug));
  },

  async apply(agent, data, tx) {
    const current = await tx.select().from(instanceMcpServers).where(eq(instanceMcpServers.instanceId, agent.id));
    const wanted = new Set(data.map((s) => s.slug));
    const stale = current.filter((row) => !wanted.has(row.slug)).map((row) => row.id);
    if (stale.length > 0) {
      await tx.delete(instanceMcpServers).where(and(eq(instanceMcpServers.instanceId, agent.id), inArray(instanceMcpServers.id, stale)));
    }

    const existing = new Map(current.map((row) => [row.slug, row]));
    const warnings: ImportWarning[] = [];
    const added: McpServers = [];
    for (const server of data) {
      const row = existing.get(server.slug);
      if (!row) {
        added.push(server);
        continue;
      }
      const invalid = mcpAuthModeWarning(server) ?? mcpUrlWarning(server);
      if (invalid) {
        warnings.push(invalid);
        continue;
      }
      const authMode = server.authMode as McpAuthMode;
      const bundled = server.config ?? {};
      // A stored secret is sent only to the origin, and in the mode, it was entered for.
      const keepSecrets = row.authMode === authMode && originOf(row.url) !== null && originOf(row.url) === originOf(server.url);
      const incoming = keepSecrets ? mergeMaskedMcpSecrets(authMode, bundled, decryptConfig(row.config)) : bundled;
      const validated = validateMcpServerConfig(authMode, incoming);
      const keepShared =
        validated !== null && usesSharedAccount(authMode, validated as McpServerConfig)
          ? sql`${instanceMcpServers.url} = ${server.url}`
          : sql`false`;
      await tx
        .update(instanceMcpServers)
        .set({
          name: server.name,
          url: server.url,
          authMode,
          enabled: server.enabled && validated !== null,
          config: encrypt(JSON.stringify(validated ?? pickMcpAllowList(bundled))),
          sharedTokens: sql`case when ${keepShared} then ${instanceMcpServers.sharedTokens} end`,
          sharedConnectedAt: sql`case when ${keepShared} then ${instanceMcpServers.sharedConnectedAt} end`,
          sharedConnectedBy: sql`case when ${keepShared} then ${instanceMcpServers.sharedConnectedBy} end`,
          updatedAt: new Date(),
        })
        .where(eq(instanceMcpServers.id, row.id));
      if (server.enabled && validated === null) {
        warnings.push({
          type: "mcp_server_credentials",
          message: `MCP server "${server.slug}" imported disabled — configure credentials to enable`,
        });
      }
    }
    warnings.push(...(await importMcpServers(tx, agent.id, added)));
    return warnings;
  },

  diff(before, after) {
    return diffKeyed(before, after, (s) => s.slug);
  },
};
