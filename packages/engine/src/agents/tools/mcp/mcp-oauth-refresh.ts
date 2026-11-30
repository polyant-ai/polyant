// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OAuthTokens } from "@ai-sdk/mcp";

/** The token endpoint call made while holding an account's lock: short, so the lock and its connection are too. */
export const MCP_TOKEN_REFRESH_TIMEOUT_MS = 10_000;

/** One account's stored tokens, read and written inside its lock's transaction. */
export interface LockedMcpTokens {
  read(): Promise<OAuthTokens | undefined>;
  write(tokens: OAuthTokens): Promise<void>;
}

/** An MCP OAuth account whose token refresh can run under a lock shared by every engine process. */
export interface McpRefreshLockable {
  withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T>;
}

/** The fields the SDK adds to stored tokens to pin the authorization server; not part of a token response. */
const PIN_FIELDS = ["issuer", "authorization_server", "token_endpoint"] as const;

/**
 * The `fetch` given to an MCP transport whose account refreshes OAuth tokens.
 *
 * `@ai-sdk/mcp` refreshes inside its own `auth()`: it reads the provider's
 * tokens, POSTs `grant_type=refresh_token` through this fetch, then saves the
 * answer through the provider. Nothing there is locked, so two turns that met
 * the same expired token, in one process or in several, both sent the same
 * refresh token; a provider that rotates refresh tokens refuses the second
 * one, or revokes the whole grant.
 *
 * The token request is the one step that has to be serialized, and this fetch
 * is the only place that sees it alone. Each refresh POST runs under the
 * account's Postgres advisory lock: it rereads the stored tokens, and when
 * another caller has already replaced the refresh token it was about to send,
 * it answers with the stored tokens without calling the provider. Otherwise
 * it calls the provider, bounded by {@link MCP_TOKEN_REFRESH_TIMEOUT_MS}, and
 * saves the new access and refresh tokens together, in the same transaction,
 * before releasing the lock. A refused refresh writes nothing. The SDK then
 * saves the same tokens again through the provider.
 *
 * Every other request passes through unchanged. Without a custom fetch the
 * SDK refuses OAuth requests to an origin other than the MCP server's (it
 * wants a fetch that validates addresses at connect time); passing a fetch
 * would lift that refusal, so this one keeps it.
 */
export function mcpRefreshFetch(
  account: McpRefreshLockable,
  serverUrl: string,
  baseFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  timeoutMs: number = MCP_TOKEN_REFRESH_TIMEOUT_MS,
): typeof fetch {
  const server = new URL(serverUrl);
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    if (!sameTrustedOrigin(server, target)) {
      throw new Error(`MCP OAuth request to ${target.origin} refused: only the MCP server's origin is reachable`);
    }
    const sent = refreshTokenOf(init);
    if (sent === undefined) return baseFetch(input, init);

    return account.withRefreshLock(async (stored) => {
      const current = await stored.read();
      if (current?.access_token && current.refresh_token && current.refresh_token !== sent) {
        return Response.json(tokenResponseOf(current));
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await baseFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      if (!response.ok) return response;
      const body = await response.text();
      const renewed = parseTokens(body);
      if (renewed) await stored.write({ ...pinOf(current), refresh_token: sent, ...renewed });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    });
  };
}

/** The SDK's own rule for an OAuth endpoint it may call without a validating fetch. */
function sameTrustedOrigin(server: URL, target: URL): boolean {
  if (target.origin === server.origin) return true;
  return isLoopback(server.hostname) && isLoopback(target.hostname);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

/** The refresh token a `grant_type=refresh_token` request body carries, or undefined for any other request. */
function refreshTokenOf(init: RequestInit | undefined): string | undefined {
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
  const body = init.body;
  const params = body instanceof URLSearchParams ? body : typeof body === "string" ? new URLSearchParams(body) : undefined;
  if (params?.get("grant_type") !== "refresh_token") return undefined;
  return params.get("refresh_token") ?? undefined;
}

function tokenResponseOf(tokens: OAuthTokens): Record<string, unknown> {
  const response: Record<string, unknown> = { ...tokens };
  for (const field of PIN_FIELDS) delete response[field];
  return response;
}

function pinOf(tokens: OAuthTokens | undefined): Partial<OAuthTokens> {
  const pin: Record<string, unknown> = {};
  for (const field of PIN_FIELDS) {
    const value = (tokens as Record<string, unknown> | undefined)?.[field];
    if (value !== undefined) pin[field] = value;
  }
  return pin as Partial<OAuthTokens>;
}

function parseTokens(body: string): OAuthTokens | undefined {
  try {
    const parsed = JSON.parse(body) as Partial<OAuthTokens>;
    return typeof parsed.access_token === "string" ? (parsed as OAuthTokens) : undefined;
  } catch {
    return undefined;
  }
}
