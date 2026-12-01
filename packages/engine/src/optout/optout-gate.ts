// SPDX-License-Identifier: AGPL-3.0-or-later

import type { IncomingMessage } from "../channels/types.js";
import { isAutoTask } from "../pipeline.js";
import { resolveInstanceConfig } from "../instances/config-resolver.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { conversationStore } from "../conversations/index.js";
import { createAuditLogger } from "../audit/audit-logger.js";
import { evaluateOptout } from "./optout.guard.js";
import {
  forgetOptoutStatuses,
  getOptoutStatus,
  readOptoutRow,
  setOptoutStatus,
  setOptoutStatusIfUnchanged,
} from "./contact-optouts.store.js";
import type { InstanceUuid } from "../instances/identifiers.js";
import { contactConversationId } from "../channels/outbound-conversation.js";
import { notifyConversationChanged } from "../conversations/live-updates.js";
import { createLogger } from "../utils/create-logger.js";
import { errMsg } from "../utils/error.js";
import { AuthorityLostError, admitOrThrow } from "../channels/turn-authority.js";
import { db, type DbExecutor } from "../database/client.js";

const log = createLogger();

/** Synthetic channels never participate in opt-out (no real end-user contact). */
const OPTOUT_EXCLUDED_CHANNELS = new Set(["agent", "scheduled", "room"]);

/** `saved`: the transition and its exchange were written (STOP/START). */
export type OptoutGateResult = { proceed: true } | { proceed: false; reply: string; saved?: true };

/**
 * Deterministic pre-LLM opt-out gate. Runs at the very top of the message
 * handler, before Room/task routing and context prep, so STOP/START are always
 * honored first. Returns `{ proceed: true }` for the normal path, or a
 * short-circuit reply (possibly empty = no outbound) when the message is a
 * STOP/START transition or the contact is silenced.
 */
export async function runOptoutGate(msg: IncomingMessage): Promise<OptoutGateResult> {
  if (OPTOUT_EXCLUDED_CHANNELS.has(msg.channelType) || isAutoTask(msg.text)) {
    return { proceed: true };
  }

  const instanceSlug = msg.instanceId;
  const config = await resolveInstanceConfig(instanceSlug);
  if (!config.optout.enabled) return { proceed: true };

  const status = await getOptoutStatus(instanceSlug, msg.channelType, msg.channelId);
  let action = evaluateOptout({ config: config.optout, currentStatus: status, messageText: msg.text });

  if (action.kind === "pass") return { proceed: true };
  if (action.kind === "blocked_silent") return { proceed: false, reply: "" };

  // stop | resume: decided again on the row as it is now, read with its version,
  // so a run cancelled from here on writes only over what it decided on.
  const instanceUuid = await resolveInstanceId(asInstanceSlug(instanceSlug));
  const seen = instanceUuid ? await readOptoutRow(instanceUuid, msg.channelType, msg.channelId) : null;
  if (seen && seen.status !== status) {
    action = evaluateOptout({ config: config.optout, currentStatus: seen.status, messageText: msg.text });
    if (action.kind === "pass") return { proceed: true };
    if (action.kind === "blocked_silent") return { proceed: false, reply: "" };
  }

  // Persist the transition, audit, and the conversation exchange.
  const newStatus = action.kind === "stop" ? "opted_out" : "opted_in";
  const audit = createAuditLogger(`optout:${action.kind}`, instanceSlug, undefined);
  const started = Date.now();
  // Past the channel's point of no return first: once written, the confirmation
  // is the turn's answer, and a run that wrote it is never cancelled and run
  // again. A run already cancelled still records the transition: it is the
  // contact's instruction, and the run replacing it reads the fragments joined,
  // which no longer match the keyword. That run then finds the stored status and
  // stays silent (or, after a resume, answers). The confirmation and the
  // exchange are the cancelled run's answer, so they are dropped with it. The
  // write never overrides a newer one: it lands only while the row is still the
  // one read above, and under an authority only while that authority holds.
  if (msg.commitGate && !msg.commitGate()) {
    if (instanceUuid && seen) await recordCancelledTransition(audit, action.kind, msg, instanceUuid, newStatus, seen.version, started);
    return { proceed: false, reply: "" };
  }
  // The transition and its confirmation are one effect, admitted before either starts.
  await admitOrThrow(msg.authority, "reply-direct");
  const reply = action.reply ?? "";

  // Under an authority the transition and the exchange are one write, fenced
  // like a turn's save: a lost authority leaves neither behind.
  if (msg.authority) {
    const authority = msg.authority;
    try {
      await db.transaction(async (tx) => {
        if (!(await authority.fence(tx, reply ? { reply } : undefined))) throw new AuthorityLostError("save");
        if (instanceUuid) {
          await setOptoutStatus(
            {
              instanceId: instanceUuid,
              instanceSlug,
              channelType: msg.channelType,
              channelId: msg.channelId,
              status: newStatus,
              source: "user",
            },
            tx,
          );
        }
        await writeOptoutExchange(msg, reply, tx);
      });
    } catch (err) {
      if (err instanceof AuthorityLostError) throw err;
      audit.log({
        action: `optout:${action.kind}`,
        success: false,
        error: errMsg(err),
        durationMs: Date.now() - started,
        details: { channelType: msg.channelType, channelId: msg.channelId },
      });
      throw err;
    }
    // After the commit, not when the inner writes returned.
    forgetOptoutStatuses();
    notifyConversationChanged(contactConversationId(msg.instanceId, msg.channelType, msg.channelId));
    audit.log({
      action: `optout:${action.kind}`,
      success: true,
      durationMs: Date.now() - started,
      details: { channelType: msg.channelType, channelId: msg.channelId },
    });
    return { proceed: false, reply, saved: true };
  }

  await recordTransition(audit, action.kind, msg, instanceUuid, newStatus, started);
  await persistOptoutExchange(msg, reply);
  return { proceed: false, reply };
}

