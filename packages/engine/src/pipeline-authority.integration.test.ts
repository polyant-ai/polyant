// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The turn's authority fences the transaction that saves it, against a real
 * database: when the fence says the authority is lost, the messages and the
 * conversation state the turn would have saved are rolled back together, and
 * the turn fails with `AuthorityLostError`. A control turn whose fence passes
 * writes both. The fence runs first in that transaction, and what it writes
 * there rolls back with the rest. The state the `response_sent` hooks write
 * after the save is fenced the same way. Self-skips without a database; CI_REQUIRE_DB makes an absent one
 * a failure there.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { HookEvent, HookExecutionSummary, HookRunContext } from "./hooks/hook-types.js";

const hookBehaviour = vi.hoisted(() => ({
  responseSent: undefined as undefined | ((ctx: HookRunContext) => void),
}));

vi.mock("./hooks/hook-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hooks/hook-runner.js")>();
  return {
    ...actual,
    runHooks: async (event: HookEvent, _payload: unknown, ctx: HookRunContext): Promise<HookExecutionSummary[]> => {
      if (event === "response_sent") hookBehaviour.responseSent?.(ctx);
      return [];
    },
  };
});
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

function authorityFencing(
  fence: boolean | ((tx: DbTransaction) => Promise<boolean>),
): TurnAuthority & { fence: ReturnType<typeof vi.fn> } {
  return {
    signal: new AbortController().signal,
    valid: () => true,
    admit: async () => true,
    fence: vi.fn(typeof fence === "function" ? fence : async () => fence),
    deliver: (send) => send(async () => undefined),
    forCallee() { return this; },
    finish: async () => undefined,
  };
}

/** The post-response phase of a turn that wrote `ticket` into its state, under `authority`; resolves to its follow-up. */
async function finishTurn(
  conversationId: string,
  authority: TurnAuthority,
  assistantMessageId?: string,
): Promise<{ followUp?: Promise<void>; finalText: string }> {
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
  const { followUp, finalText } = await runPipelinePost({
    ctx,
    contextPrepMs: 0,
    messageText: "open a ticket",
    channel: "web",
    resultText: "Ticket T-1 opened.",
    assistantMessageId,
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
  });
  return { followUp, finalText };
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
  afterEach(() => {
    hookBehaviour.responseSent = undefined;
  });

  it("fences first in the transaction, before the state and the messages are written", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;
    const seen: unknown[] = [];
    const authority = authorityFencing(async (tx) => {
      seen.push(
        ...(await tx.execute(sql`
          SELECT (SELECT count(*)::int FROM conversation_messages WHERE conversation_id = ${conversationId}) AS messages,
                 (SELECT count(*)::int FROM conversation_state WHERE scope_key = ${conversationId}) AS state`)),
      );
      return true;
    });

    const { finalText } = await finishTurn(conversationId, authority);

    // First before any write; then once more after them, at the end of the save.
    expect(seen).toEqual([{ messages: 0, state: 0 }, { messages: 2, state: 1 }]);
    expect(authority.fence.mock.calls[1]![1]).toEqual({ completes: false });
    // The completing fence gets the reply the run then sends, as saved.
    expect(authority.fence.mock.calls[0]![1]).toEqual({ reply: finalText });
    expect(finalText).toBe("Ticket T-1 opened.");
    expect(await messageRoles(conversationId)).toEqual(["user", "assistant"]);
  });

  it("rolls back what the fence wrote in the transaction when a later write fails", async () => {
    const taken = `${MARKER}-${randomUUID()}`;
    await conversationStore.ensureConversation(taken, AGENT, { channel: "web" });
    const takenId = randomUUID();
    await conversationStore.appendMessages(taken, [{ id: takenId, role: "user", content: "x" }]);
    const conversationId = `${MARKER}-${randomUUID()}`;
    const authority = authorityFencing(async (tx) => {
      await tx.execute(sql`UPDATE conversations SET title = 'fenced' WHERE conversation_id = ${conversationId}`);
      return true;
    });

    await expect(finishTurn(conversationId, authority, takenId)).rejects.toThrow();

    const [row] = await queryClient<{ title: string | null }[]>`SELECT title FROM conversations WHERE conversation_id = ${conversationId}`;
    expect(row?.title).toBeNull();
    expect(await storedState(conversationId)).toBeUndefined();
  });

  it("fences the state the response_sent hooks write, and fails the follow-up when the authority is lost there", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;
    hookBehaviour.responseSent = (ctx) => ctx.state?.set("survey", "sent");
    let fences = 0;
    // The turn's save passes (its fence, then its final check); the hooks' write does not.
    const authority = authorityFencing(async () => ++fences <= 2);

    const { followUp } = await finishTurn(conversationId, authority);

    await expect(followUp).rejects.toBeInstanceOf(AuthorityLostError);
    expect(fences).toBe(3);
    // The save completes the run's deliveries; its final check and the later write only check the lease.
    expect(authority.fence.mock.calls.map((call) => call[1])).toEqual([
      { reply: "Ticket T-1 opened." },
      { completes: false },
      { completes: false },
    ]);
    const state = await storedState(conversationId);
    expect(state).toMatchObject({ ticket: "T-1" });
    expect(state).not.toHaveProperty("survey");
  });

  it("saves the turn and its state when the fence passes", async () => {
    const conversationId = `${MARKER}-${randomUUID()}`;
    const authority = authorityFencing(true);

    await finishTurn(conversationId, authority);

    // Before the writes, and the final check after them.
    expect(authority.fence).toHaveBeenCalledTimes(2);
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
