// SPDX-License-Identifier: AGPL-3.0-or-later

import { enqueueJob, registerJobKind } from "../background/jobs.js";
import { runBackgroundJob } from "../channels/background-turns.js";
import { config } from "../config.js";
import { resolveInstanceConfig } from "../instances/config-resolver.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { langsmithOf } from "../instances/langsmith.js";
import { createLogger } from "../utils/create-logger.js";
import { generateConversationTitle } from "../utils/title-generator.js";
import { conversationStore } from "./index.js";

const log = createLogger();

/**
 * Titling a conversation from one saved exchange. The payload names the rows
 * the title is drawn from; the job reads their text when it runs.
 */
export interface ConversationTitleJob {
  conversationId: string;
  instanceId: string;
  /** The reply the title is drawn from. */
  replyId: string;
  /** The message the reply answers. Absent on a turn the engine started itself. */
  userMessageId?: string;
  /** What stands for the user's side on a turn without a user message, such as what triggered it. */
  userLine?: string;
  /** How much of the reply the title is drawn from, when not all of it. */
  replyChars?: number;
  /** A hint for the model about the conversation. */
  context?: string;
}

export const CONVERSATION_TITLE_JOB = "conversation.title";

/** How much of the user's message and of the reply the model reads: the opening says what it is about. */
const TITLE_SIDE_MAX_CHARS = 2_000;

/** The opening of a text, never ending in half of a surrogate pair. */
function opening(text: string, maxChars = TITLE_SIDE_MAX_CHARS): string {
  return text.slice(0, Math.min(maxChars, TITLE_SIDE_MAX_CHARS)).replace(/[\uD800-\uDBFF]$/, "");
}

/** The user's side of the exchange the title is generated from, attachments named. */
export function titleUserLine(text: string, attachments: Array<{ type: string }> | undefined): string {
  const note = attachments?.length ? `[attached: ${attachments.map((att) => att.type).join(", ")}]` : "";
  return `User: ${[text, note].filter(Boolean).join(" ")}`;
}

/** The kinds of the attachments a user message was sent with, as its metadata records them. */
function attachmentKindsOf(metadata: Record<string, unknown> | null): Array<{ type: string }> | undefined {
  const kinds = metadata?.attachmentKinds;
  return Array.isArray(kinds) ? kinds.map((type) => ({ type: String(type) })) : undefined;
}

/**
 * Title the conversation unless it has a title by now. A job that runs late
 * or twice writes nothing over a title, and nothing for a conversation whose
 * messages are gone (it was deleted).
 */
async function runTitleJob(job: ConversationTitleJob): Promise<void> {
  if (await conversationStore.getTitle(job.conversationId)) return;
  // Before the messages: they leave with their conversation, so when they are
  // still here this is the row they belong to.
  const conversationRowId = await conversationStore.getRowId(job.conversationId);
  const ids = job.userMessageId ? [job.replyId, job.userMessageId] : [job.replyId];
  const rows = await conversationStore.getMessagesById(job.conversationId, ids);
  const reply = rows.find((row) => row.id === job.replyId);
  const user = job.userMessageId ? rows.find((row) => row.id === job.userMessageId) : undefined;
  if (!conversationRowId || !reply || (job.userMessageId && !user)) {
    log.info("pipeline", `Skipped title job for reply ${job.replyId}: its messages are gone`);
    return;
  }
  const userSide = user ? titleUserLine(opening(user.content), attachmentKindsOf(user.metadata)) : (job.userLine ?? "");
  const cfg = await resolveInstanceConfig(asInstanceSlug(job.instanceId));
  await generateConversationTitle({
    conversationId: job.conversationId,
    conversationRowId,
    instanceId: job.instanceId,
    agentId: cfg.agentId,
    provider: cfg.provider,
    apiKeys: cfg.apiKeys,
    langsmith: langsmithOf(cfg),
    content: `${userSide}\nAssistant: ${opening(reply.content, job.replyChars)}`,
    context: job.context,
  });
}

registerJobKind<ConversationTitleJob>({
  kind: CONVERSATION_TITLE_JOB,
  concurrency: config.backgroundJobs.turnConcurrency,
  // In the same queue as the summary folds, so the two together stay within
  // the limit set for the work after a turn.
  run: (job) =>
    new Promise<void>((resolve, reject) => {
      void runBackgroundJob("turn", () => runTitleJob(job).then(resolve, reject));
    }),
});

/**
 * Queue the title of a conversation that has none yet. A conversation with a
 * title queues nothing, so only its first turns cost a job.
 */
export async function enqueueConversationTitle(job: ConversationTitleJob): Promise<void> {
  if (await conversationStore.getTitle(job.conversationId)) return;
  await enqueueJob(CONVERSATION_TITLE_JOB, job, { dedupeKey: job.conversationId });
}
