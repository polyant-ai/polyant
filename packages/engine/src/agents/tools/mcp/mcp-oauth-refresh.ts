// SPDX-License-Identifier: AGPL-3.0-or-later

import { isIP } from "node:net";
import { z } from "zod";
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
  /** The tokens the SDK last read through this account: what it believes is current. */
  tokensSeenBySdk?(): OAuthTokens | undefined;
  /** The tokens a refresh just saved or reused; the SDK's own save of them right after is then not repeated. */
  refreshSettled?(tokens: OAuthTokens): void;
}

/** The fields the SDK adds to stored tokens to pin the authorization server; never taken from a token response. */
const PIN_FIELDS = ["issuer", "authorization_server", "token_endpoint"] as const;

/** A token response as the SDK accepts it (`OAuthTokensSchema`), without the pin. */
const tokenResponseSchema = z.object({
  access_token: z.string(),
  id_token: z.string().optional(),
  token_type: z.string(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
});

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
 * account's Postgres advisory lock, the same lock connecting and disconnecting
 * the account take. Under it the stored tokens are reread, and the provider is
 * called only when they are still the ones this refresh started from. An
 * account disconnected meanwhile fails the refresh (the SDK then asks for a new
 * authorization); one renewed or reconnected meanwhile answers with its stored
 * pair. Otherwise the provider is called, bounded by
 * {@link MCP_TOKEN_REFRESH_TIMEOUT_MS}; its answer is validated as the SDK
 * validates it and saved once, with the stored authorization-server pin (never
 * the response's), in the lock's transaction. A refused or invalid answer
 * writes nothing. The SDK's own save of the same tokens right after is skipped
 * by the account (`refreshSettled`), so it cannot put back tokens that a
 * disconnect removed meanwhile.
 *
 * Known limits: the lock's transaction holds a pool connection for the
 * provider call (at most the timeout above), and the endpoint's address is
 * checked by name before the request, not pinned into the connection.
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
      if (!current?.access_token) {
        // Disconnected meanwhile: nothing to renew. The SDK takes this as a dead
        // grant and asks for a new authorization; the provider is not called.
        return Response.json({ error: "invalid_grant", error_description: "The account is no longer connected" }, { status: 400 });
      }
      const seen = account.tokensSeenBySdk?.();
      const startedFromStored =
        current.refresh_token === sent && (!seen?.access_token || seen.access_token === current.access_token);
      if (!startedFromStored) {
        // Renewed or reconnected meanwhile: the stored pair is the answer, as stored.
        // A pair stored without a refresh token reaches the SDK without one, and the
        // SDK completes it with the refresh token it sent; that completed pair is
        // what it saves next, so that is the save skipped: the stored pair stays.
        account.refreshSettled?.({ ...current, refresh_token: current.refresh_token ?? sent });
        return Response.json(withoutPin(current));
      }

      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await baseFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      if (!response.ok) return response;
      const body = await response.text();
      const answer = parseTokenResponse(body);
      if (answer) {
        const saved = { ...answer, refresh_token: answer.refresh_token ?? sent, ...pinOf(current) } as OAuthTokens;
        await stored.write(saved);
        account.refreshSettled?.(saved);
      }
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    });
  };
}

/** True when `tokens` are the ones a refresh settled: the SDK's save of them is already done. */
export function sameTokens(a: OAuthTokens | undefined, b: OAuthTokens | undefined): boolean {
  return !!a && !!b && a.access_token === b.access_token && a.refresh_token === b.refresh_token;
}

/**
 * What an MCP connection failure may say in a log. An OAuth error's message is
 * the provider's `error_description` or its raw body, which can echo a token
 * back, so it is reduced to its OAuth error code.
 */
export function describeMcpFailure(err: unknown, fallback: (err: unknown) => string): string {
  const name = (err as { name?: unknown } | null)?.name;
  const code = (err as { constructor?: { errorCode?: unknown } } | null)?.constructor?.errorCode;
  if (name === "MCPClientOAuthError" || typeof code === "string") {
    return `OAuth error${typeof code === "string" ? ` ${code}` : ""}`;
  }
  return fallback(err);
}

/** The SDK's own rule for an OAuth endpoint it may call without a validating fetch. */
function sameTrustedOrigin(server: URL, target: URL): boolean {
  if (target.origin === server.origin) return true;
  return isLoopback(server.hostname) && isLoopback(target.hostname);
}

/** Only `localhost` and literal loopback addresses: a name such as `127.example.com` is not one. */
function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

/** The refresh token a `grant_type=refresh_token` request body carries, or undefined for any other request. */
function refreshTokenOf(init: RequestInit | undefined): string | undefined {
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
  const body = init.body;
  const params = body instanceof URLSearchParams ? body : typeof body === "string" ? new URLSearchParams(body) : undefined;
  if (params?.get("grant_type") !== "refresh_token") return undefined;
  return params.get("refresh_token") ?? undefined;
}

function parseTokenResponse(body: string): z.infer<typeof tokenResponseSchema> | undefined {
  try {
    const parsed = tokenResponseSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function withoutPin(tokens: OAuthTokens): Record<string, unknown> {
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
