// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A Room cycle and a webhook trigger, from their own entry points to the model
 * call: the call is traced in the agent's LangSmith project, and the call and
 * the hook runs are filed under the reply the turn saved, where the panel's
 * message details read them. Only the provider SDK's model and the client that
 * sends LangSmith runs are replaced. Self-skips without a migrated database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { model, runs } = vi.hoisted(() => ({
  model: { finish: "stop" as "stop" | "content-filter" },
  runs: [] as { session_name?: string; run_type: string }[],
}));

vi.mock("@ai-sdk/openai", async () => {
  const { MockLanguageModelV4 } = await import("ai/test");
  const create = () =>
    new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "Handled." }],
        finishReason: { unified: model.finish, raw: model.finish },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 4, text: 4, reasoning: 0 },
        },
        warnings: [],
      }),
    });
  return { createOpenAI: () => Object.assign(create, { responses: create, chat: create }) };
});
vi.mock("langsmith", async (importOriginal) => {
  const original = await importOriginal<typeof import("langsmith")>();
  return {
    ...original,
    Client: class extends original.Client {
      override async createRun(run: Parameters<InstanceType<typeof original.Client>["createRun"]>[0]) {
        runs.push(run);
      }
      override async updateRun() {}
    },
  };
});
// A new conversation's title is a second model call, made after the turn.
vi.mock("../utils/title-generator.js", () => ({ generateConversationTitle: vi.fn(async () => undefined) }));

import { aiLogger } from "../ai-gateway/logger.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";
import { conversationStore } from "../conversations/index.js";
import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { _registerHookForTests, _resetHookRegistryForTests } from "../hooks/hook-registry.js";
import { createHook } from "../hooks/hooks.store.js";
import { asInstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import { SECRET_KEYS, setSecret } from "../instances/secrets.store.js";
import { createInstanceWithDefaults, updateInstance } from "../instances/store.js";
import { executeRoomCycle } from "../room/room-engine.js";
import { insertEvent } from "../webhooks/webhook-backlog.store.js";
import { triggerConversation } from "../webhooks/webhook-engine.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug("itest-direct-turn");
const DEFINITION = "00000000-0000-4000-8000-000000000001";

let agentId: InstanceUuid;

async function runRoom(): Promise<void> {
  await insertEvent(agentId, null, { text: "Anything new?" });
  await executeRoomCycle(
    { id: "room", instanceId: agentId, enabled: true, prompt: "Run the room.", outboundChannel: null, outboundTarget: null, conversationId: null },
    SLUG,
    "itest-direct-turn-owner",
    new AbortController().signal,
  );
}

async function runWebhook(): Promise<void> {
  await triggerConversation(
    agentId,
    SLUG,
    {
      id: DEFINITION, eventSourceId: DEFINITION, name: "Order", matchingPrompt: "", interpretationPrompt: "",
      action: "conversation", contextPrompt: "Handle the order.", outboundChannel: null, outboundTarget: null, enabled: true,
    },
    {},
  );
}

/** What the panel shows for the one reply the turn saved. */
async function savedReply() {
  await drainBackgroundTurns(10_000);
  await aiLogger.flush();
  const replies = await queryClient<{ id: string; conversation_id: string }[]>`
    SELECT m.id, m.conversation_id FROM conversation_messages m JOIN conversations c USING (conversation_id)
    WHERE c.instance_id = ${SLUG} AND m.role = 'assistant'`;
  expect(replies).toHaveLength(1);
  return conversationStore.getMessageDebug(agentId, replies[0]!.conversation_id, replies[0]!.id);
}

describe.skipIf(!DB_AVAILABLE)("direct turns (integration)", () => {
  beforeAll(async () => {
    aiLogger.initialize(db);
    agentId = (await createInstanceWithDefaults({ slug: SLUG, name: "direct", provider: "openai", model: "gpt-4o-mini" })).id;
    await updateInstance(SLUG, { langsmithEnabled: true, langsmithProject: "direct-turns" });
    await setSecret(agentId, "openai_api_key", "sk-test");
    await setSecret(agentId, SECRET_KEYS.LANGSMITH_API_KEY, "ls-test");
    for (const event of ["message_received", "response_generated"] as const) {
      _registerHookForTests({ name: `note-${event}`, description: "Does nothing.", requiredSecrets: [], handler: async () => undefined });
      await createHook(agentId, { event, actionType: "function", actionConfig: { functionName: `note-${event}` } });
    }
  });

  beforeEach(async () => {
    model.finish = "stop";
    runs.length = 0;
    await queryClient`DELETE FROM conversations WHERE instance_id = ${SLUG}`;
  });

  afterAll(() => _resetHookRegistryForTests());

  it.each([
    ["Room cycle", runRoom],
    ["webhook trigger", runWebhook],
  ])("a %s traces its model call and files it, with its hooks, under the saved reply", async (_name, run) => {
    await run();

    // The turn's own call, and the model request it made.
    expect(runs.map((r) => [r.run_type, r.session_name])).toEqual([
      ["chain", "direct-turns"],
      ["llm", "direct-turns"],
    ]);
    // A hook run is recorded without waiting for it.
    await vi.waitFor(async () => {
      const path = (await savedReply())?.path;
      expect(path?.modelCalls.map((c) => c.callType)).toEqual(["conversation"]);
      expect(path?.hookRuns.map((h) => h.event)).toEqual(["message_received", "response_generated"]);
    });
  });

  it.each([
    ["Room cycle", runRoom],
    ["webhook trigger", runWebhook],
  ])("a %s the provider refused files its model call under the saved record", async (_name, run) => {
    model.finish = "content-filter";
    await run();

    expect((await savedReply())?.path?.modelCalls.map((c) => c.callType)).toEqual(["conversation"]);
  });
});
