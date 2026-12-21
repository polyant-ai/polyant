// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool, type LocalizedText, type ToolDefinition } from "@polyant-ai/plugin-sdk";
import { chat } from "../../../ai-gateway/index.js";
import { getPromptSection, upsertPrompt } from "../../../instances/prompts.store.js";
import { resolveInstanceId } from "../../../instances/resolve-instance-id.js";
import { errMsg } from "../../../utils/error.js";
import { auditPreview } from "../../../audit/audit-logger.js";
import { createLogger } from "../../../utils/create-logger.js";

const log = createLogger();

interface PromptUpdaterConfig {
  toolName: string;
  description: string;
  summary: LocalizedText;
  sectionId: string;
  displayName: string;
  defaultContent: string;
  paramDescription: string;
  auditAction: string;
  buildSystemPrompt: () => string;
  buildUserPrompt: (instruction: string, currentContent: string) => string;
}

export function createPromptUpdaterTool(config: PromptUpdaterConfig): ToolDefinition {
  return defineTool({
    name: config.toolName,
    description: config.description,
    summary: config.summary,
    category: "prompts",
    parameters: z.object({
      instruction: z.string().describe(config.paramDescription),
    }),
    execute: async ({ instruction }: { instruction: string }, ctx) => {
      try {
        const instanceId = await resolveInstanceId(ctx.instanceId);
        if (!instanceId) {
          return { updated: false, error: "Instance not found" };
        }

        const section = await getPromptSection(instanceId, config.sectionId);
        const current = section?.content ?? config.defaultContent;

        const response = await chat(
          {
            tier: "fast",
            apiKeys: {
              openai: ctx.secrets?.openai_api_key,
              anthropic: ctx.secrets?.anthropic_api_key,
            },
            system: config.buildSystemPrompt(),
            messages: [
              {
                role: "user",
                content: config.buildUserPrompt(instruction, current),
              },
            ],
          },
          { instanceId: ctx.instanceId, agentId: instanceId, conversationId: ctx.conversationId, callType: "service", purpose: "prompt_rewrite" },
        );

        const newContent = response.text.trim() + "\n";
        await upsertPrompt(instanceId, config.sectionId, config.displayName, newContent);
        ctx.audit.log({
          action: config.auditAction,
          details: { instructionPreview: auditPreview(instruction) },
          success: true,
        });
        return { updated: true };
      } catch (err) {
        const message = errMsg(err);
        log.error(config.toolName, message);
        ctx.audit.log({
          action: config.auditAction,
          details: { instructionPreview: auditPreview(instruction) },
          success: false,
          error: message,
        });
        return { updated: false, error: message };
      }
    },
  });
}
