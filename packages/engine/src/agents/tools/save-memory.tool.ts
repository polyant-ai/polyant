// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { embed, resolveEmbeddingContext } from "../../embeddings-gateway/index.js";
import { upsertMemory } from "../../memory/memory-store.js";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { auditFailure } from "./shared/audit-failure.js";
import { auditPreview } from "../../audit/audit-logger.js";
import { AuthorityLostError, assertTurnAuthority } from "../../channels/turn-authority.js";

export default defineTool({
  name: "saveMemory",
  description:
    "Save a fact to the assistant's long-term memory.\n" +
    "Use ONLY when the user explicitly asks to remember something (e.g. 'remember that...', 'save this', 'keep in mind').\n" +
    "DO NOT use to save unsolicited information — automatic memory extraction already runs in the background.\n" +
    "DO NOT use to search memories — use searchMemory.\n" +
    "Returns a save confirmation with the memory ID.\n" +
    "Caveat: similar memories (>90% similarity) are deduplicated automatically and updated rather than duplicated.",
  summary: {
    "en-US": "Saves a fact to the agent's long-term memory.",
    "it-IT": "Salva un'informazione nella memoria a lungo termine dell'agente.",
  },
  category: "memory",
  parameters: z.object({
    content: z.string().describe("The information to remember"),
  }),
  execute: async ({ content }: { content: string }, ctx) => {
    try {
      const embCtx = await resolveEmbeddingContext(ctx.instanceId);
      const embedding = await embed(content, embCtx);
      // After the embedding call: a turn that lost its authority meanwhile writes nothing.
      assertTurnAuthority("saveMemory");
      const result = await upsertMemory({
        instanceId: ctx.instanceId,
        content,
        category: "general",
        importance: 7,
        embedding,
        dimensions: embCtx.dimensions,
        provider: embCtx.providerName,
      });
      ctx.audit.log({
        action: "memory.save",
        details: {
          contentPreview: auditPreview(content),
          category: "general",
          importance: 7,
          memoryId: result.id,
          event: result.event,
        },
        success: true,
      });
      return {
        saved: true,
        events: [{ id: result.id, event: result.event }],
      };
    } catch (err) {
      if (err instanceof AuthorityLostError) throw err;
      const message = auditFailure(ctx, "memory.save", undefined, err, "saveMemory");
      return { saved: false, error: message };
    }
  },
});