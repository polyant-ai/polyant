// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Res,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  HttpException,
  Inject,
} from "@nestjs/common";
import type { Response } from "express";
import { exportInstance } from "../../instances/export.service.js";
import {
  ImportSlugTakenError,
  importChangesHooks,
  importNewInstance,
  importOverwriteInstance,
} from "../../instances/import.service.js";
import { findInstanceOrFail } from "./instance-helpers.js";
import { slugQuarantinedConflict } from "../../instances/slug-quarantine.js";
import { errMsg } from "../../utils/error.js";
import { RequirePermission, Permission } from "../../authz/index.js";
import { AuthorizationService } from "../../authz/authorization.service.js";
import { decideUserPermission } from "../../authz/user-permission.js";
import { CurrentUser } from "../../auth/decorators/current-user.decorator.js";
import type { AuthenticatedUser, ServicePrincipal } from "../../auth/auth.types.js";

@Controller("api/instances")
export class InstanceExportController {
  constructor(@Inject(AuthorizationService) private readonly authz: AuthorizationService) {}

  /** A bundle is another way into the hooks: ask what the hook routes ask. */
  private async assertMayImportHooks(
    body: unknown,
    user: AuthenticatedUser | ServicePrincipal | undefined,
    slug?: string,
  ): Promise<void> {
    if (!(await importChangesHooks(body, slug))) return;
    const permission = Permission.GOVERNANCE_WRITE;
    const allowed =
      !!user &&
      (user.principalType === "service"
        ? user.permissions.has(permission)
        : (await decideUserPermission(this.authz, user, permission, slug)).allowed);
    if (allowed) return;
    throw new ForbiddenException({
      statusCode: 403,
      message: `Missing permission: ${permission}`,
      error: "Forbidden",
      code: "missing_permission",
      permission,
    });
  }

  @RequirePermission(Permission.EXPORT_READ)
  @Get(":slug/export")
  async exportInstance(
    @Param("slug") slug: string,
    @Res() res: Response,
  ) {
    await findInstanceOrFail(slug);

    try {
      const bundle = await exportInstance(slug);
      const date = new Date().toISOString().slice(0, 10);
      const filename = `${slug}-export-${date}.json`;

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(JSON.stringify(bundle, null, 2));
    } catch (err) {
      throw new BadRequestException(errMsg(err));
    }
  }

  @RequirePermission(Permission.AGENT_WRITE)
  @Post("import")
  async importNew(@Body() body: unknown, @CurrentUser() user?: AuthenticatedUser) {
    try {
      await this.assertMayImportHooks(body, user);
      // The imported agent lands in the CALLER's organization — never in the
      // deployment's seed workspace.
      const result = await importNewInstance(body, user?.orgId);
      return result;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      if (err instanceof ImportSlugTakenError) {
        throw new ConflictException(err.reusableAt ? slugQuarantinedConflict(err.message, err.reusableAt) : err.message);
      }
      const message = errMsg(err);
      if (message.includes("not found")) throw new NotFoundException(message);
      throw new BadRequestException(message);
    }
  }

  @RequirePermission(Permission.AGENT_WRITE)
  @Post(":slug/import")
  async importOverwrite(
    @Param("slug") slug: string,
    @Body() body: unknown,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    await findInstanceOrFail(slug);

    try {
      await this.assertMayImportHooks(body, user, slug);
      const result = await importOverwriteInstance(slug, body);
      return result;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      const message = errMsg(err);
      if (message.includes("not found")) throw new NotFoundException(message);
      throw new BadRequestException(message);
    }
  }
}
