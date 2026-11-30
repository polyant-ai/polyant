// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ChannelType } from "../instances/channels.store.js";
import type { InstanceSlug } from "../instances/identifiers.js";
import type { ConversationAuthority, ReplyChunk, TurnAuthority } from "./turn-authority.js";

/**
 * Provenance tag for any message flowing through the pipeline.
 *
 * Two related but DISTINCT types live in the codebase:
 *
 * - `MessageChannelType` (this file) — the WIDE/open set: every possible
 *   source of an {@link IncomingMessage}. Includes `"web"` (REST API),
 *   `"scheduled"` (cron), `"room"` (internal event-driven) which have no
 *   per-instance stored credentials and are NOT API-configurable.
 *
 * - `ChannelType` (from `instances/channels.store.ts`) — the NARROW/closed
 *   set: only channels with a config row in `instance_channels`, validated
 *   by Zod and exposed via the management API (`PUT/DELETE
 *   /api/instances/:slug/channels/:type`). Today: telegram, slack, whatsapp.
 *
 * Adding a new API-configurable channel: extend `CHANNEL_TYPES` in
 * `instances/channels.store.ts` — this union automatically widens.
 *
 * Adding a new non-API channel (e.g. a new internal trigger source):
 * extend the union of literals below.
 */
export type MessageChannelType = ChannelType | "web" | "scheduled" | "room";

/**
 * Metadata carried on an IncomingMessage when this turn originates from
 * another instance via the in-process `agent` channel. Lets the supervisor
 * and analytics layer link the child trace to its caller (callerSlug +
 * callerConversationId) and enforce recursion bounds (depth).
 */
export interface AgentCallMetadata {
  callerSlug: string;
  callerConversationId: string;
  parentTraceId?: string;
  depth: number;
}

/** Max single outbound chunk length per channel (used to split long replies). */
export const CHANNEL_MAX_LENGTH: Record<"telegram" | "slack" | "whatsapp", number> = {
  telegram: 4000,
  slack: 3900,
  // WhatsApp app supports ~4096 chars, but Twilio's Programmable Messaging
  // API rejects body > 1600 with error 21617 ("concatenated message body
  // exceeds the 1600 character limit"). Cap below the API limit so chunks
  // always fit; splitMessage() takes care of paragraph-aware splitting.
  // Ref: https://www.twilio.com/docs/errors/21617
  whatsapp: 1600,
};

/** Watches a turn's tools (`IncomingMessage.toolObserver`); names are the ones the model calls them by. */
export interface ToolObserver {
  onToolCall(call: { toolCallId: string; toolName: string; input: unknown }): void;
  onToolResult(result: { toolCallId: string; output: unknown }): void;
}

export interface IncomingMessage {
  /** Channel this message came from */
  channelType: MessageChannelType;

  /** Channel-specific conversation/chat ID */
  channelId: string;

  /** Instance ID (determines which workspace/personality to use) */
  instanceId: InstanceSlug;

  /**
   * The conversation this message continues, when the channel keys it on more
   * than `channelId` (a Slack thread). Set only by server-side channel adapters
   * from provider data, never from request fields or `metadata`, which carry
   * caller input: a caller-chosen id would write into another conversation.
   */
  conversationId?: string;

  /** User display name (when available) */
  userName?: string;

  /** Message text content */
  text: string;

  /** Attachments (images, files, etc.) */
  attachments?: Attachment[];

  /** Channel-specific metadata */
  metadata: Record<string, unknown>;

  /**
   * Asked right before each of the turn's tools runs, with its model-facing
   * name; false and the tool does not run (the model gets an error result).
   * Set only in-process, by whoever can cut the turn short: the moment a tool
   * is about to run is the one moment where "has this turn done something it
   * cannot take back?" has an answer that no other event can race.
   */
  toolGate?: (toolName: string) => boolean;

  /**
   * Told of each of the turn's tools as it is called and as it returns. Set
   * only in-process, by whoever serves the turn and wants its tools before the
   * reply: a buffered turn on a streaming route shows them while it runs.
   */
  toolObserver?: ToolObserver;

