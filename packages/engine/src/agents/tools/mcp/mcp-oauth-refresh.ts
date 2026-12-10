// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OAuthTokens } from "@ai-sdk/mcp";
import { z } from "zod";
import type { DbTransaction } from "../../../database/client.js";
import { withRefreshClaim, type RefreshReading } from "../../../server/oauth/refresh-claim.js";

/** The token endpoint call of a refresh; no database connection is held while it runs. */
export const MCP_TOKEN_REFRESH_TIMEOUT_MS = 10_000;

/** One account's stored tokens, with the ciphertext they were read from. */
export interface StoredMcpTokens {
  tokens: OAuthTokens;
  /** The stored ciphertext: a refresh's save writes only while it is unchanged. */
  cipher: string;
}

/** An MCP OAuth account whose token refresh runs once, under a claim in the database. */
export interface McpRefreshAccount {
  /** The account's identity: concurrent refreshes of one key share one call, and one refresh claim. */
  readonly refreshKey: string;
  readStored(): Promise<StoredMcpTokens | undefined>;
  /**
   * Replace the stored tokens in `transaction`, only while the stored ciphertext
   * is still `cipher`, and return whether it wrote: tokens replaced meanwhile (a
   * reconnection) or deleted (the agent deleted, the account disconnected) stay.
   */
  replaceStored(cipher: string, tokens: OAuthTokens, transaction: DbTransaction): Promise<boolean>;
  /**
   * The tokens a refresh answered with, already stored. The SDK saves them again
   * through the provider once `auth()` gets them; that save must not land,
   * because by then a later refresh may have rotated them.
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
 * request carries (the refresh token and the client's authentication). A
 * concurrent caller with the same credentials joins and gets the same outcome,
 * success, refusal or error, so one process puts at most one caller per account
 * on the refresh claim. A caller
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
 * account's refresh claim (see `withRefreshClaim`), shared by every engine
 * process: it rereads the stored tokens, and when another caller has already
 * replaced the refresh token it was about to send, or saved while this one
 * waited, it answers with the stored tokens without calling the provider.
 * Otherwise it calls the provider with no database connection held, bounded by
 * {@link MCP_TOKEN_REFRESH_TIMEOUT_MS}, checks the answer the way the SDK does,
 * and saves the new access and refresh tokens together, only over the tokens it
 * started from. A refused refresh writes nothing, and so does one whose tokens
 * were replaced (a reconnection) or removed meanwhile. The SDK then saves the
 * same tokens again through the provider; the provider skips that save (see
 * {@link McpRefreshAccount.noteRefreshed}), which would otherwise land later
 * and could put back a refresh token a later refresh already rotated.
 *
 * Callers in this process that refresh one account at the same time share one
 * refresh: only the first takes, or waits for, the account's claim.
 *
 * Every other request passes through unchanged. Without a custom fetch the
 * SDK refuses OAuth requests to an origin other than the MCP server's (it
 * wants a fetch that validates addresses at connect time); passing a fetch
 * would lift that refusal, so this one keeps it.
 */
export function mcpRefreshFetch(
  account: McpRefreshAccount,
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

    // An in-memory key, deleted when the flight settles: never logged, never stored.
    const key = JSON.stringify([account.refreshKey, bodyText(init), new Headers(init?.headers).get("authorization")]);
    let flight = inFlight.get(key);
    if (!flight) {
      const started = refreshClaimed(account, sent, input, init, baseFetch, timeoutMs);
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
 * One refresh, under the account's refresh claim: answer with tokens another caller
 * already stored, or call the provider and store its answer over the tokens it
 * started from.
 */
function refreshClaimed(
  account: McpRefreshAccount,
  sent: string,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  baseFetch: typeof fetch,
  timeoutMs: number,
): Promise<RefreshOutcome> {
  let firstCipher: string | undefined;
  const read = async (): Promise<RefreshReading<StoredMcpTokens, RefreshOutcome>> => {
    const stored = await account.readStored();
    const current = stored?.tokens;
    // Nothing stored, or no refresh token left: the account was disconnected (or its
    // agent deleted) while this caller held the old one. A refresh would bring it back.
    if (!stored || !current?.refresh_token) return { settled: invalidGrant() };
    if (current.access_token && current.refresh_token !== sent) return { settled: tokensOutcome(current) };
    // Saved since this caller's first read (taken before it tried the claim), by a
    // refresh whose provider kept the refresh token.
    firstCipher ??= stored.cipher;
    if (current.access_token && stored.cipher !== firstCipher) return { settled: tokensOutcome(current) };
    return { start: stored };
  };
  return withRefreshClaim(account.refreshKey, read, async (stored, finish) => {
    const current = stored.tokens;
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
    if (await finish((tx) => account.replaceStored(stored.cipher, tokens, tx))) return tokensOutcome(tokens);
    // Replaced meanwhile (a reconnection, another caller's refresh) or removed: what is stored stands.
    const after = await read();
    return "settled" in after ? after.settled : invalidGrant();
  }, invalidGrant);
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
