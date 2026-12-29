// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which conversation of the target an in-process agent call belongs to, with
 * the real context preparation and save against a database. The handler runs
 * those two phases and a canned reply stands in for the model. A call made from one conversation of the caller must never load
 * what a call from another one said.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";

const seen: Array<{ history: ModelMessage[] | undefined; conversationId: string }> = [];

vi.mock("../../utils/title-generator.js", () => ({ generateConversationTitle: async () => undefined }));
vi.mock("../../memory/index.js", () => ({ extractMemories: async () => [] }));

import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { runPipelinePost, runPipelinePre } from "../../pipeline.js";
import { drainBackgroundTurns } from "../background-turns.js";
import type { IncomingMessage } from "../types.js";
import { AgentChannelAdapter } from "./agent.adapter.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const AGENT = asInstanceSlug("itest-agent-call-target");

async function handleMessage(msg: IncomingMessage) {
  const abortSignal = new AbortController().signal;
  const { ctx, contextPrepMs, messageText } = await runPipelinePre(msg, undefined, abortSignal);
  seen.push({ history: ctx.history, conversationId: ctx.conversationId });
  const { finalText } = await runPipelinePost({
    ctx,
    contextPrepMs,
    messageText,
    channel: msg.channelType,
    resultText: `noted: ${messageText}`,
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
    abortSignal,
  });
  return { text: finalText };
}

describe.skipIf(!DB_AVAILABLE)("agent channel conversations (integration)", () => {
  const adapter = new AgentChannelAdapter();
  const call = (callerConversationId: string, prompt: string) =>
    adapter.dispatch({ targetInstanceId: AGENT, prompt, callerSlug: "front", callerConversationId, depth: 1 });

  beforeAll(async () => {
    await queryClient`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${AGENT}, 'agent call target', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1))`;
    await adapter.initialize(handleMessage);
  });

  afterAll(async () => {
    await drainBackgroundTurns(10_000);
    await queryClient`DELETE FROM conversations WHERE instance_id = ${AGENT}`;
    await queryClient`DELETE FROM instances WHERE slug = ${AGENT}`;
  });

  it("keeps calls made from different caller conversations apart, and continues the same one", async () => {
    const alice = `front:telegram:${randomUUID()}`;
    const bob = `front:telegram:${randomUUID()}`;

    await call(alice, "Customer Alice, card ending 4242");
    await call(bob, "Customer Bob asks for opening hours");
    await call(alice, "And the second request");

    const [first, second, third] = seen;
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(JSON.stringify(second.history ?? [])).not.toContain("4242");
    expect(third.conversationId).toBe(first.conversationId);
    expect(JSON.stringify(third.history)).toContain("4242");
    expect(JSON.stringify(third.history)).not.toContain("Bob");
  });
});
