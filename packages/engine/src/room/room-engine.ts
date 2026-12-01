// SPDX-License-Identifier: AGPL-3.0-or-later

import { runDirectTurn, persistDirectReply, postProcessDirectTurn, recordDirectTurnTrace } from "../agents/direct-turn.js";
import type { HookEventPayload } from "../hooks/hook-types.js";
import { ConversationStateBuffer } from "../conversations/state.buffer.js";
import { channelManager, OutboundSuppressedError } from "../channels/channel-manager.js";
import { CHUNK_ADMITTING_CHANNELS } from "../channels/chunk-admission.js";
import { conversationStore } from "../conversations/index.js";
import { resolveInstanceConfig } from "../instances/config-resolver.js";
import { listAndMarkPendingEventsProcessing, markEventsCompleted, type BacklogEvent } from "../webhooks/webhook-backlog.store.js";
import { appendDailyLog } from "./activity-log.store.js";
import type { RoomConfig } from "./room.store.js";
import { type InstanceSlug } from "../instances/identifiers.js";
import { setRoomConversationId } from "./room.store.js";
import { admitRoomEffect, runInRoomCycle, RoomCycleLostError, type RoomCycleScope } from "./room-cycle-scope.js";
import { trackBackgroundTurn } from "../channels/background-turns.js";
import { makeDelimiter, scrubClosing } from "../utils/untrusted-text.js";
import { projectEventPayload } from "./payload-projection.js";
import { eventDefinitions, eventSources } from "../webhooks/webhooks.schema.js";
import { db } from "../database/client.js";
import { eq, inArray } from "drizzle-orm";
import { randomBytes } from "crypto";
import { createLogger } from "../utils/create-logger.js";
import { errMsg } from "../utils/error.js";

const roomLog = createLogger();

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// The delimiters live in `utils/untrusted-text.ts` now. They were written here
// (see #84) and stayed private, so every later place that put somebody else's
// text into a prompt did it plainly — the webhook engine and <channel_identity>
// among them. Same functions, same behaviour, one importable home.

/**
 * One cycle of a Room. `owner` is the room lease this cycle runs under: it claims the
 * pending events in that name, and only that name completes them. `signal` aborts when
 * that lease is lost: the model call is cancelled and the cycle writes nothing more,
 * since another process may already be running the Room with the same events. Messages
 * from the Room's contact are pending events too, with no definition, and reach the
 * model as one human message.
 */
