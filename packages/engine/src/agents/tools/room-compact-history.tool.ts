// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { conversationStore } from "../../conversations/index.js";
import { chat } from "../../ai-gateway/index.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { currentConfigRef } from "../../instances/config-source/config-source.js";
import { getRoomByInstanceId } from "../../room/room.store.js";
import { resolveInstanceId } from "../../instances/resolve-instance-id.js";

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
  // Room cycles cannot compact their active conversation yet.
  category: "room-compaction",
  harness: true,
  parameters: z.object({
    keepRecent: z.number().nullable().describe("Number of recent turns to keep intact"),
  }),
  execute: async ({ keepRecent }: { keepRecent: number | null }, ctx) => {
    const recentToKeep = keepRecent ?? 10;
    const instanceId = await resolveInstanceId(ctx.instanceId);
    if (!instanceId) return { error: "Instance not found" };

    const room = await getRoomByInstanceId(instanceId);
    if (!room?.conversationId || room.conversationId !== ctx.conversationId) return { error: "No room conversation to compact" };

    const allMessages = (await conversationStore.getMessages(room.conversationId, { limit: 100, order: "desc" })).messages.reverse();
    if (allMessages.length <= recentToKeep) {
      return { success: true, message: "History is already small enough, no compaction needed" };
    }

    const toCompact = allMessages.slice(0, -recentToKeep);
    const compactText = toCompact
      .map((m) => `${m.role === "user" ? "Human" : "Assistant"}: ${m.content}`)
      .join("\n");

    const instanceConfig = await resolveInstanceConfig(ctx.instanceId, currentConfigRef());

    const summaryResponse = await chat(
      {
        tier: "fast",
        provider: instanceConfig.provider,
        apiKeys: instanceConfig.apiKeys,
        system: "Summarize the following conversation in 3-5 concise sentences, preserving key facts, decisions, and open items. Respond ONLY with the summary.",
        messages: [{ role: "user", content: compactText }],
      },
      { conversationId: room.conversationId, instanceId: ctx.instanceId, agentId: instanceId, callType: "service", purpose: "room_compaction" },
    );

    const replaced = await conversationStore.replaceOldestMessages(
      room.conversationId,
      toCompact.map((m) => m.id),
      summaryResponse.text.trim(),
    );

    if (!replaced) return { error: "History changed during compaction; try again" };

    return {
      success: true,
      compactedMessages: toCompact.length,
      keptMessages: recentToKeep,
    };
  },
});