  /**
   * Asked once, synchronously, right before the turn writes anything (its
   * conversation state, its messages). False: the turn was cancelled and
   * writes nothing. True: the turn is no longer cancelled, so what it saves is
   * also what it delivers. Set only in-process, like `toolGate`, by whoever can
   * cut the turn short.
   */
  commitGate?: () => boolean;

  /**
   * The burst of fragments this message belongs to, shared by every run the
   * message coordinator starts for it (a cancel-and-restart included). Set only
   * in-process by the coordinator.
   */
  burst?: TurnBurst;

  /**
   * The inbound delivery this message came from, when the ingress that accepted
   * it keeps one (`InboundDelivery.id`). Set only by a channel adapter.
   */
  deliveryRef?: string;

  /**
   * The deliveries a coordinated turn answers: exactly the fragments of this
   * run, in order. Set only by the message coordinator on the message it hands
   * to the pipeline.
   */
  deliveryRefs?: string[];

  /**
   * The right to act on this message's conversation, from the ingress that
   * accepted it (see `ConversationAuthority`). Absent on a single process. Set
   * only in-process, by the channel adapter; the coordinator begins each run's
   * `authority` from it.
   */
  conversationAuthority?: ConversationAuthority;

  /**
   * This run's right to act (see `TurnAuthority`), begun for exactly the
   * deliveries it answers (`deliveryRefs`). Absent on a single process. Set
   * only in-process, by the message coordinator for each run, and passed on
   * to the agent an `ask_*` handoff runs.
   */
  authority?: TurnAuthority;
}

/** One burst of fragments the coordinator answers as one turn; see `IncomingMessage.burst`. */
export interface TurnBurst {
  /** Stable for the burst, across its restarted runs. */
  readonly id: string;
  /**
   * What the `conversation_start` hooks produced in a run of this burst that
   * completed them. A restarted run reuses it instead of running them again —
   * their external calls (a contact lookup, a CRM write) already happened.
   */
  conversationStart?: {
    summaries: import("../hooks/hook-types.js").HookExecutionSummary[];
    state: import("../conversations/state.buffer.js").StateChanges | undefined;
  };
}

/** Why a turn produced a warning instead of an answer. Channels ignore it; API bridges map it to an error status. */
export type TurnFailure = "missing_provider_key";

export interface OutgoingMessage {
  /** Response text */
  text: string;

  /** Set when `text` is a warning about a failed turn rather than the agent's answer. */
  failure?: TurnFailure;
  /**
   * Set when the turn was refused instead of answered: why, in the engine's own
   * words, for an operator. `text` stays what the reader is told. A scheduled
   * run records it as its error and sends nothing; without it, `failure` names
   * the refusal.
   */
  refusedBecause?: string;

  /** Optional structured attachments */
  attachments?: Attachment[];

  /** Optional public media URL(s) to deliver alongside the text (e.g. a PDF or
   *  image). Channel adapters that support media (e.g. WhatsApp/Twilio) attach
   *  it; others ignore it. */
  mediaUrl?: string | string[];

  /**
   * What the turn did with the message, when it is more than an answer to send:
   * `saved` (its save committed), `handed-off` (queued for a Room), `failed` (the
   * text is an apology for an error). The message coordinator tells the run's
   * authority from it how the run ended (`TurnAuthority.finish`).
   */
  outcome?: "saved" | "handed-off" | "failed";

  /**
   * Set when `text` confirms an opt-out transition (STOP/START): it goes to the
   * contact whatever their opt-out status, which every other reply re-checks
   * right before it is sent.
   */
  optoutConfirmation?: boolean;

  /**
   * Work of the turn that goes on after the reply is handed to the channel
   * (the `response_sent` hooks and their state). Under an authority the
   * coordinator awaits it before ending the run, and a loss there, even before
   * the reply leaves, ends the burst.
   */
  followUp?: Promise<void>;

  /** Tool calls made during the response (for observability) */
  toolCalls?: Array<{ name: string; args?: Record<string, unknown>; durationMs?: number }>;

  /** Token usage (for observability) */
  usage?: { promptTokens?: number; completionTokens?: number };
}

export interface Attachment {
  type: "image" | "file" | "audio" | "video";
  url?: string;
  data?: Buffer;
  mimeType?: string;
  fileName?: string;
}

export type MessageHandler = (msg: IncomingMessage, signal?: AbortSignal) => Promise<OutgoingMessage>;

