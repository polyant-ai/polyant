// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpAuthMode } from "./mcp-servers.store.js";
import { MCP_SECRET_PATHS, MCP_SECRET_SUBTREES } from "../server/instances/mcp-config-mask.js";

// stripSensitiveKeys (channel-config-sanitize.ts) is FLAT (top-level key-name matching) — MCP
// secrets are NESTED (config.auth.token, config.staticClient.clientSecret,
// config.dcrClient.client_secret), so a flat strip would miss them entirely.
// The leaf paths themselves come from the SAME MCP_SECRET_PATHS const that
// server/instances/mcp-config-mask.ts uses to MASK those fields for API
// responses — a single source of truth, so a future secret field added to
// one and missed in the other can't silently leak. Here we DELETE the field
// (rather than mask it) — a bundle must never carry a token/secret at rest.
// authServerInfo is left untouched — it only carries the authorization
// server's public URLs.
function deleteAtPath(obj: Record<string, unknown>, path: string[]): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const next = cur[path[i]];
    if (typeof next !== "object" || next === null) return;
    cur = next as Record<string, unknown>;
  }
  delete cur[path[path.length - 1]];
}

export function stripMcpSecrets(authMode: McpAuthMode, config: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(config);
  for (const path of MCP_SECRET_PATHS[authMode]) {
    deleteAtPath(copy, path);
  }
  // Credential-bearing SUBTREES (today: `dcrClient`) are dropped ENTIRELY — a
  // DCR registration response also carries a registration_access_token and a
  // registration_client_uri, so no leaf list can be complete. The subtree list
  // is shared with the response mask (which redacts every leaf of the same
  // subtrees) so the two can never drift; an export has no use for a DCR
  // client anyway — a fresh connect flow re-registers it.
  for (const path of MCP_SECRET_SUBTREES[authMode]) {
    deleteAtPath(copy, path);
  }
  return copy;
}
