// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { channelManager } from "../../channels/channel-manager.js";
import { getRoomByInstanceId } from "../../room/room.store.js";
import { resolveInstanceId } from "../../instances/resolve-instance-id.js";
import { admitRoomEffect, currentRoomCycle, LOST_ROOM_CYCLE, RoomCycleLostError } from "../../room/room-cycle-scope.js";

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
    if (currentRoomCycle()?.signal.aborted) return { error: LOST_ROOM_CYCLE };

    const room = await getRoomByInstanceId(instanceId);
    if (!room) return { error: "Room not configured for this instance" };
    if (!room.outboundChannel || !room.outboundTarget) {
      return { error: "Outbound channel not configured in room settings" };
    }

    // Checked again, in the database, right before the adapter is called, after the
    // opt-out lookup, and before each chunk.
    const cycle = currentRoomCycle();
    const admit = async () => {
      if (cycle) await admitRoomEffect(cycle);
    };
    try {
      await channelManager.sendOutbound(ctx.instanceId, room.outboundChannel, room.outboundTarget, message, {
        beforeSend: admit,
        // On a channel that admits each chunk, no chunk leaves once the lease is lost.
        attempt: admit,
      });
    } catch (err) {
      if (err instanceof RoomCycleLostError) return { error: LOST_ROOM_CYCLE };
      if (cycle?.signal.aborted && err === cycle.signal.reason) return { error: LOST_ROOM_CYCLE };
      throw err;
    }

    return { success: true, channel: room.outboundChannel, target: room.outboundTarget };
  },
});
