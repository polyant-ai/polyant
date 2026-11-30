// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { channelManager, OutboundSuppressedError } from "../channels/channel-manager.js";
import { CHUNK_ADMITTING_CHANNELS } from "../channels/chunk-admission.js";
import { contactChannelId, contactConversationId } from "../channels/outbound-conversation.js";
import { runWithoutTurnAuthority } from "../channels/turn-authority.js";
import { conversationStore } from "../conversations/index.js";
import { notifyConversationChanged } from "../conversations/live-updates.js";
import { keepLeaseAlive } from "../background/work-lease.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { createLogger } from "../utils/create-logger.js";
import { storedErrorText } from "./safe-error.js";
import { errMsg } from "../utils/error.js";
import type { ScheduledDelivery } from "./schema.js";
import {
  admitDelivery,
  deliveryThrew,
  DELIVERY_LEASE_MS,
  markDeliverySent,
  recordDelivery,
  renewDeliveryLease,
  type Admission,
} from "./deliveries.store.js";

const log = createLogger();

export { CHUNK_ADMITTING_CHANNELS };

/**
 * A delivery's error in the log: what `storedErrorText` keeps at the line's level,
 * the message itself at debug only. A provider's message can name the recipient
 * (Twilio's 21211 carries the number).
 */
function logRedacted(level: "warn" | "error", line: string, err: unknown): void {
  log[level]("scheduled-delivery", `${line} — ${storedErrorText(err)}`);
  log.debug("scheduled-delivery", `${line}, detail: ${errMsg(err)}`);
}

/** A send the delivery's admission refused: nothing more leaves. */
class NotAdmittedError extends Error {
  constructor(readonly admission: Exclude<Admission, "admitted">) {
    super(`delivery not admitted (${admission})`);
    this.name = "NotAdmittedError";
  }
}

/** RFC 4122 version 5 (SHA-1, name-based) uuid of `name` in the url namespace. */
function uuidV5(name: string): string {
  const namespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const hash = createHash("sha1").update(namespace).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The id of the contact's conversation row recording a delivery: one per delivery. */
export const recordedMessageId = (deliveryId: string) => uuidV5(`polyant:scheduled-delivery:${deliveryId}`);

/** Send a held `pending` delivery. True when the channel took it. */
async function send(delivery: ScheduledDelivery, token: string, signal: AbortSignal): Promise<boolean> {
  const perChunk = CHUNK_ADMITTING_CHANNELS.has(delivery.channel);
  const admit = async () => {
    // A lease this process lost admits nothing more, whatever the row still says.
    if (signal.aborted) throw new NotAdmittedError("lost");
    const admission = await admitDelivery(delivery.id, token, perChunk, signal);
    if (admission !== "admitted") throw new NotAdmittedError(admission);
    // Lost while the admission committed: it is counted, nothing leaves, the sweep ends it unknown.
    if (signal.aborted) throw new NotAdmittedError("lost");
  };
  let channelId: string | null;
  try {
    // Not the work of any turn: no turn authority applies to this send.
    const result = await runWithoutTurnAuthority(() =>
      channelManager.sendOutbound(delivery.instanceId, delivery.channel, delivery.target, delivery.text, {
        throwOnSuppressed: true,
        ...(perChunk ? { attempt: admit } : { beforeSend: admit }),
      }),
    );
    channelId = result?.channelId ?? null;
  } catch (err) {
    // Refused: the refusal wrote what became of the delivery, or another holder has it.
    if (err instanceof NotAdmittedError) return false;
    const state = await deliveryThrew(delivery.id, token, storedErrorText(err), err instanceof OutboundSuppressedError, signal);
    logRedacted("warn", `delivery ${delivery.id} (${delivery.channel}) threw, now ${state ?? "held elsewhere"}`, err);
    return false;
  }
  return markDeliverySent(delivery.id, token, channelId, signal);
}

/** Record a held `sent` delivery in the contact's conversation, where their reply will arrive. */
async function record(delivery: ScheduledDelivery, token: string): Promise<void> {
  let conversationId: string | undefined;
  let created = false;
  const recorded = await recordDelivery(delivery.id, token, async (tx, row) => {
    const contactId = row.adapterChannelId ?? contactChannelId(row.channel, row.target);
    conversationId = contactConversationId(row.instanceId, row.channel, contactId);
    ({ created } = await conversationStore.ensureConversation(
      conversationId,
      asInstanceSlug(row.instanceId),
      { channel: row.channel, userIdentifier: contactId, source: "scheduled_task" },
      tx,
    ));
    await conversationStore.appendMessages(
      conversationId,
      [{
        id: recordedMessageId(row.id),
        role: "assistant",
        content: row.text,
        metadata: { source: "scheduled_task", scheduledTaskId: row.taskId, scheduledTaskRunId: row.runId },
      }],
      { executor: tx },
    );
  });
  if (!recorded || !conversationId) return;
  // The first message to this contact opens their conversation: announced once
  // the record committed, as every other conversation's creation is.
  if (created) conversationStore.announceCreated(conversationId, asInstanceSlug(delivery.instanceId), "scheduled_task", delivery.channel);
  notifyConversationChanged(conversationId);
}

/**
 * Take a held delivery as far as it goes: send it when `pending`, then record it.
 * Renews its lease meanwhile; losing it stops every later step, here and at the
 * database check each step makes.
 */
export async function processDelivery(delivery: ScheduledDelivery, token: string): Promise<void> {
  const hold = keepLeaseAlive(DELIVERY_LEASE_MS, () => renewDeliveryLease(delivery.id, token), {
    scope: "scheduled-delivery",
    onLost: `delivery ${delivery.id} lost its lease`,
    onError: (err) => `delivery ${delivery.id} lease renewal failed (${storedErrorText(err)})`,
  });
  try {
    if (delivery.state === "pending" && !(await send(delivery, token, hold.signal))) return;
    if (hold.signal.aborted) return;
    await record({ ...delivery, state: "sent" }, token);
  } catch (err) {
    logRedacted("error", `delivery ${delivery.id} stopped`, err);
  } finally {
    hold.stop();
  }
}
