// SPDX-License-Identifier: AGPL-3.0-or-later

import { Controller, Get, Put, Delete, Post, Param, Body, BadRequestException, NotFoundException } from "@nestjs/common";
import { auth } from "@ai-sdk/mcp";
import { z } from "zod";
import { RequirePermission, Permission } from "../../authz/index.js";
import { CurrentUser } from "../../auth/decorators/current-user.decorator.js";
import type { AuthenticatedUser } from "../../auth/auth.types.js";
import { asInstanceUuid } from "../../instances/identifiers.js";
import { findInstanceOrFail } from "./instance-helpers.js";
import { maskMcpConfig, McpSecretOriginChangedError, restoreMcpSecretsForUrl } from "./mcp-config-mask.js";
import {
  setMcpServer,
  getMcpServer,
  listMcpServers,
  deleteMcpServer,
  clearMcpSharedTokens,
  usesSharedAccount,
  MCP_AUTH_MODES,
  mcpServerConfigSchema,
} from "../../instances/mcp-servers.store.js";
import { hasHiddenUrlPart, maskMcpUrl, scrubMcpUrl } from "../../instances/mcp-url-credentials.js";
import {
  createManagementAuditLogger,
  ManagementAuditAction,
  ManagementAuditTarget,
  toManagementAuditActor,
} from "../../management-audit/management-audit-logger.js";
import { testMcpConnection } from "../../agents/tools/mcp/mcp-test.js";
import { assertSafeMcpUrl } from "../../agents/tools/mcp/mcp-url-guard.js";
import { McpSharedOAuthProvider } from "../../agents/tools/mcp/mcp-shared-oauth-provider.js";
import { mcpOAuthFetch } from "../../agents/tools/mcp/mcp-oauth-refresh.js";
import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { errMsg } from "../../utils/error.js";
import { createLogger } from "../../utils/create-logger.js";

const mcpLog = createLogger();

const setBodySchema = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url(),
  authMode: z.enum(MCP_AUTH_MODES),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()),
});

// `test` has no `:serverSlug` route param (the candidate being tested may not
// be saved yet), so — unlike `set` — it needs the slug IN the body to look up
// an existing server's secrets to restore. Optional: a first-time test of a
// brand-new server naturally has no `slug` and no existing config to merge.
const testBodySchema = setBodySchema.extend({
  slug: z.string().optional(),
});

/** Restore masked secrets for the same server, or answer 400 when its address moved elsewhere. */
function restoreSecretsOrRefuse(
  ...args: Parameters<typeof restoreMcpSecretsForUrl>
): Record<string, unknown> {
  try {
    return restoreMcpSecretsForUrl(...args);
  } catch (err) {
    if (err instanceof McpSecretOriginChangedError) throw new BadRequestException(err.message);
    throw err;
  }
}

/**
 * The address a write or a test means: the stored one when the listed, masked
 * form comes back unchanged. A masked address edited in any way is refused, so
 * the hidden parts are never sent anywhere they were not entered for.
 */
function restoreUrlOrRefuse(url: string, existing: { readonly url: string } | null | undefined): string {
  if (existing && url === maskMcpUrl(existing.url).url) return existing.url;
  if (hasHiddenUrlPart(url)) {
    throw new BadRequestException("Enter the full server address: its hidden parts are kept only while it is unchanged.");
  }
  return url;
}

@Controller("api/instances")
export class McpServersController {
  private readonly auditLogger = createManagementAuditLogger();

  @RequirePermission(Permission.CHANNEL_READ)
  @Get(":slug/mcp-servers")
  async list(@Param("slug") slug: string) {
    const inst = await findInstanceOrFail(slug);
    const servers = await listMcpServers(asInstanceUuid(inst.id));
    return servers.map((s) => ({
      ...s,
      url: maskMcpUrl(s.url).url,
      config: maskMcpConfig(s.authMode, s.config as Record<string, unknown>, s.url),
    }));
  }

