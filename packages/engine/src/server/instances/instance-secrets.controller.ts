// SPDX-License-Identifier: AGPL-3.0-or-later

import { Controller, Get, Put, Delete, Param, Body, BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { setSecret, listSecretKeys, deleteSecret, getAllSecretsById } from "../../instances/secrets.store.js";
import { readableSecretKeys } from "../../instances/readable-secret-keys.js";
import { keptUrlCredentials } from "../../instances/mcp-url-credentials.js";
import { invalidateInstanceConfigCache } from "../../instances/config-resolver.js";
import { invalidateEmbeddingContext } from "../../embeddings-gateway/provider-resolver.js";
import { findInstanceOrFail } from "./instance-helpers.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { CurrentUser } from "../../auth/decorators/current-user.decorator.js";
import type { AuthenticatedUser } from "../../auth/auth.types.js";
import {
  createManagementAuditLogger,
  ManagementAuditAction,
  ManagementAuditTarget,
  toManagementAuditActor,
} from "../../management-audit/management-audit-logger.js";
import { RequirePermission, Permission } from "../../authz/index.js";
import { invalidateAgentS3 } from "../../attachments/agent-storage.js";

const PutSecretsSchema = z.object({
  secrets: z
    .array(
      z.object({
        key: z
          .string()
          .regex(/^[a-z0-9_]+$/, "must match /^[a-z0-9_]+$/")
          .max(64),
        value: z.string().max(8 * 1024),
      }),
    )
    .min(1)
    .max(64),
});

@Controller("api/instances")
export class InstanceSecretsController {
  private readonly auditLogger = createManagementAuditLogger();

  @RequirePermission(Permission.SECRET_READ)
  @Get(":slug/secrets")
  async listSecrets(@Param("slug") slug: string) {
    await findInstanceOrFail(slug);
    const secrets = await listSecretKeys(asInstanceSlug(slug));
    return { secrets };
  }

  @RequirePermission(Permission.SECRET_WRITE)
  @Put(":slug/secrets")
  async setSecrets(
    @Param("slug") slug: string,
    @Body() body: unknown,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const parsed = PutSecretsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      );
    }

    const instance = await findInstanceOrFail(slug);
    const actor = toManagementAuditActor(user);

    // A readable parameter is shown without the credentials of its URL.
    const readable = readableSecretKeys();
    const stored = parsed.data.secrets.some((s) => readable.has(s.key)) ? await getAllSecretsById(instance.id) : {};

    for (const entry of parsed.data.secrets) {
      if (!entry.value) continue;
      const value = readable.has(entry.key) ? keptUrlCredentials(entry.value, stored[entry.key]) : entry.value;
      await setSecret(instance.id, entry.key, value);
      // Audit the key only — the secret value is never recorded.
      this.auditLogger.log({
        action: ManagementAuditAction.SecretWrite,
        actor,
        targetType: ManagementAuditTarget.Secret,
        targetId: entry.key,
        metadata: { instanceSlug: slug },
      });
    }

    invalidateInstanceConfigCache(asInstanceSlug(slug));
    // Embedding context (provider credentials, e.g. aws_region / openai_api_key)
    // is cached separately; invalidate it too or embeds can fail for up to 30s.
    invalidateEmbeddingContext(instance.id, slug);
    // The agent's S3 client is built once from these same secrets and cached, so
    // a rotated key would keep the old client until a restart — and the writes
    // would keep failing against a credential nobody is using any more.
    invalidateAgentS3(asInstanceSlug(slug));
    const secrets = await listSecretKeys(asInstanceSlug(slug));
    return { secrets };
  }

  @RequirePermission(Permission.SECRET_WRITE)
  @Delete(":slug/secrets/:key")
  async removeSecret(
    @Param("slug") slug: string,
    @Param("key") key: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const instance = await findInstanceOrFail(slug);
    await deleteSecret(instance.id, key);
    this.auditLogger.log({
      action: ManagementAuditAction.SecretDelete,
      actor: toManagementAuditActor(user),
      targetType: ManagementAuditTarget.Secret,
      targetId: key,
      metadata: { instanceSlug: slug },
    });
    invalidateInstanceConfigCache(asInstanceSlug(slug));
    invalidateEmbeddingContext(instance.id, slug);
    invalidateAgentS3(asInstanceSlug(slug));
    return { deleted: true };
  }
}
