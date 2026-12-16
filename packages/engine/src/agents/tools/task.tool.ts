// SPDX-License-Identifier: AGPL-3.0-or-later

import { tool, type Tool } from "ai";
import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { providerOutcome, requireAnswer } from "../../channels/types.js";
import { chat } from "../../ai-gateway/index.js";
import type { ChatRequest } from "../../ai-gateway/types.js";
import { createAuditLogger, auditPreview } from "../../audit/audit-logger.js";
import { errMsg } from "../../utils/error.js";
import { type InstanceUuid, type InstanceSlug } from "../../instances/identifiers.js";

const SPAWN_TASK_DESCRIPTION =
  "Delegate a specific task to an isolated sub-agent with separate context. " +
  "The sub-agent runs the task without knowledge of the current conversation and returns the result. " +
  "Useful for deep research, complex analysis, or tasks that require multiple autonomous steps.";

const TASK_DESCRIBE = "Detailed description of the task to perform";
const LABEL_DESCRIBE = "Short label to identify the task in logs. Pass null if not needed.";

// Catalog entry only — spawnTask is a meta-tool: the supervisor builds the real
// tool via `createTaskTool` (it needs the sibling tool set + apiKeys, which the
// generic buildTool(ctx) path does not have). `execute` is never invoked through
// the registry; buildTools skips meta-tools.
export default defineTool({
  name: "spawnTask",
  description: SPAWN_TASK_DESCRIPTION,
  summary: {
    "en-US": "Hands a self-contained subtask to a separate run of the agent.",
    "it-IT": "Affida una sotto-attività autonoma a un'esecuzione separata dell'agente.",
  },
  category: "agent",
  metaTool: true,
  parameters: z.object({
    task: z.string().describe(TASK_DESCRIBE),
    label: z.string().nullable().describe(LABEL_DESCRIBE),
  }),
  execute: async () => {
    throw new Error("Meta-tool: built separately by supervisor");
  },
});

/**
 * Factory: creates a spawnTask tool that delegates work to an isolated sub-agent.
 * Defensive filter: spawnTask is stripped from the sub-agent's tool set so a
 * sub-agent can never re-invoke itself (depth max = 0 from the sub's POV).
 *
 * The sub-agent runs on the parent's provider and pinned model, and under the
 * parent turn's abort signal: it has real tools and up to ten steps, so a turn
 * the user cancelled must not keep it running.
 */
export interface TaskToolOptions {
  apiKeys?: ChatRequest["apiKeys"];
  instanceId?: InstanceSlug;
  agentId?: InstanceUuid;
  conversationId?: string;
  provider?: ChatRequest["provider"];
  model?: ChatRequest["model"];
  abortSignal?: AbortSignal;
}

export function createTaskTool(subAgentTools: Record<string, Tool>, options: TaskToolOptions = {}): Tool {
  const { apiKeys, instanceId, conversationId, provider, model, abortSignal } = options;
  const audit = createAuditLogger("spawnTask", options.agentId, conversationId);
  const { spawnTask: _drop, ...isolatedTools } = subAgentTools;
  void _drop;
  return tool({
    description: SPAWN_TASK_DESCRIPTION,
    inputSchema: z.object({
      task: z.string().describe(TASK_DESCRIBE),
      label: z.string().nullable().optional().describe(LABEL_DESCRIBE),
    }),
    execute: async ({ task, label }) => {
      const taskLabel = label ?? task.slice(0, 50);

      try {
        const response = await chat(
          {
            tier: "standard",
            apiKeys,
            provider,
            model,
            abortSignal,
            // The task is the user message only: the system prompt and the tool
            // definitions stay the same for every delegation, so a provider
            // reads that prefix from its cache instead of writing it anew.
            system: `You are a specialized agent. Execute the task in the user message precisely and completely.

Rules:
- Use the available tools when necessary
- Reply in the same language as the task
- Be concise yet complete in the result
- Do not ask for clarification: act on the information provided
- You cannot delegate further: the spawnTask tool is NOT available in this context`,
            messages: [{ role: "user", content: task }],
            tools: isolatedTools,
            maxSteps: 10,
          },
          { instanceId, agentId: options.agentId, conversationId, callType: "service", purpose: "sub_task" },
        );

        requireAnswer(providerOutcome(response.steps));
        const toolsUsed = response.steps.flatMap((s) => s.toolCalls.map((tc) => tc.toolName));
        audit.log({
          action: "agent.spawn",
          details: { label: taskLabel, taskPreview: auditPreview(task), toolsUsed },
          success: true,
          durationMs: response.durationMs,
        });

        return {
          success: true,
          result: response.text,
          toolsUsed,
        };
      } catch (err) {
        const message = errMsg(err);
        audit.log({
          action: "agent.spawn",
          details: { label: taskLabel, taskPreview: auditPreview(task) },
          success: false,
          error: message,
        });
        return {
          success: false,
          result: null,
          error: message,
        };
      }
    },
  });
}
