// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InstanceConfig } from "./config-resolver.js";
import type { LangSmithConfig } from "../ai-gateway/langsmith.js";

/** The agent's LangSmith tracing for a model call, when it has it on and a key set. */
export function langsmithOf(cfg: Pick<InstanceConfig, "langsmith">): LangSmithConfig | undefined {
  if (!cfg.langsmith.enabled || !cfg.langsmith.apiKey) return undefined;
  return {
    apiKey: cfg.langsmith.apiKey,
    project: cfg.langsmith.project ?? "default",
    region: cfg.langsmith.region,
    workspaceId: cfg.langsmith.workspaceId,
  };
}