export async function executeRoomCycle(
  room: RoomConfig,
  instanceSlug: InstanceSlug,
  owner: string,
  signal: AbortSignal,
): Promise<void> {
  const cycleStart = Date.now();
  const conversationId = `room:${room.instanceId}:${Date.now()}`;

  // Claim first: a cycle with nothing to do reads no configuration and leaves no
  // empty conversation behind.
  const claimed = await listAndMarkPendingEventsProcessing(room.instanceId, owner);
  if (claimed.length === 0) {
    return;
  }
  const pendingEvents = claimed.filter(
    (e): e is BacklogEvent & { eventDefinitionId: string } => e.eventDefinitionId !== null,
  );
  const humanTexts = claimed.filter((e) => e.eventDefinitionId === null).map((e) => String(e.rawPayload.text ?? ""));
  const humanMessage = humanTexts.length > 0 ? humanTexts.join("\n") : undefined;

  // Intentionally NOT calling emitConversation here: the room engine mints a
  // fresh conversationId per cycle (timestamp-suffixed), so every tick would
  // produce a "conversation: created" event and flood the panel. The room
  // cycle's activity is surfaced via the LLM tap (`chat()` replay batch in
  // bus-emitter.ts) plus the room's own `room_activity_log` table, so no
  // lifecycle event is needed here.
  signal.throwIfAborted();
  const [instanceConfig] = await Promise.all([
    resolveInstanceConfig(instanceSlug),
    conversationStore.ensureConversation(conversationId, instanceSlug, {
      channel: "room",
      source: "room",
    }),
  ]);

  // Gather interpretation prompts for the pending events' definitions
  const definitionIds = [...new Set(pendingEvents.map((e) => e.eventDefinitionId))];
  let definitionPrompts: Array<{ name: string; interpretationPrompt: string }> = [];
  // Source type per definition: it decides how the payload is rendered below.
  const sourceTypeByDefinition = new Map<string, string>();
  if (definitionIds.length > 0) {
    const defs = await db
      .select({
        id: eventDefinitions.id,
        name: eventDefinitions.name,
        interpretationPrompt: eventDefinitions.interpretationPrompt,
        sourceType: eventSources.sourceType,
      })
      .from(eventDefinitions)
      .innerJoin(eventSources, eq(eventDefinitions.eventSourceId, eventSources.id))
      .where(inArray(eventDefinitions.id, definitionIds));
    definitionPrompts = defs.map((d) => ({ name: d.name, interpretationPrompt: d.interpretationPrompt }));
    for (const d of defs) {
      if (d.sourceType) sourceTypeByDefinition.set(d.id, d.sourceType);
    }
  }

  // Render-time projection: the model sees the payload without the API URL
  // templates and node ids no interpretation prompt can act on. The raw payload
  // in `event_backlog` is untouched.
  const renderedPayloads = new Map<string, string>(
    pendingEvents.map((e) => [
      e.id,
      JSON.stringify(projectEventPayload(sourceTypeByDefinition.get(e.eventDefinitionId), e.rawPayload)),
    ]),
  );

  // Build context usage estimate. `room.prompt` is counted here because it is
  // sent as a system section (see `roomPrompt` on the supervise() call below).
  // The conversation is new to this cycle, so it has no history to count or send.
  const contextParts = [room.prompt, ...definitionPrompts.map((d) => d.interpretationPrompt)];
  const eventsText = pendingEvents.map((e) => renderedPayloads.get(e.id) ?? "").join("\n");
  const totalEstimate = estimateTokens([...contextParts, eventsText].join("\n"));
  const maxTokens = 128_000;

  // Build the synthetic message
  const parts: string[] = [];

  // Per-cycle nonce prevents delimiter spoofing — an attacker cannot forge the
  // closing tag because they cannot guess the random suffix.  See #84.
  const msgNonce = randomBytes(8).toString("hex");
  const payloadTag = makeDelimiter("webhook_payload", msgNonce);
  const humanTag = makeDelimiter("human_message", msgNonce);

  parts.push(`[Room context usage: ~${totalEstimate.toLocaleString()} / ${maxTokens.toLocaleString()} tokens (${Math.round((totalEstimate / maxTokens) * 100)}%)]`);
  parts.push("");

  if (pendingEvents.length > 0) {
    parts.push(`## Pending Events (${pendingEvents.length})`);
    for (const evt of pendingEvents) {
      parts.push(`- Event ID: ${evt.id}`);
      const payloadJson = scrubClosing(renderedPayloads.get(evt.id) ?? "{}", payloadTag.close);
      parts.push(`  Payload: ${payloadTag.open}${payloadJson}${payloadTag.close}`);
      parts.push(`  Received: ${evt.matchedAt?.toISOString() ?? evt.createdAt?.toISOString()}`);
    }
    parts.push("");
  }

  if (definitionPrompts.length > 0) {
    parts.push("## Event Handling Instructions");
    for (const def of definitionPrompts) {
      parts.push(`### ${def.name}`);
      parts.push(def.interpretationPrompt);
      parts.push("");
    }
  }

  if (humanMessage) {
    parts.push("## Human Message");
    const sanitizedHuman = scrubClosing(humanMessage, humanTag.close);
    parts.push(`${humanTag.open}${sanitizedHuman}${humanTag.close}`);
    parts.push("");
  }

  const syntheticMessage = parts.join("\n");

  const contextPrepMs = Date.now() - cycleStart;

  const messageToSupervise = syntheticMessage;

  // Persist the synthetic user message so conversation history has proper role alternation
  signal.throwIfAborted();
  await conversationStore.appendMessages(conversationId, [
    { role: "user", content: messageToSupervise },
  ]);

  // The human messages are completed with the events: the cycle answered them.
  const pendingEventIds = claimed.map((e) => e.id);

  // Conversation state buffer (commit-on-success), mirroring the inbound + webhook
  // pipelines: room tools and hook functions share one buffer via `ctx.state`;
  // writes persist only after supervise succeeds (flushed below).
  const stateBuffer = await ConversationStateBuffer.load(conversationId, instanceSlug).catch((err) => {
    roomLog.error("RoomCycle", `failed to load conversation state for ${conversationId}`, err);
    return new ConversationStateBuffer(conversationId, instanceSlug);
  });

  // Room is supervise-direct, so its hook payload is wired here.
  const hookPayload: HookEventPayload = {
    instance: { slug: instanceSlug },
    conversation: { id: conversationId },
    channel: { type: room.outboundChannel ?? "room", id: room.outboundTarget ?? "" },
    user: { name: "room" },
    message: { text: messageToSupervise },
  };

  // The Room tools the turn calls act under this cycle's lease (room-cycle-scope).
  const cycle: RoomCycleScope = { instanceId: room.instanceId, owner, signal };
  const outcome = await runInRoomCycle(cycle, () => runDirectTurn({
    source: "room",
    instanceSlug,
    instanceConfig,
    conversationId,
    stateBuffer,
    hookPayload,
    log: roomLog,
    scope: "RoomCycle",
    signal,
    supervisorExtras: {
      conversationHistory: [],
      // The Room mandate the operator edits in the panel. It used to reach
      // only the token estimate below, so a saved prompt looked delivered and
      // was not (#380).
      roomPrompt: room.prompt || undefined,
      includeHarness: new Set(["room"]),
    },
    onSuperviseError: async (err) => {
      // The lease was lost: the events are another cycle's now, and so is the record.
      signal.throwIfAborted();
      const errorMsg = errMsg(err);
      roomLog.error("RoomCycle", `supervise() failed for ${instanceSlug}`, err);

      // Mark events as completed with error so they don't stay stuck in "processing"
      if (pendingEventIds.length > 0) {
        await markEventsCompleted(pendingEventIds, `ERROR: ${errorMsg.slice(0, 400)}`, room.instanceId, owner).catch((e) =>
          roomLog.error("RoomCycle", "Failed to mark events completed after error", e),
        );
      }

      // Write error to activity log so it's visible in the admin panel
      const errNow = new Date();
      const errTimestamp = errNow.toLocaleTimeString(instanceConfig.datetime.locale, { hour: "2-digit", minute: "2-digit", timeZone: instanceConfig.datetime.timezone });
      const errTriggers: string[] = [];
      if (pendingEvents.length > 0) errTriggers.push(`${pendingEvents.length} event(s)`);
      if (humanMessage) errTriggers.push("human message");
      const errContent = `———— ${errTimestamp} | ${errTriggers.join(" + ")} | ERROR ————\n${errorMsg.slice(0, 500)}`;
      signal.throwIfAborted();
      await appendDailyLog(room.instanceId, errContent, pendingEvents.length)
        .catch((e) => roomLog.error("RoomCycle", "Failed to write error to activity log", e));
    },
  }));
  if (!outcome) return;
  const { finalText, result, halted } = outcome;

  // The turn is over: complete the events before anything is sent or any later step
  // can fail, so no later cycle runs the hooks or pays the model call again for them,
  // and nothing the turn sent is sent twice. The completion is fenced by `owner`, so it
  // is made even after the lease was lost: it completes the events only while no other
  // cycle has taken them back. Nothing else is written then.
  if (pendingEventIds.length > 0) {
    await markEventsCompleted(pendingEventIds, finalText.slice(0, 500), room.instanceId, owner);
  }

  // On halt, deliver the canned reply to the room's outbound channel — room never
  // auto-sends (the agent uses room_send_message). At most once: a send that
  // certainly left nothing (the channel's adapter is restarting, say) is tried again
  // a few times in the background, the reply as it was produced, while the cycle
  // ends and the Room takes its next events; once anything may have left, or the
  // contact opted out, it is never sent again.
  if (halted && room.outboundChannel && room.outboundTarget) {
    signal.throwIfAborted();
    await deliverHaltReply(room.outboundChannel, room.outboundTarget, instanceSlug, finalText, cycle);
  }

  signal.throwIfAborted();
  await persistDirectReply(conversationId, outcome);

  const triggers: string[] = [];
  if (pendingEvents.length > 0) triggers.push(`${pendingEvents.length} event(s)`);
  if (humanMessage) triggers.push("human message");

  // Persist active conversationId so harness tools (e.g. compact_room_history) can find it,
  // fenced by the lease: a cycle that lost it never replaces its successor's.
  // Every cycle has a conversation of its own, so its title says what the cycle handled
  // instead of costing a model call.
  signal.throwIfAborted();
  const [active] = await Promise.all([
    setRoomConversationId(room.instanceId, conversationId, owner),
    conversationStore.updateTitle(conversationId, `Room · ${triggers.join(" + ")}`),
  ]);
  if (!active) {
    // The lease was taken over (or the Room removed): the rest belongs to the new holder.
    roomLog.warn("RoomCycle", `room ${room.instanceId}: conversation not made active, the cycle no longer holds the Room`);
    return;
  }
  signal.throwIfAborted();

  postProcessDirectTurn({ conversationId, instanceSlug, instanceConfig });

  const now = new Date();
  const timestamp = now.toLocaleTimeString(instanceConfig.datetime.locale, { hour: "2-digit", minute: "2-digit", timeZone: instanceConfig.datetime.timezone });
  const logContent = `———— ${timestamp} | ${triggers.join(" + ")} ————\n${finalText.slice(0, 1000)}`;

  signal.throwIfAborted();
  try {
    await appendDailyLog(room.instanceId, logContent, pendingEvents.length);
  } catch (err) {
    roomLog.error("RoomCycle", `Failed to write activity log for ${instanceSlug}`, err);
  }

  signal.throwIfAborted();
  recordDirectTurnTrace({ conversationId, instanceSlug, channel: "room", contextPrepMs, cycleStart, result });
}

