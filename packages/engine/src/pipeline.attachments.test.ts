// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * An inbound attachment is stored in the agent's bucket as part of persisting
 * the turn. When that upload failed — a bucket policy scoped to another prefix,
 * a wrong region, revoked credentials, a transient S3 error — the whole
 * persistence step threw: the user's message and the reply the contact had
 * already received were missing from the conversation, and the next turn ran
 * without them.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockUploadAttachment, mockAppendMessages, mockSetMessageAttachments } = vi.hoisted(() => ({
  mockUploadAttachment: vi.fn(),
  mockAppendMessages: vi.fn(async (_conversationId: string, _rows: unknown[]) => undefined),
  mockSetMessageAttachments: vi.fn(async (_conversationId: string, _messageId: string, _metas: unknown[]) => true),
}));

vi.mock("./attachments/agent-storage.js", () => ({ uploadAttachment: mockUploadAttachment }));
vi.mock("./conversations/index.js", () => ({
  conversationStore: {
    appendMessages: mockAppendMessages,
    setMessageAttachments: mockSetMessageAttachments,
    updateTitle: vi.fn(async () => undefined),
    getConversation: vi.fn(async () => null),
    getTitle: vi.fn(async () => "t"),
    clearContextPrompt: vi.fn(async () => undefined),
  },
}));
vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: vi.fn(async () => undefined) }));
vi.mock("./memory/index.js", () => ({ extractMemories: vi.fn(async () => undefined) }));
// runPipelinePost runs the post-response hooks and records a trace first.
vi.mock("./hooks/hooks.store.js", () => ({ getEnabledHooks: vi.fn(async () => []) }));
vi.mock("./hooks/hook-registry.js", () => ({ getHookRegistry: vi.fn(() => new Map()) }));
vi.mock("./analytics/trace.store.js", () => ({ traceStore: { record: vi.fn() } }));
vi.mock("./hooks/hook-runner.js", () => ({
  runHooks: vi.fn(async () => []),
  firstHalt: vi.fn(),
  firstReplaceResponse: vi.fn(),
  firstRegenerate: vi.fn(),
  collectInjectContext: vi.fn(() => []),
  hookProvenance: vi.fn(() => undefined),
}));

import { persistTurn, runPipelinePost, type PipelineContext } from "./pipeline.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { runWithTurnAuthority, type TurnAuthority } from "./channels/turn-authority.js";

function respond(attachments: { data: Buffer; mimeType: string }[]): Promise<boolean> {
  return persistTurn({
    conversationId: "shop:whatsapp:+39",
    instanceId: asInstanceSlug("shop"),
    userMessage: "ecco la foto",
    assistantResponse: "Ricevuta, grazie",
    userAttachments: attachments.map((a) => ({ type: "image" as const, ...a })),
  });
}

/** The attachments recorded on the user row once their uploads settled, or undefined when none was. */
async function storedAttachments(): Promise<unknown[] | undefined> {
  await drainBackgroundTurns(1_000);
  const [, [userRow]] = mockAppendMessages.mock.calls[0] as [string, { id?: string }[]];
  const call = mockSetMessageAttachments.mock.calls.find(([, id]) => id === userRow.id);
  return call?.[2];
}

const rolesWritten = () => mockAppendMessages.mock.calls.flatMap(([, rows]) => (rows as { role: string }[]).map((r) => r.role));

