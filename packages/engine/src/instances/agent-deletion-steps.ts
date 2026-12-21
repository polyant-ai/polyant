// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Extension point for agent deletion. Downstream distributions that keep
 * agent-keyed data of their own register a step here, and `deleteInstance`
 * runs it inside the deletion transaction. The core deletion code stays
 * unchanged.
 *
 * A step runs in the same transaction as the deletion, after the slug lock is
 * held, so a step that throws rolls the whole deletion back. A step receives
 * the agent's slug and UUID. It must batch its own work when it can touch
 * many rows, since the pool's statement timeout bounds each statement.
 *
 * Phases:
 * - `beforeHistory`: the agent's conversations, memories and documents still
 *   exist, so a step can select by the conversation ids of the agent.
 * - `afterHistory`: the history is gone, and only the agent row is left to delete.
 *
 * Steps run in registration order within a phase. Registration happens at
 * module load; `registerAgentDeletionStep` returns a function that removes the
 * step again.
 */

import type { DbTransaction } from "../database/client.js";
import type { InstanceSlug, InstanceUuid } from "./identifiers.js";

export type AgentDeletionPhase = "beforeHistory" | "afterHistory";

export interface AgentDeletionStep {
  phase: AgentDeletionPhase;
  run(
    tx: DbTransaction,
    agent: { slug: InstanceSlug; agentId: InstanceUuid },
  ): Promise<void>;
}

const steps: AgentDeletionStep[] = [];

export function registerAgentDeletionStep(step: AgentDeletionStep): () => void {
  steps.push(step);
  return () => {
    const at = steps.indexOf(step);
    if (at !== -1) steps.splice(at, 1);
  };
}

export async function runAgentDeletionSteps(
  phase: AgentDeletionPhase,
  tx: DbTransaction,
  agent: { slug: InstanceSlug; agentId: InstanceUuid },
): Promise<void> {
  for (const step of [...steps]) {
    if (step.phase === phase) await step.run(tx, agent);
  }
}
