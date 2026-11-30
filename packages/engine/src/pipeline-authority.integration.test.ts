// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The turn's authority fences the transaction that saves it, against a real
 * database: when the fence says the authority is lost, the messages and the
 * conversation state the turn would have saved are rolled back together, and
 * the turn fails with `AuthorityLostError`. A control turn whose fence passes
 * writes both. Self-skips without a database; CI_REQUIRE_DB makes an absent one
 * a failure there.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: async () => undefined }));

import { queryClient } from "./database/client.js";
import type { DbTransaction } from "./database/client.js";
import { resolveDatabaseAvailability } from "./database/test-db.js";
import { conversationStore } from "./conversations/index.js";
import { ConversationStateBuffer } from "./conversations/state.buffer.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { runPipelinePost, type PipelineContext } from "./pipeline.js";
import { AuthorityLostError, type TurnAuthority } from "./channels/turn-authority.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-authority-fence";
const AGENT = asInstanceSlug(`${MARKER}-agent`);

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM conversation_state WHERE scope_key LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug = ${AGENT}`;
}

function authorityFencing(passes: boolean): TurnAuthority & { fence: ReturnType<typeof vi.fn> } {
  return {
    signal: new AbortController().signal,
    valid: () => true,
    admit: async () => true,
    fence: vi.fn(async (_tx: DbTransaction) => passes),
    deliver: (send) => send(async () => undefined),
  };
}

/** The post-response phase of a turn that wrote `ticket` into its state, under `authority`. */
async function finishTurn(conversationId: string, authority: TurnAuthority): Promise<void> {
  await conversationStore.ensureConversation(conversationId, AGENT, { channel: "web" });
  const stateBuffer = await ConversationStateBuffer.load(conversationId, AGENT);
  stateBuffer.api().set("ticket", "T-1");
  const ctx: PipelineContext = {
    pipelineStart: Date.now(),
    messageId: randomUUID(),
    instanceId: AGENT,
    conversationId,
    conversationSummary: undefined,
    contextPrompt: undefined,
    channelIdentity: { channel: "web", channelId: conversationId },
    stateBuffer,
    history: undefined,
    isFirstTurn: true,
    instanceConfig: { memoryEnabled: false, attachmentStorageEnabled: false, langsmith: { enabled: false } } as PipelineContext["instanceConfig"],
    langsmith: undefined,
    userAttachments: undefined,
    isAutoTaskTurn: false,
    inboundMetadata: undefined,
    authority,
  };
  await runPipelinePost({
    ctx,
    contextPrepMs: 0,
    messageText: "open a ticket",
    channel: "web",
    resultText: "Ticket T-1 opened.",
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
  });
}

async function messageRoles(conversationId: string): Promise<string[]> {
  const rows = await queryClient<{ role: string }[]>`
    SELECT role FROM conversation_messages WHERE conversation_id = ${conversationId} ORDER BY created_at`;
  return rows.map((r) => r.role);
}

async function storedState(conversationId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await queryClient<{ data: Record<string, unknown> }[]>`
    SELECT data FROM conversation_state WHERE scope_key = ${conversationId}`;
  return rows[0]?.data;
}

describe.skipIf(!DB_AVAILABLE)("turn authority fence on save (integration)", () => {
  beforeAll(async () => {
    await teardown();
    await queryClient`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${AGENT}, 'authority fence', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1))`;
  });

  afterAll(teardown);

  it("saves the turn and its state when the fence passes", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;
    const authority = authorityFencing(true);

    await finishTurn(conversationId, authority);

    expect(authority.fence).toHaveBeenCalledTimes(1);
    expect(await messageRoles(conversationId)).toEqual(["user", "assistant"]);
    expect(await storedState(conversationId)).toMatchObject({ ticket: "T-1" });
  });

  it("rolls the turn and its state back, and fails it, when the fence finds the authority lost", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;
    const authority = authorityFencing(false);

    await expect(finishTurn(conversationId, authority)).rejects.toBeInstanceOf(AuthorityLostError);

    expect(authority.fence).toHaveBeenCalledTimes(1);
    expect(await messageRoles(conversationId)).toEqual([]);
    expect(await storedState(conversationId)).toBeUndefined();
  });
});
