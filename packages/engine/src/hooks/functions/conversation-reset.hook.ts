// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineHook } from "@polyant-ai/plugin-sdk";
// First-party hook: importing the engine's own store is fine in-tree, but it makes
// this function non-portable as an external plugin. If reset is ever needed from a
// plugin, expose it as a method on `ctx.conversation` in the SDK instead.
import { conversationStore } from "../../conversations/index.js";
import { allTenantsScope, type TenantScope } from "../../authz/scope-filter.js";
import { createLogger } from "../../utils/create-logger.js";
import { AuthorityLostError, assertTurnAuthority } from "../../channels/turn-authority.js";
import type { EngineHookDefinition } from "../hook-types.js";

const log = createLogger();

/** Whole-message keyword, matched case-insensitively. Deliberately not configurable. */
const KEYWORD = "RESET";

/** Random 5-digit archive suffix (10000–99999 — always 5 chars). */
function randomSuffix(): string {
  return String(10000 + Math.floor(Math.random() * 90000));
}

/**
 * Pick an unused archive id: two random candidates, then a timestamp fallback, so a
 * collision can never make the rename fail.
 */
async function pickArchiveId(conversationId: string, scope: TenantScope): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const candidate = `${conversationId}#${randomSuffix()}`;
    // The cross-tenant scope is required, not optional: a hook runs outside any
    // request and has no organization, and the store's tenancy filter fails
    // closed — so a scope-less lookup would ALWAYS return null and this
    // collision check would be dead code. The reason travels with the call.
    if (!(await conversationStore.getConversation(candidate, scope))) return candidate;
  }
  return `${conversationId}#${Date.now()}`;
}

/**
 * Archive the current conversation on a `RESET` message, so a tester can start from a
 * clean slate without leaving the chat. A conversation id is derived from the channel
 * id (the phone number on WhatsApp), so colleagues sharing one number otherwise share
 * a single ever-growing conversation across test runs.
 *
 * The old conversation is renamed, never deleted: its history stays browsable in the
 * admin panel under the suffixed id (`conversation_state` moves with it), and the next
 * inbound message re-creates the canonical id empty. The halt carries `persist: false`
 * so the RESET exchange itself lands in neither conversation.
 *
 * Its one effect is a rename in the engine's own database, so it does not take
 * a channel run past its point of no return (`reach: "engine"`).
 */
const conversationReset: EngineHookDefinition = defineHook({
  name: "conversation-reset",
  description:
    'On a message that is exactly "RESET", archive the current conversation (rename it with a random 5-digit suffix) so the next message starts a fresh one. Intended for test instances.',
  summary: {
    "en-US": "Starts a fresh conversation when someone writes exactly \"RESET\".",
    "it-IT": "Avvia una nuova conversazione quando qualcuno scrive esattamente «RESET».",
  },
  handler: async (ctx) => {
    if (ctx.payload.message.text.trim().toUpperCase() !== KEYWORD) return;

    const conversationId = ctx.payload.conversation.id;
    try {
      // One scope for both statements: a hook runs outside any request and has
      // no organization to resolve, and the reason travels with the calls.
      const scope = allTenantsScope("conversation-reset hook: archives a conversation outside any request");
      const archiveId = await pickArchiveId(conversationId, scope);
      // After the lookup: a turn that lost its authority meanwhile renames nothing.
      assertTurnAuthority("conversation-reset");
      await conversationStore.renameConversation(conversationId, archiveId, scope);
      return {
        halt: { message: `RESET → ${archiveId.slice(conversationId.length)}`, persist: false },
      };
    } catch (err) {
      if (err instanceof AuthorityLostError) throw err;
      log.error("conversation-reset", `rename failed for ${conversationId}`, err);
      return {
        halt: { message: "RESET failed — the conversation was not archived.", persist: false },
      };
    }
  },
});

export default { ...conversationReset, reach: "engine" } satisfies EngineHookDefinition;