/** The waits before each new attempt at a halt reply that certainly left nothing. */
const HALT_SEND_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

/**
 * Send a Room's halt reply under the cycle's lease. When nothing can have left,
 * the reply is sent again later in the background (`retryHaltReply`) and the
 * cycle goes on.
 */
async function deliverHaltReply(
  channel: string,
  target: string,
  instanceSlug: InstanceSlug,
  text: string,
  cycle: RoomCycleScope,
): Promise<void> {
  const outcome = await sendHaltReply(channel, target, instanceSlug, text, cycle);
  if (outcome === "nothing sent") {
    trackBackgroundTurn(retryHaltReply(channel, target, instanceSlug, text));
    return;
  }
  logHaltOutcome(instanceSlug, outcome);
}

/**
 * The later attempts at a halt reply that left nothing, after the waits of
 * `HALT_SEND_RETRY_DELAYS_MS`. The cycle that produced it has ended and its
 * events are completed, so no lease admits these sends: the Room's slug cannot
 * pass to another agent meanwhile (a deleted agent's slug is quarantined for a day).
 */
async function retryHaltReply(channel: string, target: string, instanceSlug: InstanceSlug, text: string): Promise<void> {
  let outcome: HaltSendOutcome = "nothing sent";
  for (const delayMs of HALT_SEND_RETRY_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, delayMs).unref?.());
    outcome = await sendHaltReply(channel, target, instanceSlug, text);
    if (outcome !== "nothing sent") break;
  }
  if (outcome === "nothing sent") {
    roomLog.error("RoomCycle", `halt reply for ${instanceSlug} not sent after ${HALT_SEND_RETRY_DELAYS_MS.length + 1} attempts; it is dropped`);
    return;
  }
  logHaltOutcome(instanceSlug, outcome);
}

