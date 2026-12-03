// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import { asInstanceSlug } from "../instances/identifiers.js";

const store = vi.hoisted(() => ({
  hashContent: (text: string) => `hash:${text}`,
  getDocumentFilename: vi.fn(),
  insertChunksAndFinalize: vi.fn(),
  updateDocumentStatus: vi.fn(),
  touchDocument: vi.fn(),
  getDocument: vi.fn(),
}));
vi.mock("./store.js", () => store);
vi.mock("./chunker.js", () => ({
  chunkText: () => Array.from({ length: 250 }, (_, i) => ({ content: `chunk ${i}` })),
}));
const embedMany = vi.hoisted(() => vi.fn(async (batch: string[]) => batch.map(() => [0.1])));
vi.mock("../embeddings-gateway/index.js", () => ({
  embedMany,
  resolveEmbeddingContext: async () => ({ dimensions: 1536, providerName: "openai" }),
}));

import { enqueueDocumentIndexing, KNOWLEDGE_INDEX_JOB, processDocument } from "./ingestion.js";
import { inProcessJobBackend, jobKind, setJobBackend } from "../background/jobs.js";

beforeEach(() => {
  vi.clearAllMocks();
  store.getDocumentFilename.mockResolvedValue("a.txt");
  store.updateDocumentStatus.mockResolvedValue(true);
  store.touchDocument.mockResolvedValue(undefined);
  store.insertChunksAndFinalize.mockResolvedValue(250);
});

describe("processDocument", () => {
  // The recovery fails a document nobody touched for minutes. A long document
  // embedded in many batches has to keep saying it is alive, or another
  // replica's recovery would fail it mid-ingestion.
  it("reports progress after every embedding batch", async () => {
    await processDocument("doc-1", asInstanceSlug("agent-a"), "text");

    expect(embedMany).toHaveBeenCalledTimes(3);
    expect(store.touchDocument).toHaveBeenCalledTimes(3);
    expect(store.touchDocument).toHaveBeenCalledWith("doc-1");
  });

  // A job whose lease was lost must stop before it writes more.
  it("stops before the next embedding batch once aborted", async () => {
    const controller = new AbortController();
    embedMany.mockImplementationOnce(async (batch: string[]) => {
      controller.abort(new Error("lease lost"));
      return batch.map(() => [0.1]);
    });

    await expect(processDocument("doc-1", asInstanceSlug("agent-a"), "text", controller.signal)).rejects.toThrow(
      "lease lost",
    );
    expect(embedMany).toHaveBeenCalledTimes(1);
    expect(store.insertChunksAndFinalize).not.toHaveBeenCalled();
  });
});

describe("knowledge.index job", () => {
  const job = () => jobKind(KNOWLEDGE_INDEX_JOB)!;
  const signal = new AbortController().signal;

  // A job can run late: the document may hold other text by then, and the job
  // queued with that text owns it.
  it("indexes nothing when the document holds other text than the job was queued for", async () => {
    store.getDocument.mockResolvedValue({ id: "doc-1", instanceId: "agent-a", rawContent: "newer" });

    await job().run({ documentId: "doc-1", textHash: "hash:older" }, { signal });

    expect(embedMany).not.toHaveBeenCalled();
    expect(store.updateDocumentStatus).not.toHaveBeenCalled();
  });

  it("indexes the text the document holds when it is the text the job was queued for", async () => {
    store.getDocument.mockResolvedValue({ id: "doc-1", instanceId: "agent-a", rawContent: "text" });

    await job().run({ documentId: "doc-1", textHash: "hash:text" }, { signal });

    expect(store.insertChunksAndFinalize).toHaveBeenCalledWith("doc-1", expect.any(Array), 1536, "openai", "hash:text");
  });

  it("indexes nothing for a deleted document", async () => {
    store.getDocument.mockResolvedValue(undefined);

    await job().run({ documentId: "doc-1", textHash: "hash:text" }, { signal });

    expect(embedMany).not.toHaveBeenCalled();
  });

  // The failure lands where the person who added the document looks, and only
  // while the document still holds the text that failed.
  it("marks the document failed with the reason, for the text it failed on", async () => {
    await job().onFailed!({ documentId: "doc-1", textHash: "hash:text" }, new Error("provider unavailable"));

    expect(store.updateDocumentStatus).toHaveBeenCalledWith("doc-1", "error", {
      errorMessage: "provider unavailable",
      textHash: "hash:text",
    });
  });

  it("queues the indexing under the document's id with the hash of its text", async () => {
    const enqueued: unknown[] = [];
    setJobBackend({ enqueue: async (kind, payload, opts) => void enqueued.push([kind.kind, payload, opts]) });
    try {
      await enqueueDocumentIndexing("doc-1", "text");
    } finally {
      setJobBackend(inProcessJobBackend());
    }

    expect(enqueued).toEqual([[KNOWLEDGE_INDEX_JOB, { documentId: "doc-1", textHash: "hash:text" }, { dedupeKey: "doc-1" }]]);
  });
});
