// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpAuthMode } from "../../instances/mcp-servers.store.js";
import { isMaskedPlaceholder, maskSecret } from "./secret-mask.js";
import { hasHiddenUrlPart, maskMcpUrl } from "../../instances/mcp-url-credentials.js";


// Nested paths to the secret field, per authMode (shapes defined in
// instances/mcp-servers.store.ts): static nests the token under `auth`
// (both the bearer and header variants share `auth.token`); oauth's LEAF
// secret is the admin-entered `staticClient.clientSecret` — the server-issued
// DCR registration is handled as a whole subtree instead (see
// MCP_SECRET_SUBTREES below), because its credential-bearing keys are decided
// by the authorization server, not by us.
// Exported so export.service.ts's stripMcpSecrets can derive its deletions
// from this SAME list instead of hand-duplicating the secret paths (a
// future secret field added here and missed there would leak into a bundle).
export const MCP_SECRET_PATHS: Record<McpAuthMode, string[][]> = {
  // Nothing to mask, and nothing to strip from an export bundle: a `none` server
  // holds no credential by construction (its schema is `.strict()`).
  none: [],
  static: [["auth", "token"]],
  oauth: [["staticClient", "clientSecret"]],
};

/**
 * Whole SUBTREES that are credential-bearing and must never leave the process
 * in cleartext, regardless of which keys they happen to carry.
 *
 * `dcrClient` is the DCR (RFC 7591) registration response, persisted verbatim
 * by `saveClientInformation` (mcp-oauth-provider.ts). Besides `client_secret`
 * it typically carries `registration_access_token` — an RFC 7592 bearer that
 * can read, rotate or DELETE the client registration — plus
 * `registration_client_uri`. A per-leaf list can therefore never be complete
 * (the authorization server decides the shape), so the whole subtree is
 * redacted on the response path and DELETED on the export path.
 *
 * Exported so export.service.ts's `stripMcpSecrets` derives its deletions from
 * this SAME list instead of hand-duplicating them.
 */
export const MCP_SECRET_SUBTREES: Record<McpAuthMode, string[][]> = {
  none: [],
  static: [],
  oauth: [["dcrClient"]],
};

/**
 * Where the OAuth flow can store the server's own address: the client library
 * falls back to it when the server publishes no authorization server metadata,
 * and an admin may give it as the issuer. It leaves the process masked like
 * `url`, and comes back only while the address is the same.
 */
export const MCP_ADDRESS_BOUND_PATHS: string[][] = [
  ["staticClient", "issuer"],
  ["authServerInfo", "issuer"],
  ["authServerInfo", "authorizationServerUrl"],
  ["authServerInfo", "tokenEndpoint"],
];

/** Whether `value`, on the server's origin, holds a part of `url` that is hidden. */
export function carriesMcpAddress(value: unknown, url: string): value is string {
  if (typeof value !== "string" || !URL.canParse(value) || !URL.canParse(url)) return false;
  if (new URL(value).origin !== new URL(url).origin) return false;
  const hidden = new Set(maskMcpUrl(url).values.filter(Boolean));
  return maskMcpUrl(value).values.some((part) => hidden.has(part));
}

function getPath(obj: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** No-op if any ancestor in `path` is missing/not an object — never fabricates structure. */
function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const next = cur[path[i]];
    if (typeof next !== "object" || next === null) return;
    cur = next as Record<string, unknown>;
  }
  const lastKey = path[path.length - 1];
  if (!(lastKey in cur)) return;
  cur[lastKey] = value;
}

function maskValue(value: unknown): unknown {
  return maskSecret(String(value));
}

/** Recursively redact every primitive leaf inside a credential-bearing subtree. */
function maskDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskDeep);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskDeep(v)]));
  }
  if (value === undefined || value === null || value === "") return value;
  return maskValue(value);
}

/** True when any primitive leaf inside `value` is an already-masked string. */
function containsMasked(value: unknown): boolean {
  if (typeof value === "string") return isMaskedPlaceholder(value);
  if (Array.isArray(value)) return value.some(containsMasked);
  if (typeof value === "object" && value !== null) return Object.values(value as Record<string, unknown>).some(containsMasked);
  return false;
}

/**
 * Like `setPath` but for RESTORING: it assigns the leaf even when absent, and
 * creates the intervening objects it needs.
 *
 * That is what the documented write contract asks for — a secret may arrive
 * "absent OR masked" — and `setPath`'s `if (!(lastKey in cur)) return` silently
 * failed the absent half: the panel omits `auth.token` when the field is blank,
 * so editing only a server's name produced `{auth:{type:"bearer"}}`, which
 * `staticConfigSchema` rejects with 400 `auth: Invalid input`, and in oauth mode
 * `staticClient.clientSecret` was dropped with no error at all.
 */