function logHaltOutcome(instanceSlug: InstanceSlug, outcome: HaltSendOutcome): void {
  if (outcome === "lost") {
    roomLog.warn("RoomCycle", `halt reply for ${instanceSlug} stopped: the cycle no longer holds the Room`);
  }
  if (outcome === "opted out") {
    roomLog.info("RoomCycle", `halt reply for ${instanceSlug} suppressed: the contact opted out`);
  }
  if (outcome === "uncertain") {
    roomLog.warn("RoomCycle", `halt reply for ${instanceSlug} failed mid-send and may have reached the contact in part; it is not sent again`);
  }
}

type HaltSendOutcome = "sent" | "opted out" | "lost" | "nothing sent" | "uncertain";

/**
 * Send a Room's halt reply and say what became of it: "sent"; "opted out" when the
 * contact opted out and nothing left; "lost" when the cycle's lease was found lost
 * before the adapter was called or before a chunk left; "nothing sent" when nothing
 * can have left and a later attempt may succeed (the adapter was never called, or no
 * chunk was admitted on a channel that admits each one); "uncertain" otherwise.
 * With `cycle`, the call itself and every chunk are admitted against its lease in
 * the database; a later attempt, made after the cycle ended, has none.
 */
async function sendHaltReply(
  channel: string,
  target: string,
  instanceSlug: InstanceSlug,
  text: string,
  cycle?: RoomCycleScope,
): Promise<HaltSendOutcome> {
  const perChunk = CHUNK_ADMITTING_CHANNELS.has(channel);
  let adapterCalled = false;
  let chunkAdmitted = false;
  try {
    await channelManager.sendOutbound(instanceSlug, channel, target, text, {
      throwOnSuppressed: true,
      beforeSend: async () => {
        if (cycle) await admitRoomEffect(cycle);
        adapterCalled = true;
      },
      ...(perChunk
        ? {
            attempt: async () => {
              if (cycle) await admitRoomEffect(cycle);
              chunkAdmitted = true;
            },
          }
        : {}),
    });
    return "sent";
  } catch (err) {
    roomLog.error("RoomCycle", `halt send failed for ${instanceSlug}`, err);
    if (err instanceof OutboundSuppressedError) return "opted out";
    if (err instanceof RoomCycleLostError || (cycle?.signal.aborted && err === cycle.signal.reason)) return "lost";
    if (!adapterCalled) return "nothing sent";
    if (perChunk && !chunkAdmitted) return "nothing sent";
    return "uncertain";
  }
}
