// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { conversationStore } from "../../conversations/index.js";
import { chat } from "../../ai-gateway/index.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { getRoomByInstanceId } from "../../room/room.store.js";
import { resolveInstanceId } from "../../instances/resolve-instance-id.js";
import { currentRoomCycle, LOST_ROOM_CYCLE } from "../../room/room-cycle-scope.js";
import { roomLeaseHeld } from "../../room/room-lease-check.js";

export default defineTool({
  name: "compact_room_history",
  description:
    "Summarize older conversation history to free up context space.\n" +
    "Use when context usage is high and you need to continue processing events without hitting limits.\n" +
    "Do NOT use at the start of a cycle — only when you notice the context is filling up.\n" +
    "Returns a compressed summary replacing older messages. Recent exchanges are preserved.\n" +
    "Caveat: keepRecent controls how many recent message pairs to preserve (default: 3). Summarization is irreversible within the current cycle.",
  summary: {
    "en-US": "Summarizes older room history to free up context.",
    "it-IT": "Riassume la cronologia più vecchia della stanza per liberare contesto.",
  },
  category: "room",
  harness: true,
  parameters: z.object({
    keepRecent: z.number().nullable().describe("Number of recent turns to keep intact"),
  }),
  execute: async ({ keepRecent }: { keepRecent: number | null }, ctx) => {
    const recentToKeep = keepRecent ?? 10;
    const instanceId = await resolveInstanceId(ctx.instanceId);
    if (!instanceId) return { error: "Instance not found" };
    if (currentRoomCycle()?.signal.aborted) return { error: LOST_ROOM_CYCLE };

    const room = await getRoomByInstanceId(instanceId);
    if (!room?.conversationId) return { error: "No room conversation to compact" };

    const allMessages = await conversationStore.getRecentMessagesWithIds(room.conversationId, 100);
    if (allMessages.length <= recentToKeep) {
      return { success: true, message: "History is already small enough, no compaction needed" };
    }

    const toCompact = allMessages.slice(0, -recentToKeep);
    const compactText = toCompact
      .map((m) => `${m.role === "user" ? "Human" : "Assistant"}: ${m.content}`)
      .join("\n");

    const instanceConfig = await resolveInstanceConfig(ctx.instanceId);

    const summaryResponse = await chat(
      {
        tier: "fast",
        provider: instanceConfig.provider,
        apiKeys: instanceConfig.apiKeys,
        system: "Summarize the following conversation in 3-5 concise sentences, preserving key facts, decisions, and open items. Respond ONLY with the summary.",
        messages: [{ role: "user", content: compactText }],
      },
      { conversationId: room.conversationId, instanceId: ctx.instanceId, callType: "service", purpose: "room_compaction" },
    );

    // The summary took a model call: the lease may have been lost meanwhile. The
    // replacement asks the database, in its own transaction, and deletes exactly the
    // messages summarized here.
    const cycle = currentRoomCycle();
    if (cycle?.signal.aborted) return { error: LOST_ROOM_CYCLE };
    const replaced = await conversationStore.replaceMessagesWithSummary(
      room.conversationId,
      toCompact.map((m) => m.id),
      summaryResponse.text.trim(),
      cycle ? (tx) => roomLeaseHeld(cycle.instanceId, cycle.owner, tx) : undefined,
    );
    if (replaced === "refused") return { error: LOST_ROOM_CYCLE };
    if (replaced === "changed") return { error: "The history changed while it was summarized; nothing was compacted." };

    return {
      success: true,
      compactedMessages: toCompact.length,
      keptMessages: recentToKeep,
    };
  },
});
