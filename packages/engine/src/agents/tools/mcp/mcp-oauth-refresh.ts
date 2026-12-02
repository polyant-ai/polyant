// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import type { OAuthTokens } from "@ai-sdk/mcp";
import { z } from "zod";

/** The token endpoint call made while holding an account's lock: short, so the lock and its connection are too. */
export const MCP_TOKEN_REFRESH_TIMEOUT_MS = 10_000;

/** One account's stored tokens, read and written inside its lock's transaction. */
export interface LockedMcpTokens {
  read(): Promise<OAuthTokens | undefined>;
  /**
   * Replace the stored tokens. Writes only over tokens still stored, and returns
   * whether it did: tokens deleted meanwhile (the agent deleted, the account
   * disconnected) stay deleted.
   */
  write(tokens: OAuthTokens): Promise<boolean>;
}

/** An MCP OAuth account whose token refresh can run under a lock shared by every engine process. */
export interface McpRefreshLockable {
  /** The account's identity in this process: concurrent refreshes of one key share one call. */
  readonly refreshKey: string;
  withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T>;
  /**
   * The tokens a refresh answered with, already stored under the lock. The SDK saves
   * them again through the provider once `auth()` gets them, outside the lock; that
   * save must not land, because by then a later refresh may have rotated them.
   */
  noteRefreshed(tokens: OAuthTokens): void;
  /**
   * The authorization-server pin the SDK checks a refresh against when the stored
   * tokens carry none (tokens saved before the SDK pinned them): the server's stored
   * authorization-server information, else the client registration's. The SDK would
   * save it with the refreshed tokens; since that save is skipped, the refresh does.
   */
  authorizationServerPin(): Promise<Partial<OAuthTokens>>;
}

/** The key a refresh's answer and the SDK's save of it share. */
export function refreshedPairKey(tokens: Pick<OAuthTokens, "access_token" | "refresh_token">): string {
  return JSON.stringify([tokens.access_token, tokens.refresh_token ?? null]);
}

/**
 * The token fields of a token response, as the SDK's own `OAuthTokensSchema`
 * reads them (the schema is not exported). The authorization-server pin and any
 * other field are left out: a token response never sets them.
 */
const TokenResponseSchema = z.object({
  access_token: z.string(),
  id_token: z.string().optional(),
  token_type: z.string(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
});

/** What a refresh answered, replayed to every caller that shared it. */
interface RefreshOutcome {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  /** The tokens stored by it, or found stored; absent when it failed. */
  tokens?: OAuthTokens;
}

/**
 * Refreshes going on in this process, by account and by the credentials the
 * request carries (hashed: the refresh token and the client's authentication).
 * A concurrent caller with the same credentials joins and gets the same outcome,
 * success, refusal or error, instead of queueing on the database lock. A caller
 * with other credentials (another refresh token, a corrected client secret) runs
 * its own, and a caller arriving once a refresh has settled starts a new one.
 */
const inFlight = new Map<string, Promise<RefreshOutcome>>();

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
 * it calls the provider, bounded by {@link MCP_TOKEN_REFRESH_TIMEOUT_MS}, checks
 * the answer the way the SDK does, and saves the new access and refresh tokens
 * together, in the same transaction, before releasing the lock. A refused
 * refresh writes nothing, and so does one whose tokens were removed meanwhile.
 * The SDK then saves the same tokens again through the provider; the provider
 * skips that save (see {@link McpRefreshLockable.noteRefreshed}), which would
 * otherwise land after the lock and could put back a refresh token a later
 * refresh already rotated.
 *
 * Callers in this process that refresh one account at the same time share one
 * refresh: only the first waits on the database lock, and with it on a pool
 * connection, while the others wait on its result.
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

    const key = createHash("sha256")
      .update(JSON.stringify([account.refreshKey, bodyText(init), new Headers(init?.headers).get("authorization")]))
      .digest("hex");
    let flight = inFlight.get(key);
    if (!flight) {
      const started = refreshUnderLock(account, sent, input, init, baseFetch, timeoutMs);
      flight = started;
      inFlight.set(key, started);
      const forget = () => {
        if (inFlight.get(key) === started) inFlight.delete(key);
      };
      void started.then(forget, forget);
    }
    const { tokens, status, statusText, headers, body } = await flight;
    if (tokens) account.noteRefreshed(tokens);
    return new Response(body, { status, statusText, headers });
  };
}

/**
 * One refresh, under the account's database lock: answer with tokens another caller
 * already stored, or call the provider and store its answer before the lock is
 * released.
 */
function refreshUnderLock(
  account: McpRefreshLockable,
  sent: string,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  baseFetch: typeof fetch,
  timeoutMs: number,
): Promise<RefreshOutcome> {
  return account.withRefreshLock(async (stored) => {
    const current = await stored.read();
    if (current?.access_token && current.refresh_token && current.refresh_token !== sent) {
      return tokensOutcome(current);
    }
    // Nothing stored, or no refresh token left: the account was disconnected (or its
    // agent deleted) while this caller held the old one. A refresh would bring it back.
    if (!current?.refresh_token) return invalidGrant();

    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await baseFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    const body = await response.text();
    const failed = { status: response.status, statusText: response.statusText, headers: [...response.headers.entries()], body };
    if (!response.ok) return failed;
    const renewed = parseTokens(body);
    // An answer the SDK would refuse is passed on unsaved, for the SDK to refuse.
    if (!renewed) return failed;
    const pin = hasPin(current) ? pinOf(current) : await account.authorizationServerPin();
    const tokens = { ...pin, refresh_token: sent, ...renewed } as OAuthTokens;
    if (!(await stored.write(tokens))) return invalidGrant();
    return tokensOutcome(tokens);
  });
}

function tokensOutcome(tokens: OAuthTokens): RefreshOutcome {
  return {
    status: 200,
    statusText: "OK",
    headers: [["content-type", "application/json"]],
    body: JSON.stringify(tokenResponseOf(tokens)),
    tokens,
  };
}

/** The provider's answer to a refresh token it no longer accepts: the SDK then asks to connect again. */
function invalidGrant(): RefreshOutcome {
  return {
    status: 400,
    statusText: "Bad Request",
    headers: [["content-type", "application/json"]],
    body: JSON.stringify({ error: "invalid_grant", error_description: "the stored tokens were removed" }),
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

/** A form request body as text: the refresh token and any client credentials it carries. */
function bodyText(init: RequestInit | undefined): string {
  const body = init?.body;
  return body instanceof URLSearchParams ? body.toString() : typeof body === "string" ? body : "";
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

/** The SDK's test for tokens pinned to an authorization server. */
function hasPin(tokens: OAuthTokens): boolean {
  const record = tokens as Record<string, unknown>;
  return Boolean(record.authorization_server && record.token_endpoint);
}

function pinOf(tokens: OAuthTokens | undefined): Partial<OAuthTokens> {
  const pin: Record<string, unknown> = {};
  for (const field of PIN_FIELDS) {
    const value = (tokens as Record<string, unknown> | undefined)?.[field];
    if (value !== undefined) pin[field] = value;
  }
  return pin as Partial<OAuthTokens>;
}

function parseTokens(body: string): z.infer<typeof TokenResponseSchema> | undefined {
  try {
    const parsed = TokenResponseSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