  @RequirePermission(Permission.CHANNEL_WRITE)
  @Put(":slug/mcp-servers/:serverSlug")
  async set(
    @Param("slug") slug: string,
    @Param("serverSlug") serverSlug: string,
    @Body() body: unknown,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const parsed = setBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      );
    }
    assertSafeMcpUrl(parsed.data.url);

    const inst = await findInstanceOrFail(slug);

    // Restore masked (••••) secret fields from the existing config so a
    // client re-submitting the masked GET response doesn't overwrite the
    // real secret (nested paths — see mcp-config-mask.ts).
    const existing = await getMcpServer(asInstanceUuid(inst.id), serverSlug);
    const url = restoreUrlOrRefuse(parsed.data.url, existing);
    const effective = restoreSecretsOrRefuse(parsed.data.authMode, parsed.data.config, existing, url);
    try {
      mcpServerConfigSchema(parsed.data.authMode, effective); // validate the effective config
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new BadRequestException(err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "));
      }
      throw err;
    }

    await setMcpServer(asInstanceUuid(inst.id), {
      slug: serverSlug,
      name: parsed.data.name,
      url,
      authMode: parsed.data.authMode,
      enabled: parsed.data.enabled,
      config: effective,
    });
    this.auditLogger.log({
      action: ManagementAuditAction.McpServerWrite,
      actor: toManagementAuditActor(user),
      targetType: ManagementAuditTarget.McpServer,
      targetId: serverSlug,
      metadata: { instanceSlug: slug },
    });
    return { ok: true };
  }

  @RequirePermission(Permission.CHANNEL_WRITE)
  @Delete(":slug/mcp-servers/:serverSlug")
  async remove(
    @Param("slug") slug: string,
    @Param("serverSlug") serverSlug: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const inst = await findInstanceOrFail(slug);
    await deleteMcpServer(asInstanceUuid(inst.id), serverSlug);
    this.auditLogger.log({
      action: ManagementAuditAction.McpServerDelete,
      actor: toManagementAuditActor(user),
      targetType: ManagementAuditTarget.McpServer,
      targetId: serverSlug,
      metadata: { instanceSlug: slug },
    });
    return { deleted: true };
  }

  @RequirePermission(Permission.CHANNEL_WRITE)
  @Post(":slug/mcp-servers/test")
  async test(@Param("slug") slug: string, @Body() body: unknown) {
    const parsed = testBodySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      );
    }
    assertSafeMcpUrl(parsed.data.url);

    const inst = await findInstanceOrFail(slug);

    // Mirror `set`: restore masked (••••) secret fields from the existing
    // server config so testing an edited server without re-typing its token
    // doesn't probe the connection with no auth at all. Only possible when
    // the candidate identifies an existing server (`slug` present) — a
    // brand-new/unsaved server has nothing to restore from.
    const existing = parsed.data.slug ? await getMcpServer(asInstanceUuid(inst.id), parsed.data.slug) : undefined;
    const url = restoreUrlOrRefuse(parsed.data.url, existing);
    const effective = restoreSecretsOrRefuse(parsed.data.authMode, parsed.data.config, existing, url);

    return testMcpConnection({
      url,
      authMode: parsed.data.authMode,
      config: effective,
    });
  }

  /**
   * Start connecting the agent's shared account: the answer is the provider's
   * authorize URL, which the panel opens for the admin. Nothing is connected
   * until the provider redirects to `/mcp/oauth/callback`, which stores the
   * tokens and writes the audit row; this route only leaves a short-lived
   * state row behind.
   */
  @RequirePermission(Permission.CHANNEL_WRITE)
  @Post(":slug/mcp-servers/:serverSlug/shared-account")
  async connectShared(
    @Param("slug") slug: string,
    @Param("serverSlug") serverSlug: string,
    @CurrentUser() user?: AuthenticatedUser,
  ): Promise<{ authorizeUrl: string }> {
    const inst = await findInstanceOrFail(slug);
    const server = await getMcpServer(asInstanceUuid(inst.id), serverSlug);
    if (!server) throw new NotFoundException(`MCP server "${serverSlug}" not found`);
    if (!usesSharedAccount(server.authMode, server.config)) {
      throw new BadRequestException("This MCP server does not use a shared account");
    }
    const provider = new McpSharedOAuthProvider({
      baseUrl: (await resolvePlatformSettings()).baseUrl,
      instanceUuid: asInstanceUuid(inst.id),
      instanceSlug: inst.slug,
      serverSlug,
      config: server.config,
      mode: { kind: "authorize", actorUserId: user?.userId ?? null },
    });
    try {
      await auth(provider, { serverUrl: server.url, fetchFn: mcpOAuthFetch });
    } catch (err) {
      mcpLog.warn("mcp", `shared-account authorization for server '${serverSlug}' could not start: ${scrubMcpUrl(errMsg(err), server.url)}`);
      // The SDK sends a client secret only to the authorization server it is
      // bound to: tell the admin what to fix instead of blaming the server.
      if (err instanceof Error && err.name === "AuthorizationServerMismatchError") {
        throw new BadRequestException(
          "The OAuth client is not bound to the authorization server of this MCP server: check the client's issuer",
        );
      }
      throw new BadRequestException("The MCP server did not offer an OAuth authorization");
    }
    if (!provider.pendingAuthorizeUrl) {
      throw new BadRequestException("The MCP server did not offer an OAuth authorization");
    }
    return { authorizeUrl: provider.pendingAuthorizeUrl };
  }

  /** Forget the agent's shared account. */
  @RequirePermission(Permission.CHANNEL_WRITE)
  @Delete(":slug/mcp-servers/:serverSlug/shared-account")
  async disconnectShared(
    @Param("slug") slug: string,
    @Param("serverSlug") serverSlug: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const inst = await findInstanceOrFail(slug);
    const cleared = await clearMcpSharedTokens(asInstanceUuid(inst.id), serverSlug);
    if (cleared) {
      this.auditLogger.log({
        action: ManagementAuditAction.McpServerSharedDisconnect,
        actor: toManagementAuditActor(user),
        targetType: ManagementAuditTarget.McpServer,
        targetId: serverSlug,
        metadata: { instanceSlug: slug },
      });
    }
    return { disconnected: cleared };
  }
}
