// SPDX-License-Identifier: AGPL-3.0-or-later

import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule, ThrottlerGuard } from "@nestjs/throttler";
import { config } from "../config.js";
import { OpenAIModule } from "./openai/openai.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { AuthzModule } from "../authz/authz.module.js";
import { HealthController } from "./health/health.controller.js";
import { MemoriesController } from "./memories/memories.controller.js";
import { InstancesController } from "./instances/instances.controller.js";
import { InstancePromptsController } from "./instances/instance-prompts.controller.js";
import { InstanceToolsController } from "./instances/instance-tools.controller.js";
import { InstanceSkillsController } from "./instances/instance-skills.controller.js";
import { InstanceSecretsController } from "./instances/instance-secrets.controller.js";
import { InstanceChannelsController } from "./instances/instance-channels.controller.js";
import { McpServersController } from "./instances/mcp-servers.controller.js";
import { InstanceLangSmithController } from "./instances/instance-langsmith.controller.js";
import { ConversationsController } from "./conversations/conversations.controller.js";
import { AnalyticsController } from "./analytics/analytics.controller.js";
import { ToolsController } from "./tools/tools.controller.js";
import { InstanceKnowledgeController } from "./instances/instance-knowledge.controller.js";
import { InstanceScheduledTasksController } from "./instances/instance-scheduled-tasks.controller.js";
import { WebhookController } from "./webhooks/webhook.controller.js";
import { TwilioWebhookController } from "./channels/twilio-webhook.controller.js";
import { TelegramWebhookController } from "./channels/telegram-webhook.controller.js";
import { SlackWebhookController } from "./channels/slack-webhook.controller.js";
import { RoomController } from "./room/room.controller.js";
import { InstanceHooksController } from "./hooks/instance-hooks.controller.js";
import { HookFunctionsController } from "./hooks/hook-functions.controller.js";
import { EventSourcesController } from "./webhooks/webhook-sources.controller.js";
import { WebhookBacklogController } from "./webhooks/webhook-backlog.controller.js";
import { AuditController } from "./audit/audit.controller.js";
import { InstanceExportController } from "./instances/instance-export.controller.js";
import { AttachmentsController } from "./attachments/attachments.controller.js";
import { OAuthCallbackController } from "./oauth/oauth-callback.controller.js";
import { McpOAuthCallbackController } from "./oauth/mcp-oauth-callback.controller.js";
import { A2aModule } from "./a2a/a2a.module.js";
import { SkillsModule } from "../skills/skills.module.js";
import { UsersModule } from "../users/users.module.js";
import { ActivityStreamModule } from "../activity-stream/activity-stream.module.js";
import { OptoutsModule } from "./optouts/optouts.module.js";
import { MembersModule } from "./members/members.module.js";
import { ApiKeysModule } from "./api-keys/api-keys.module.js";
import { MonitorModule } from "./monitor/monitor.module.js";
import { OrganizationsModule } from "../organizations/organizations.module.js";
import { throttleTracker } from "./throttle-tracker.js";
import { SharedThrottlerStorage } from "./shared-throttle.js";
import { resolvePlatformSettingsOrDefaults } from "../platform/platform-settings.store.js";
import { PlatformSettingsController } from "./platform-settings/platform-settings.controller.js";

@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{
        name: "default",
        // Resolved per request rather than at boot: both numbers are platform
        // settings, so an administrator who widens the window while a client is
        // hammering the API sees it take effect without a redeploy. The store's
        // ten-second cache is what keeps this one cheap, and the
        // `OrDefaults` reader is what keeps a database blip from turning every
        // route into a 500.
        ttl: async () => (await resolvePlatformSettingsOrDefaults()).throttleTtlMs,
        limit: async () => (await resolvePlatformSettingsOrDefaults()).throttleLimit,
      }],
      // Bypass throttling entirely (global default + per-route @Throttle) when
      // disabled via THROTTLE_ENABLED=false — see config.ts server.throttle.
      skipIf: () => !config.server.throttle.enabled,
      // WHO a bucket belongs to. The default is `req.ip`, which behind the
      // panel's proxy is one address for every user — see throttle-tracker.ts.
      getTracker: (req, context) => throttleTracker(req as Parameters<typeof throttleTracker>[0], context),
      // Per-process counters, except the credential routes' shared buckets (shared-throttle.ts).
      storage: new SharedThrottlerStorage(),
    }),
    OpenAIModule,
    A2aModule,
    SkillsModule,
    UsersModule,
    AuthModule,
    // MUST be imported after AuthModule: the PermissionGuard (APP_GUARD #3)
    // reads request.user which AuthGuard (#2) populates. Registration order
    // across the module graph is the global-guard execution order.
    AuthzModule,
    ActivityStreamModule,
    OptoutsModule,
    MembersModule,
    ApiKeysModule,
    MonitorModule,
    OrganizationsModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
  controllers: [
    HealthController,
    PlatformSettingsController,
    MemoriesController,
    InstancesController,
    InstancePromptsController,
    InstanceToolsController,
    InstanceSkillsController,
    InstanceSecretsController,
    InstanceChannelsController,
    McpServersController,
    InstanceLangSmithController,
    ConversationsController,
    AnalyticsController,
    ToolsController,
    InstanceKnowledgeController,
    InstanceScheduledTasksController,
    WebhookController,
    TwilioWebhookController,
    TelegramWebhookController,
    SlackWebhookController,
    RoomController,
    InstanceHooksController,
    HookFunctionsController,
    EventSourcesController,
    WebhookBacklogController,
    AuditController,
    InstanceExportController,
    AttachmentsController,
    OAuthCallbackController,
    McpOAuthCallbackController,
  ],
})
export class ServerModule {}
