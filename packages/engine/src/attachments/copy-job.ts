// SPDX-License-Identifier: AGPL-3.0-or-later

import { enqueueJob, registerJobKind } from "../background/jobs.js";
import { conversationStore } from "../conversations/index.js";
import type { AttachmentMeta } from "../conversations/schema.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { uploadAttachment } from "./agent-storage.js";

const log = createLogger();

/** One inbound file to copy; its bytes travel as the job's input, after those of the files before it. */
export interface AttachmentCopyFile {
  type: "image" | "file" | "audio" | "video";
  mimeType?: string;
  fileName?: string;
  /** How many bytes of the job's input are this file's. */
  size: number;
}

/**
 * Copying the files a user message came with to the agent's bucket, and
 * recording the copies on that message. The payload names the message and
 * describes the files; their bytes are the job's input.
 */
export interface AttachmentCopyJob {
  conversationId: string;
  instanceId: string;
  messageId: string;
  files: AttachmentCopyFile[];
}

export const ATTACHMENT_COPY_JOB = "attachment.copy";

/** Messages whose files one process copies at once; the rest wait their turn. */
const MAX_CONCURRENT_COPIES = 16;

/**
 * Copy the message's files unless its copies are already recorded, and
 * record the ones stored. A job that runs again after its copies were
 * recorded, or for a message that is gone (its conversation was deleted),
 * stores nothing.
 *
 * No pre-check of the agent's storage: `uploadAttachment` answers `null` for
 * an agent with none configured, which is the ordinary case. Asking first
 * would read the same secrets twice and give the two reads a chance to
 * disagree. A failed upload (denied bucket policy, wrong region, revoked
 * credentials, a transient S3 error) costs that file its stored copy, not the
 * others. Only the error's name is logged: an S3 message carries the object
 * key, and the key carries the conversation id. Nothing is recorded when
 * nothing was stored: the column is nullable and an empty array would read as
 * "there were attachments, and none of them are here".
 */
async function runCopyJob(job: AttachmentCopyJob, input: Buffer | undefined): Promise<void> {
  const [message] = await conversationStore.getMessagesById(job.conversationId, [job.messageId]);
  if (!message) {
    log.info("pipeline", `Skipped the attachment copy for agent "${job.instanceId}": its message is gone`);
    return;
  }
  if (message.attachments) return;
  if (!input) {
    log.warn("pipeline", `Attachment copy for agent "${job.instanceId}" has no file bytes; nothing to store`);
    return;
  }

  let offset = 0;
  const parts = job.files.map((file) => {
    const data = input.subarray(offset, offset + file.size);
    offset += file.size;
    return { file, data };
  });
  const results: (AttachmentMeta | null)[] = await Promise.all(
    parts.map(({ file, data }) =>
      uploadAttachment(data, {
        type: file.type,
        mimeType: file.mimeType,
        fileName: file.fileName,
        instanceId: asInstanceSlug(job.instanceId),
        conversationId: job.conversationId,
      }).catch((err: unknown) => {
        log.warn(
          "pipeline",
          `Attachment upload failed for agent "${job.instanceId}" (${err instanceof Error ? err.name : "unknown error"}); the turn is saved without it`,
        );
        return null;
      }),
    ),
  );
  const stored = results.filter((r): r is AttachmentMeta => r != null);
  if (stored.length === 0) return;
  if (!(await conversationStore.setMessageAttachments(job.conversationId, job.messageId, stored))) {
    log.warn("pipeline", `Stored attachments for agent "${job.instanceId}" found no message to record them on`);
  }
}

registerJobKind<AttachmentCopyJob>({
  kind: ATTACHMENT_COPY_JOB,
  concurrency: MAX_CONCURRENT_COPIES,
  run: (job, ctx) => runCopyJob(job, ctx.input),
});

/**
 * Queue the copy of a saved user message's files. Files with no bytes are
 * left out; nothing is queued when none has any.
 */
export async function enqueueAttachmentCopy(
  target: { conversationId: string; instanceId: string; messageId: string },
  attachments: Array<{ type: AttachmentCopyFile["type"]; mimeType?: string; fileName?: string; data?: Buffer }>,
): Promise<void> {
  const withData = attachments.filter((att): att is typeof att & { data: Buffer } => !!att.data);
  if (withData.length === 0) return;
  const job: AttachmentCopyJob = {
    ...target,
    files: withData.map((att) => ({ type: att.type, mimeType: att.mimeType, fileName: att.fileName, size: att.data.length })),
  };
  await enqueueJob(ATTACHMENT_COPY_JOB, job, { input: Buffer.concat(withData.map((att) => att.data)), dedupeKey: target.messageId });
}