function setPathForce(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!;
    const next = cur[key];
    if (typeof next !== "object" || next === null) {
      const created: Record<string, unknown> = {};
      cur[key] = created;
      cur = created;
      continue;
    }
    cur = next as Record<string, unknown>;
  }
  cur[path[path.length - 1]!] = value;
}

/** Deep-copy of config with every secret field redacted to MASK+last4 (for API responses). */
export function maskMcpConfig(
  authMode: McpAuthMode,
  config: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  const copy = structuredClone(config);
  for (const path of MCP_ADDRESS_BOUND_PATHS) {
    const value = getPath(copy, path);
    if (carriesMcpAddress(value, url)) setPath(copy, path, maskMcpUrl(value).url);
  }
  for (const path of MCP_SECRET_PATHS[authMode]) {
    const value = getPath(copy, path);
    if (value !== undefined && value !== null && value !== "") {
      setPath(copy, path, maskValue(value));
    }
  }
  for (const path of MCP_SECRET_SUBTREES[authMode]) {
    const value = getPath(copy, path);
    if (value !== undefined && value !== null) setPath(copy, path, maskDeep(value));
  }
  return copy;
}

/**
 * Deep-copy of `incoming` where any secret field that is missing OR a
 * MASK-prefixed string is restored from `existing`. Used on write so a
 * client re-submitting masked values (echoed back from `maskMcpConfig`)
 * doesn't overwrite the real secret with the mask itself.
 */
export function mergeMaskedMcpSecrets(
  authMode: McpAuthMode,
  incoming: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const copy = structuredClone(incoming);
  for (const path of MCP_SECRET_PATHS[authMode]) {
    const incomingValue = getPath(copy, path);
    const isMasked = incomingValue === undefined || isMaskedPlaceholder(incomingValue);
    if (!isMasked) continue;
    const existingValue = existing ? getPath(existing, path) : undefined;
    if (existingValue !== undefined) setPathForce(copy, path, existingValue);
  }
  // Subtrees are restored WHOLESALE: the response path redacts every leaf, so a
  // client echoing one back would otherwise persist a tree of masks.
  for (const path of MCP_SECRET_SUBTREES[authMode]) {
    const incomingValue = getPath(copy, path);
    if (incomingValue !== undefined && !containsMasked(incomingValue)) continue;
    const existingValue = existing ? getPath(existing, path) : undefined;
    if (existingValue !== undefined) setPathForce(copy, path, existingValue);
  }
  return copy;
}

/**
 * Put back the address-bound values echoed masked, while the address is the
 * stored one. A masked value that cannot be put back is removed, never saved:
 * `authServerInfo` whole, since the next connection learns it again.
 */
function restoreMcpAddresses(
  config: Record<string, unknown>,
  existing: { readonly url: string; readonly config: unknown } | null | undefined,
  url: string,
): Record<string, unknown> {
  const copy = structuredClone(config);
  for (const path of MCP_ADDRESS_BOUND_PATHS) {
    const value = getPath(copy, path);
    if (typeof value !== "string" || !hasHiddenUrlPart(value)) continue;
    const stored = existing?.url === url ? getPath(existing.config as Record<string, unknown>, path) : undefined;
    if (typeof stored === "string" && maskMcpUrl(stored).url === value) setPath(copy, path, stored);
    else if (path[0] === "authServerInfo") delete copy.authServerInfo;
    else delete (copy.staticClient as Record<string, unknown>).issuer;
  }
  return copy;
}

/** A write or test that would hand a stored secret to a server it was not entered for. */
export class McpSecretOriginChangedError extends Error {
  constructor() {
    super("Enter the server's credentials again: a stored credential is not sent to a different server address.");
    this.name = "McpSecretOriginChangedError";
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
 * {@link mergeMaskedMcpSecrets}, for the server the secrets were stored for only.
 *
 * A stored secret belongs to the origin it was entered for. Editing a server's
 * address while echoing the masked value would otherwise send that secret to
 * the new host, which anyone allowed to edit MCP servers could point at their
 * own, without being allowed to read the secret. When the address moves to
 * another origin and the request still relies on a stored secret, it is refused.
 */
export function restoreMcpSecretsForUrl(
  authMode: McpAuthMode,
  incoming: Record<string, unknown>,
  existing: { readonly url: string; readonly config: unknown } | null | undefined,
  url: string,
): Record<string, unknown> {
  const stored = existing?.config as Record<string, unknown> | undefined;
  const restored = restoreMcpAddresses(mergeMaskedMcpSecrets(authMode, incoming, stored), existing, url);
  if (!existing) return restored;
  const sameOrigin = originOf(existing.url) !== null && originOf(existing.url) === originOf(url);
  if (sameOrigin) return restored;
  const unrestored = restoreMcpAddresses(mergeMaskedMcpSecrets(authMode, incoming, undefined), existing, url);
  if (JSON.stringify(restored) !== JSON.stringify(unrestored)) throw new McpSecretOriginChangedError();
  return unrestored;
}