/**
 * The transition alone, outside any authority's transaction, audited. Best-effort:
 * a failed write is audited and the gate still answers.
 */
async function recordTransition(
  audit: ReturnType<typeof createAuditLogger>,
  kind: "stop" | "resume",
  msg: IncomingMessage,
  instanceUuid: Awaited<ReturnType<typeof resolveInstanceId>>,
  status: "opted_out" | "opted_in",
  started: number,
): Promise<void> {
  try {
    if (instanceUuid) {
      await setOptoutStatus({
        instanceId: instanceUuid,
        instanceSlug: msg.instanceId,
        channelType: msg.channelType,
        channelId: msg.channelId,
        status,
        source: "user",
      });
    }
    audit.log({
      action: `optout:${kind}`,
      success: true,
      durationMs: Date.now() - started,
      details: { channelType: msg.channelType, channelId: msg.channelId },
    });
  } catch (err) {
    audit.log({
      action: `optout:${kind}`,
      success: false,
      error: errMsg(err),
      durationMs: Date.now() - started,
      details: { channelType: msg.channelType, channelId: msg.channelId },
    });
  }
}

/**
 * The transition of a cancelled run: written only over the version it decided on
 * (`seenVersion`), and under the run's authority only while the fence passes, in
 * one transaction. Audited; a write skipped because something newer is there, or
 * the authority is lost, is not an error.
 */
async function recordCancelledTransition(
  audit: ReturnType<typeof createAuditLogger>,
  kind: "stop" | "resume",
  msg: IncomingMessage,
  instanceId: InstanceUuid,
  status: "opted_out" | "opted_in",
  seenVersion: string | null,
  started: number,
): Promise<void> {
  const details = { channelType: msg.channelType, channelId: msg.channelId };
  try {
    const authority = msg.authority;
    const written = await db.transaction(async (tx) => {
      if (authority && !(await authority.fence(tx, { completes: false }))) return false;
      return setOptoutStatusIfUnchanged(
        { instanceId, channelType: msg.channelType, channelId: msg.channelId, status, source: "user" },
        seenVersion,
        tx,
      );
    });
    if (written) {
      forgetOptoutStatuses();
      audit.log({ action: `optout:${kind}`, success: true, durationMs: Date.now() - started, details });
    } else {
      log.info("optout", `a cancelled run's ${kind} was not written: a newer transition or another run holds the contact`);
    }
  } catch (err) {
    audit.log({ action: `optout:${kind}`, success: false, error: errMsg(err), durationMs: Date.now() - started, details });
  }
}

/** The STOP/START exchange as conversation rows: the user keyword and the confirmation. */
async function writeOptoutExchange(
  msg: IncomingMessage,
  reply: string,
  executor?: DbExecutor,
): Promise<void> {
  const conversationId = contactConversationId(msg.instanceId, msg.channelType, msg.channelId);
  await conversationStore.ensureConversation(
    conversationId,
    msg.instanceId,
    { channel: msg.channelType, userIdentifier: msg.userName, source: "user" },
    ...(executor ? [executor] : []),
  );
  const messages: Array<{ role: string; content: string }> = [{ role: "user", content: msg.text }];
  if (reply) messages.push({ role: "assistant", content: reply });
  await conversationStore.appendMessages(conversationId, messages, executor ? { executor } : undefined);
}

/**
 * Persist the STOP/START exchange (user keyword + confirmation) to the
 * conversation for admin visibility — lightweight: no memory/summary/trace/hooks.
 * Best-effort: a persistence failure never blocks honoring the opt-out.
 */
async function persistOptoutExchange(msg: IncomingMessage, reply: string): Promise<void> {
  try {
    await writeOptoutExchange(msg, reply);
  } catch (err) {
    const conversationId = contactConversationId(msg.instanceId, msg.channelType, msg.channelId);
    log.error("optout", `failed to persist exchange for ${conversationId}`, err);
  }
}
