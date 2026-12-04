// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The files a user message came with are copied to the agent's bucket by a
 * job that names the message; the bytes are its input. A job that runs again
 * once the copies are recorded, or for a deleted conversation, stores nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockStore, mockUpload } = vi.hoisted(() => ({
  mockStore: { getMessagesById: vi.fn(), setMessageAttachments: vi.fn(async () => true) },
  mockUpload: vi.fn(),
}));

vi.mock("../conversations/index.js", () => ({ conversationStore: mockStore }));
vi.mock("./agent-storage.js", () => ({ uploadAttachment: mockUpload }));

import { ATTACHMENT_COPY_JOB, enqueueAttachmentCopy, type AttachmentCopyJob } from "./copy-job.js";
import { jobKind } from "../background/jobs.js";
import { drainBackgroundTurns } from "../channels/background-turns.js";

const target = { conversationId: "c1", instanceId: "shop", messageId: "u1" };
const userRow = (attachments: unknown) => ({ id: "u1", role: "user", content: "", metadata: null, attachments });
const run = (job: AttachmentCopyJob, input?: Buffer) => jobKind(ATTACHMENT_COPY_JOB)!.run(job, { signal: new AbortController().signal, input });

describe("attachment.copy job", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.getMessagesById.mockResolvedValue([userRow(null)]);
    mockUpload.mockImplementation(async (data: Buffer, opts: { fileName?: string }) => ({ type: "image", s3Key: `k/${opts.fileName}`, sizeBytes: data.length }));
  });

  it("copies every file with bytes, in order, and records the copies on the message", async () => {
    await enqueueAttachmentCopy(target, [
      { type: "image", fileName: "a.jpg", data: Buffer.from("aaaa") },
      { type: "file", fileName: "link-only.pdf" },
      { type: "image", fileName: "b.png", data: Buffer.from("bb") },
    ]);
    await drainBackgroundTurns(1_000);

    expect(mockUpload.mock.calls.map(([data, opts]) => [String(data), opts.fileName])).toEqual([["aaaa", "a.jpg"], ["bb", "b.png"]]);
    expect(mockStore.setMessageAttachments).toHaveBeenCalledWith("c1", "u1", [
      { type: "image", s3Key: "k/a.jpg", sizeBytes: 4 },
      { type: "image", s3Key: "k/b.png", sizeBytes: 2 },
    ]);
  });

  it("queues nothing when no file has bytes", async () => {
    await enqueueAttachmentCopy(target, [{ type: "file", fileName: "link-only.pdf" }]);
    await drainBackgroundTurns(1_000);

    expect(mockStore.getMessagesById).not.toHaveBeenCalled();
  });

  it("stores nothing again once the message has its copies", async () => {
    mockStore.getMessagesById.mockResolvedValue([userRow([{ type: "image", s3Key: "k/a.jpg" }])]);

    await run({ ...target, files: [{ type: "image", fileName: "a.jpg", size: 4 }] }, Buffer.from("aaaa"));

    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockStore.setMessageAttachments).not.toHaveBeenCalled();
  });

  it("stores nothing for a message that is gone", async () => {
    mockStore.getMessagesById.mockResolvedValue([]);

    await run({ ...target, files: [{ type: "image", fileName: "a.jpg", size: 4 }] }, Buffer.from("aaaa"));

    expect(mockUpload).not.toHaveBeenCalled();
  });
});
