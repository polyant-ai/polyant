// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { channelManager } from "../../channels/channel-manager.js";
import { resolveInstanceId } from "../../instances/resolve-instance-id.js";
import { agentConfigSource, currentConfigRef } from "../../instances/config-source/config-source.js";

export default defineTool({
  name: "send_message_to_human",
  description:
    "Send a proactive message to the human via the configured outbound channel.\n" +
    "Use to notify the user about events, send reminders, or communicate proactive insights.\n" +
    "Do NOT use inside regular conversations — this is for the Room (event-driven) context only.\n" +
    "Returns confirmation that the message was sent.\n" +
    "Caveat: requires a configured outbound channel (Telegram, Slack, or WhatsApp) on the instance's Room. Message is plain text.",
  summary: {
    "en-US": "Sends a proactive message to the person through the outbound channel.",
    "it-IT": "Invia un messaggio proattivo alla persona sul canale in uscita.",
  },
  category: "room",
  harness: true,
  parameters: z.object({
    message: z.string().describe("The message to send to the human"),
  }),
  execute: async ({ message }, ctx) => {
    const instanceId = await resolveInstanceId(ctx.instanceId);
    if (!instanceId) return { error: "Instance not found" };

    // The Room's outbound target as the configuration this turn reads has it.
    const room = await agentConfigSource().room(ctx.instanceId, currentConfigRef());
    if (!room) return { error: "Room not configured for this instance" };
    if (!room.outboundChannel || !room.outboundTarget) {
      return { error: "Outbound channel not configured in room settings" };
    }

    await channelManager.sendOutbound(ctx.instanceId, room.outboundChannel, room.outboundTarget, message);

    return { success: true, channel: room.outboundChannel, target: room.outboundTarget };
  },
});
