// SPDX-License-Identifier: AGPL-3.0-or-later

import { chunkText } from "./chunker.js";
import { enqueueJob, registerJobKind } from "../background/jobs.js";
import {
  getDocument,
  getDocumentFilename,
  hashContent,
  insertChunksAndFinalize,
  touchDocument,
  updateDocumentStatus,
} from "./store.js";
import { embedMany, resolveEmbeddingContext } from "../embeddings-gateway/index.js";
import { type InstanceSlug } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { errMsg } from "../utils/error.js";

const log = createLogger();

/**
 * Documents one process indexes at once. A bundle import queues every
 * document together, and each pass holds its embeddings in memory (about
 * 30 KB per chunk at 1024 dimensions) and keeps provider calls in flight; the
 * rest wait their turn.
 */
const MAX_CONCURRENT_INGESTIONS = 4;

/** Indexing one document, for the text whose hash is `textHash`. */
export interface KnowledgeIndexJob {
  documentId: string;
  textHash: string;
}

export const KNOWLEDGE_INDEX_JOB = "knowledge.index";

/**
 * Index the document if it still holds the text the job was queued for. The
 * text is read from the row, so a job that runs late, or twice, indexes what
 * the document holds now or nothing: a job for replaced text is superseded by
 * the job queued with the new text.
 */
async function runIndexJob(job: KnowledgeIndexJob, signal: AbortSignal): Promise<void> {
  const doc = await getDocument(job.documentId);
  if (!doc || hashContent(doc.rawContent) !== job.textHash) {
    log.info("knowledge", `Skipped doc ${job.documentId}: replaced or deleted before it was indexed`);
    return;
  }
  await processDocument(doc.id, doc.instanceId, doc.rawContent, signal);
}

registerJobKind<KnowledgeIndexJob>({
  kind: KNOWLEDGE_INDEX_JOB,
  concurrency: MAX_CONCURRENT_INGESTIONS,
  maxAttempts: 3,
  run: (job, ctx) => runIndexJob(job, ctx.signal),
  // Only while the document still holds the text that failed: a failure for
  // replaced text says nothing about the document.
  onFailed: async (job, err) => {
    await updateDocumentStatus(job.documentId, "error", { errorMessage: errMsg(err), textHash: job.textHash });
  },
  // A queued document is not abandoned: the recovery must not fail it.
  whileWaiting: (job) => touchDocument(job.documentId),
});

/**
 * Queue the indexing of a document that now holds `text`. Every path that
 * writes a document's text calls this once the write is stored.
 */
export async function enqueueDocumentIndexing(documentId: string, text: string): Promise<void> {
  const job: KnowledgeIndexJob = { documentId, textHash: hashContent(text) };
  await enqueueJob(KNOWLEDGE_INDEX_JOB, job, { dedupeKey: documentId });
}

/**
 * Process a document: chunk the text, generate embeddings, store chunks.
 * Runs as a `knowledge.index` job; a failure is thrown to the job, which
 * marks the document once it will not run again.
 *
 * Every write is tied to `textContent`: the pass reports on the document and
 * replaces its chunks only while the document still holds that text. A pass
 * whose text was replaced meanwhile (the document was written again) stops
 * without touching it and returns `superseded`; the pass for the new text
 * owns the document. The old chunks stay searchable until the new set
 * replaces them in one transaction; if that fails, the document is set to
 * "error" (never "ready" with incomplete data).
 *
 * The document's filename is prepended to the first chunk so the title
 * contributes to both the embedding and the FTS tokens — otherwise a chunk
 * whose body never repeats the document's subject loses retrieval relevance
 * against chunks that mention the surrounding context but not that subject.
 */
export async function processDocument(
  docId: string,
  instanceId: InstanceSlug,
  textContent: string,
  signal?: AbortSignal,
): Promise<{ chunkCount: number; superseded?: true }> {
  const textHash = hashContent(textContent);
  const superseded = () => {
    log.info("knowledge", `Skipped doc ${docId}: replaced or deleted while it was being indexed`);
    return { chunkCount: 0, superseded: true as const };
  };
  if (!(await updateDocumentStatus(docId, "processing", { textHash }))) return superseded();

  const chunks = chunkText(textContent);

  // Prepend the document title to the first chunk so it contributes to the
  // embedding and FTS tokens (see processDocument docstring).
  const filename = chunks.length > 0 ? ((await getDocumentFilename(docId)) ?? "") : "";
  const titlePrefix = filename ? `# ${filename}\n\n` : "";

  const chunkContents = chunks.map((c, i) =>
    i === 0 && titlePrefix ? `${titlePrefix}${c.content}` : c.content,
  );

  // Resolve the provider-aware embedding context once for the whole document.
  const ctx = await resolveEmbeddingContext(instanceId);

  // Generate embeddings in batches
  const BATCH_SIZE = 100;
  const allEmbeddings: number[][] = [];

  for (let i = 0; i < chunkContents.length; i += BATCH_SIZE) {
    signal?.throwIfAborted();
    const batch = chunkContents.slice(i, i + BATCH_SIZE);
    const embeddings = await embedMany(batch, ctx);
    allEmbeddings.push(...embeddings);
    // Still alive: the stuck-document recovery fails rows nobody touches.
    await touchDocument(docId);
  }

  // Build chunk records with absolute cumulative chunkIndex (array index, not per-batch)
  const chunkRecords = chunkContents.map((content, i) => ({
    documentId: docId,
    instanceId,
    content,
    embedding: allEmbeddings[i],
    chunkIndex: i,
  }));

  // Replace the chunks + mark document as "ready" atomically in a transaction
  const inserted = await insertChunksAndFinalize(
    docId,
    chunkRecords,
    ctx.dimensions,
    ctx.providerName,
    textHash,
  );
  if (inserted === null) return superseded();

  log.info("knowledge", `Processed doc ${docId}: ${inserted} chunks embedded`);
  return { chunkCount: inserted };
}
