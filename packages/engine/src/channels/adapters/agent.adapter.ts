// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import type { ChannelType } from "../../instances/channels.store.js";
import {
  requireAnswer,
  type ChannelAdapter,
  type IncomingMessage,
  type MessageHandler,
  type OutgoingMessage,
} from "../types.js";
import { contactConversationId } from "../outbound-conversation.js";
import type { InstanceSlug } from "../../instances/identifiers.js";

/**
 * Inputs for an in-process agent-to-agent call. The adapter wraps these
 * into a synthetic IncomingMessage and re-enters the engine's message
 * handler so the callee runs through the same pipeline as a normal
 * channel turn.
 */
export interface AgentDispatchInput {
  targetInstanceId: InstanceSlug;
  prompt: string;
  callerSlug: string;
  callerConversationId: string;
  parentTraceId?: string;
  depth: number;
  signal?: AbortSignal;
}

/**
 * Virtual channel adapter that lets one instance invoke another inside the
 * same process. Unlike Telegram/Slack/WhatsApp, there is no external
 * transport: dispatch() synchronously feeds an IncomingMessage into the
 * registered MessageHandler and returns the resulting text to the caller.
 *
 * Enabling the row in instance_channels for channelType="agent" is the toggle
 * that makes the instance reachable as a callee.
 */
export class AgentChannelAdapter implements ChannelAdapter {
  readonly name: ChannelType = "agent";
  private handler?: MessageHandler;

  async initialize(onMessage: MessageHandler): Promise<void> {
    this.handler = onMessage;
  }

  async sendMessage(_channelId: string, _msg: OutgoingMessage): Promise<void> {
    // No-op: agent responses are returned synchronously by dispatch(), not
    // pushed through an outbound transport.
  }

  async shutdown(): Promise<void> {
    this.handler = undefined;
  }

  /**
   * Invoke the callee instance with the given prompt. Returns the callee's
   * final text response. Throws on an uninitialised adapter or a non-answer.
   */
  async dispatch(input: AgentDispatchInput): Promise<string> {
    if (!this.handler) {
      throw new Error("AgentChannelAdapter not initialized");
    }
    const channelId = `agent:${input.callerSlug}`;
    // One conversation per caller conversation: the caller may serve many end
    // users, and what one of them asked must never be another one's history.
    // Hashed, so the caller's contact address does not travel into the id.
    const scope = createHash("sha256").update(input.callerConversationId).digest("hex").slice(0, 32);
    const msg: IncomingMessage = {
      channelType: "agent",
      channelId,
      conversationId: contactConversationId(input.targetInstanceId, "agent", `${channelId}:${scope}`),
      instanceId: input.targetInstanceId,
      userName: input.callerSlug,
      text: input.prompt,
      metadata: {
        agentCall: {
          callerSlug: input.callerSlug,
          callerConversationId: input.callerConversationId,
          parentTraceId: input.parentTraceId,
          depth: input.depth,
        },
      },
    };
    const out = await this.handler(msg, input.signal);
    requireAnswer(out.outcome);
    return out.text;
  }
}