export interface StreamOutgoingMessage {
  /** Set when the stream carries only a warning about a failed turn (see OutgoingMessage.failure). */
  failure?: TurnFailure;
  textStream: AsyncIterable<string>;
  fullStream: AsyncIterable<unknown>;
  completed: Promise<{
    text: string;
    /** Post-LLM hook outcomes (response_generated + response_sent), for live SSE rendering. */
    hookExecutions?: import("../hooks/hook-types.js").HookExecutionSummary[];
  }>;
  /**
   * Stable identifiers for the persisted assistant turn, known synchronously when
   * the stream is created (the assistant message UUID is pre-generated). Lets a
   * first-party SSE consumer echo them (e.g. in the `done` event) so the client
   * can later fetch the per-message debug payload without ordinal-matching.
   */
  meta?: { conversationId: string; messageId: string };
  /** Pre-LLM hook outcomes (conversation_start + message_received), known when the stream is created. */
  hookExecutions?: import("../hooks/hook-types.js").HookExecutionSummary[];
}

export type StreamMessageHandler = (msg: IncomingMessage, signal?: AbortSignal) => Promise<StreamOutgoingMessage>;

/** Where a proactive message went, as the contact's own messages name it. */
export interface OutboundDelivery {
  /** The channel id inbound messages from this contact carry. */
  channelId: string;
}

/** What an adapter's `processInbound` gets from the ingress along with the payload. */
export interface InboundContext {
  /** `InboundDelivery.id`, carried onto the message as `IncomingMessage.deliveryRef`. */
  deliveryRef?: string;
  /** Carried onto the message as `IncomingMessage.conversationAuthority`. */
  authority?: ConversationAuthority;
}

/** How a reply is sent; see `ChannelAdapter.sendMessage`. */
export interface SendOptions {
  /**
   * Called right before each chunk of the reply leaves (`TurnAuthority.deliver`).
   * A throw stops the send there.
   */
  attempt?: (chunk: ReplyChunk) => Promise<void>;
}

export interface ChannelAdapter {
  /** Unique channel name */
  name: MessageChannelType;

  /** Initialize the adapter (connect, start polling/webhooks) */
  initialize(onMessage: MessageHandler): Promise<void>;

  /**
   * Send a message to a specific channel/chat. An adapter whose target can differ from
   * the id the contact's replies carry (a Slack user id answered on a DM, a prefixed
   * WhatsApp number) returns that id, which keys the contact's conversation.
   */
  sendMessage(channelId: string, msg: OutgoingMessage, opts?: SendOptions): Promise<OutboundDelivery | void>;

  /**
   * Send a structured template (implemented only by adapters that support it,
   * e.g. WhatsApp/Twilio Content API). Returns the provider-specific message id.
   */
  sendTemplate?(
    channelId: string,
    contentSid: string,
    variables: Record<string, string>,
  ): Promise<string>;

  /**
   * Fetch the rendered body of a template, with placeholders substituted.
   * Implemented only by adapters that support templates (currently
   * WhatsApp/Twilio). Returns the plain-text body that the user sees on the
   * channel — used to persist a meaningful message in conversation history.
   * Throws on transport / parsing failure; the caller decides the fallback.
   */
  getTemplateBody?(
    contentSid: string,
    variables: Record<string, string>,
  ): Promise<string>;

  /**
   * Request the channel to display a "typing" indicator on behalf of the bot
   * for a recent inbound message. For WhatsApp (Twilio) `messageSid` is the
   * inbound message SID; for Telegram it is ignored (uses `sendChatAction`).
   * Fire-and-forget: errors should be logged by the adapter, not propagated.
   */
  sendTyping?(channelId: string, messageSid?: string): Promise<void>;

  /**
   * Gracefully shut down the adapter in THIS process. It must leave the
   * provider-side registration alone: during a rolling deploy the replica
   * shutting down runs after the new one registered, so undoing the
   * registration here would silence the channel.
   */
  shutdown(): Promise<void>;

  /**
   * Undo the provider-side registration (e.g. a Telegram webhook). Called only
   * when the channel is switched off or deleted, or its agent is deleted —
   * never on process shutdown or on a restart of the same channel.
   */
  deregister?(): Promise<void>;
}
