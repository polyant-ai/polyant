// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  OAuthClientProvider,
  OAuthClientInformation,
  OAuthClientMetadata,
  OAuthTokens,
  OAuthAuthorizationServerInformation,
} from "@ai-sdk/mcp";
import { generateToken } from "../../../crypto/index.js";
import { type InstanceSlug, type InstanceUuid } from "../../../instances/identifiers.js";
import {
  getPrincipalSecret,
  setPrincipalSecret,
  setPrincipalSecrets,
  updatePrincipalSecrets,
  withPrincipalSecretLock,
} from "../../../conversations/principal-secrets.store.js";
import { createOAuthState } from "../../../server/oauth/oauth-states.store.js";
import { mergeMcpServerConfig } from "../../../instances/mcp-servers.store.js";
import type { McpServerConfig } from "../../../instances/mcp-servers.store.js";
import { refreshedPairKey, type LockedMcpTokens, type McpRefreshLockable } from "./mcp-oauth-refresh.js";

/** `<baseUrl>/mcp/oauth/callback` — the single redirect URI registered for every MCP server. */
export function mcpRedirectUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/mcp/oauth/callback`;
}

export interface McpOAuthProviderDeps {
  instanceUuid: InstanceUuid;
  /**
   * Used ONLY for the `principal_secrets` writes (saveTokens/saveCodeVerifier):
   * `deleteInstance()`'s cascade deletes `principal_secrets` BY SLUG (instances/store.ts),
   * matching every other `setPrincipalSecret` caller (oauth-token-service.ts,
   * oauth-callback.controller.ts). `instanceUuid` stays the key for the
   * uuid-FK-keyed server-config writes (`mergeMcpServerConfig`).
   */
  instanceSlug: InstanceSlug;
  conversationId: string;
  serverSlug: string;
  config: McpServerConfig;
  /**
   * The engine's public origin, resolved by the caller. Passed rather than read
   * here because the SDK's `redirectUrl` is a plain getter: the value has to be
   * in hand before the provider exists, and the caller is already awaiting the
   * database.
   */
  baseUrl: string;
}

const tokensKey = (slug: string) => `mcp_${slug}_tokens`;
const verifierKey = (slug: string) => `mcp_${slug}_verifier`;

/**
 * Vault-backed `OAuthClientProvider` for `@ai-sdk/mcp`'s `auth()` — storage only,
 * the SDK drives discovery/DCR/PKCE/token-exchange itself.
 *
 * Step-0 finding (verified against node_modules/@ai-sdk/mcp/dist/index.mjs
 * `authInternal()`): `saveState()` is only ever invoked by the SDK when
 * `provider.state()` first returns a truthy nonce —
 * `const state = provider.state ? await provider.state() : void 0;
 *  if (state && provider.saveState) await provider.saveState(state);`.
 * A provider that implements only `saveState()`/`storedState()` (no `state()`)
 * never gets a CSRF nonce generated, so `saveState` is dead code and no
 * `oauth_states` row is ever written. `state()` must therefore be implemented
 * here; it only generates + returns the nonce; persistence stays in
 * `saveState()`, which the SDK calls immediately after.
 */
export class McpVaultOAuthProvider implements OAuthClientProvider, McpRefreshLockable {
  public pendingAuthorizeUrl?: string;
  private stateValue?: string;
  /** Token pairs a refresh through `mcpRefreshFetch` already stored, whose save by the SDK is skipped. */
  private readonly refreshed = new Set<string>();

  constructor(private readonly deps: McpOAuthProviderDeps) {}

  get redirectUrl(): string {
    return mcpRedirectUrl(this.deps.baseUrl);
  }

  get clientMetadata(): OAuthClientMetadata {
    const cfg = this.deps.config as { scopes?: string[] };
    return {
      redirect_uris: [this.redirectUrl],
      client_name: `Polyant (${this.deps.serverSlug})`,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // DCR always registers a public client (PKCE); confidential clients are
      // configured via `staticClient` and authenticate through clientInformation(), not DCR.
      token_endpoint_auth_method: "none",
      scope: cfg.scopes?.join(" "),
    };
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    const cfg = this.deps.config as {
      dcrClient?: OAuthClientInformation;
      staticClient?: { clientId: string; clientSecret?: string };
    };
    if (cfg.dcrClient) return cfg.dcrClient;
    if (cfg.staticClient) return { client_id: cfg.staticClient.clientId, client_secret: cfg.staticClient.clientSecret };
    return undefined;
  }

  async saveClientInformation(info: OAuthClientInformation): Promise<void> {
    await mergeMcpServerConfig(this.deps.instanceUuid, this.deps.serverSlug, { dcrClient: info });
  }

  /**
   * Implementing these two members (both optional on `OAuthClientProvider`) diverts the SDK's
   * `saveAuthorizationServerInformation()` helper away from its `saveClientInformation` fallback
   * (verified in node_modules/@ai-sdk/mcp/dist/index.mjs): without them, every authorize run
   * writes a spurious `dcrClient` even for a `staticClient`-only server — and since
   * `clientInformation()` prefers `dcrClient` over `staticClient`, a later staticClient secret
   * rotation would be silently ignored.
   */
  authorizationServerInformation(): OAuthAuthorizationServerInformation | undefined {
    return (this.deps.config as { authServerInfo?: OAuthAuthorizationServerInformation }).authServerInfo;
  }

  async saveAuthorizationServerInformation(info: OAuthAuthorizationServerInformation): Promise<void> {
    await mergeMcpServerConfig(this.deps.instanceUuid, this.deps.serverSlug, { authServerInfo: info });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const row = await getPrincipalSecret(this.deps.conversationId, tokensKey(this.deps.serverSlug));
    return row ? (JSON.parse(row.value) as OAuthTokens) : undefined;
  }

  /**
   * Save tokens the SDK obtained: a connection's (the OAuth callback), under the
   * account's refresh lock, so a refresh of the previous grant still running ends
   * first and cannot overwrite them. The SDK also calls this with the answer of a
   * refresh, which `mcpRefreshFetch` already stored under the lock: that save is
   * skipped, since it would land after the lock and could put back a refresh token
   * a later refresh already rotated.
   */
  async saveTokens(tokens: OAuthTokens): Promise<void> {
    if (this.takeRefreshed(tokens)) return;
    const { conversationId, instanceSlug, serverSlug } = this.deps;
    const key = tokensKey(serverSlug);
    await withPrincipalSecretLock(conversationId, key, (tx) =>
      setPrincipalSecrets(conversationId, instanceSlug, [{ key, value: JSON.stringify(tokens), expiresAt: null }], tx),
    );
  }

  get refreshKey(): string {
    return JSON.stringify(["conversation", this.deps.conversationId, tokensKey(this.deps.serverSlug)]);
  }

  async authorizationServerPin(): Promise<Partial<OAuthTokens>> {
    const info = this.authorizationServerInformation();
    if (info) {
      return { issuer: info.issuer, authorization_server: new URL(info.authorizationServerUrl).href, token_endpoint: new URL(info.tokenEndpoint).href };
    }
    const client = (await this.clientInformation()) as Record<string, unknown> | undefined;
    if (typeof client?.authorization_server === "string" && typeof client.token_endpoint === "string") {
      return {
        ...(typeof client.issuer === "string" ? { issuer: client.issuer } : {}),
        authorization_server: new URL(client.authorization_server).href,
        token_endpoint: new URL(client.token_endpoint).href,
      };
    }
    return {};
  }

  noteRefreshed(tokens: OAuthTokens): void {
    this.refreshed.add(refreshedPairKey(tokens));
  }

  /** Whether these tokens are a refresh's answer already stored; forgets them once asked. */
  protected takeRefreshed(tokens: OAuthTokens): boolean {
    return this.refreshed.delete(refreshedPairKey(tokens));
  }

  /**
   * Run `work` holding the lock on this conversation's tokens for this server,
   * with the stored tokens read and written in that lock's transaction: the
   * token refresh runs there (see `mcpRefreshFetch`). The write overwrites only
   * tokens still stored, so a refresh never recreates the tokens of an agent or a
   * conversation deleted while it ran.
   */
  async withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T> {
    const { conversationId, serverSlug } = this.deps;
    const key = tokensKey(serverSlug);
    return withPrincipalSecretLock(conversationId, key, (tx) =>
      work({
        read: async () => {
          const row = await getPrincipalSecret(conversationId, key, tx);
          return row ? (JSON.parse(row.value) as OAuthTokens) : undefined;
        },
        write: async (tokens) =>
          (await updatePrincipalSecrets(conversationId, [{ key, value: JSON.stringify(tokens), expiresAt: null }], tx)) > 0,
      }),
    );
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    await setPrincipalSecret(this.deps.conversationId, this.deps.instanceSlug, verifierKey(this.deps.serverSlug), verifier);
  }

  async codeVerifier(): Promise<string> {
    const row = await getPrincipalSecret(this.deps.conversationId, verifierKey(this.deps.serverSlug));
    if (!row) throw new Error(`Missing PKCE verifier for mcp:${this.deps.serverSlug}`);
    return row.value;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.pendingAuthorizeUrl = authorizationUrl.toString();
  }

  /** Generates the CSRF nonce; the SDK persists it via saveState() right after. */
  state(): string {
    return generateToken(16);
  }

  async saveState(state: string): Promise<void> {
    this.stateValue = state;
    await createOAuthState({
      state,
      conversationId: this.deps.conversationId,
      instanceId: this.deps.instanceUuid,
      provider: `mcp:${this.deps.serverSlug}`,
      codeVerifier: null,
    });
  }

  async storedState(): Promise<string | undefined> {
    return this.stateValue;
  }

  /** Seeded by the OAuth callback (Task 9) after it consumes the oauth_states row,
   *  on a freshly-constructed provider — so storedState() matches the callback's state. */
  setStoredState(state: string): void {
    this.stateValue = state;
  }
}

export function makeMcpOAuthProvider(deps: McpOAuthProviderDeps): McpVaultOAuthProvider {
  return new McpVaultOAuthProvider(deps);
}