describe("persistTurn — attachment storage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("persists the turn without the attachment when its upload fails", async () => {
    mockUploadAttachment.mockRejectedValue(Object.assign(new Error("denied on attachments/shop/shop:whatsapp:+39/a.jpg"), { name: "AccessDenied" }));

    await respond([{ data: Buffer.from("jpeg"), mimeType: "image/jpeg" }]);

    expect(rolesWritten()).toEqual(["user", "assistant"]);
    expect(await storedAttachments()).toBeUndefined();
  });

  it("keeps the attachments that did upload when another one fails", async () => {
    const stored = { type: "image", mimeType: "image/png", s3Key: "attachments/shop/c/b.png", sizeBytes: 3 };
    mockUploadAttachment
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(stored);

    await respond([
      { data: Buffer.from("jpeg"), mimeType: "image/jpeg" },
      { data: Buffer.from("png"), mimeType: "image/png" },
    ]);

    expect(rolesWritten()).toEqual(["user", "assistant"]);
    expect(await storedAttachments()).toEqual([stored]);
  });

  // The reply waits on the save, and past the point of no return nothing can
  // cancel the turn: an upload on that path held the reply and the contact's
  // next messages for as long as S3 took, up to minutes with its retries.
  it("saves the turn without waiting for the upload, then records what it stored", async () => {
    const stored = { type: "image", mimeType: "image/jpeg", s3Key: "attachments/shop/c/a.jpg", sizeBytes: 4 };
    let finishUpload!: () => void;
    mockUploadAttachment.mockImplementation(() => new Promise((resolve) => (finishUpload = () => resolve(stored))));

    const saved = await Promise.race([
      respond([{ data: Buffer.from("jpeg"), mimeType: "image/jpeg" }]).then(() => "saved"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting on the upload"), 200)),
    ]);

    expect(saved).toBe("saved");
    expect(rolesWritten()).toEqual(["user", "assistant"]);
    const [, [userRow]] = mockAppendMessages.mock.calls[0] as [string, { id?: string; attachments?: unknown }[]];
    expect(userRow.attachments).toBeUndefined();
    finishUpload();
    expect(await storedAttachments()).toEqual([stored]);
  });

  it("records nothing on the saved row when the turn's authority was lost during the upload", async () => {
    let valid = true;
    mockUploadAttachment.mockImplementation(async () => {
      valid = false; // the lease runs out during the upload
      return { type: "image", s3Key: "attachments/shop/c/a.jpg" };
    });
    const authority = { valid: () => valid } as unknown as TurnAuthority;

    await runWithTurnAuthority(authority, () => respond([{ data: Buffer.from("jpeg"), mimeType: "image/jpeg" }]));

    expect(await storedAttachments()).toBeUndefined();
  });

  it("does not log the S3 message, which carries the conversation id", async () => {
    mockUploadAttachment.mockRejectedValue(Object.assign(new Error("denied on attachments/shop/shop:whatsapp:+39/a.jpg"), { name: "AccessDenied" }));

    await respond([{ data: Buffer.from("jpeg"), mimeType: "image/jpeg" }]);

    expect(process.stderr.write).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(process.stderr.write).mock.calls)).not.toContain("+39");
  });
});

/**
 * Keeping the files a user sends is the agent's explicit choice. Before the
 * switch existed, configuring a bucket for the agent was enough for every
 * inbound photo and document to be copied there, with nothing to say so.
 */
describe("runPipelinePost — attachment storage is opt-in", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUploadAttachment.mockResolvedValue({ type: "image", s3Key: "attachments/shop/c/a.jpg" });
  });

  function ctx(attachmentStorageEnabled: boolean): PipelineContext {
    return {
      pipelineStart: 0,
      messageId: "00000000-0000-4000-8000-000000000001",
      instanceId: asInstanceSlug("shop"),
      conversationId: "shop:whatsapp:+39",
      conversationSummary: undefined,
      contextPrompt: undefined,
      channelIdentity: undefined,
      stateBuffer: undefined,
      history: undefined,
      isFirstTurn: true,
      instanceConfig: { attachmentStorageEnabled, langsmith: { enabled: false } } as PipelineContext["instanceConfig"],
      langsmith: undefined,
      userAttachments: [{ type: "image", data: Buffer.from("jpeg"), mimeType: "image/jpeg" }],
      isAutoTaskTurn: false,
      inboundMetadata: undefined,
    };
  }

  const post = (c: PipelineContext) =>
    runPipelinePost({
      ctx: c,
      contextPrepMs: 1,
      messageText: "ecco la foto",
      channel: "whatsapp",
      resultText: "Ricevuta",
      usage: { promptTokens: 0, completionTokens: 0 },
      durationMs: 0,
      toolBuildingMs: 0,
      isStreaming: false,
    });

  it("does not upload an inbound attachment for an agent that has not opted in", async () => {
    await post(ctx(false));

    expect(rolesWritten()).toEqual(["user", "assistant"]);
    expect(mockUploadAttachment).not.toHaveBeenCalled();
  });

  it("says the turn was saved, and that an automated task's was not", async () => {
    expect((await post(ctx(false))).saved).toBe(true);
    const task = await runPipelinePost({
      ctx: { ...ctx(false), isAutoTaskTurn: true },
      contextPrepMs: 1,
      messageText: "### Task:\nGenerate a title",
      channel: "whatsapp",
      resultText: "Title",
      usage: { promptTokens: 0, completionTokens: 0 },
      durationMs: 0,
      toolBuildingMs: 0,
      isStreaming: false,
    });
    expect(task.saved).toBe(false);
  });

  it("uploads it once the agent has opted in", async () => {
    await post(ctx(true));

    expect(rolesWritten()).toEqual(["user", "assistant"]);
    expect(mockUploadAttachment).toHaveBeenCalledOnce();
  });
});
