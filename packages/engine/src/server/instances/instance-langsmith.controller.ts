// SPDX-License-Identifier: AGPL-3.0-or-later

import { BadRequestException, Body, Controller, HttpCode, Param, Post } from "@nestjs/common";
import { z } from "zod";
import { RequirePermission, Permission } from "../../authz/index.js";
import { lookupLangSmithKey, type LangSmithKeyLookup } from "../../ai-gateway/langsmith-key.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { findInstanceOrFail } from "./instance-helpers.js";

const LookupSchema = z.object({
  /** The key being typed. Omitted: the one the agent already holds, which never leaves the engine. */
  apiKey: z.string().trim().min(1).max(8 * 1024).optional(),
  workspaceId: z.string().uuid().optional(),
});

@Controller("api/instances")
export class InstanceLangSmithController {
  /** Asks LangSmith which region and workspaces a key belongs to. Stores nothing. */
  @RequirePermission(Permission.SECRET_WRITE)
  @Post(":slug/langsmith/key-lookup")
  @HttpCode(200)
  async lookupKey(@Param("slug") slug: string, @Body() body: unknown): Promise<LangSmithKeyLookup> {
    const parsed = LookupSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      );
    }
    await findInstanceOrFail(slug);
    const apiKey = parsed.data.apiKey ?? (await resolveInstanceConfig(asInstanceSlug(slug))).langsmith.apiKey;
    if (!apiKey) throw new BadRequestException("This agent has no LangSmith API key");
    return lookupLangSmithKey(apiKey, parsed.data.workspaceId);
  }
}
