// SPDX-License-Identifier: AGPL-3.0-or-later

import { chat } from "../ai-gateway/index.js";
import { conversationStore } from "../conversations/index.js";
import { asInstanceSlug, type InstanceUuid } from "../instances/identifiers.js";
import type { LangSmithConfig } from "../ai-gateway/langsmith.js";

interface GenerateTitleOptions {
  conversationId: string;
  /** The conversation `content` comes from (`ConversationStore.getRowId`), read before its messages. */
  conversationRowId: string;
  instanceId: string;
  agentId?: InstanceUuid;
  provider?: string;
  apiKeys?: Record<string, string>;
  langsmith?: LangSmithConfig | null | undefined;
  content: string;
  context?: string;
}

export async function generateConversationTitle(opts: GenerateTitleOptions): Promise<void> {
  const existingTitle = await conversationStore.getTitle(opts.conversationId);
  if (existingTitle) return;

  const contextClause = opts.context ? ` ${opts.context}` : "";
  const system = `Generate a short conversation title (max 6-8 words) with a single relevant emoji at the very start. Match the language of the user's message.${contextClause} Respond ONLY with the title, nothing else: no speaker label such as "User:" or "Assistant:", no quotation marks. Examples: "🐍 Tutorial gioco snake in Python", "📊 Sales dashboard design"`;

  const titleResponse = await chat({
    tier: "fast",
    provider: opts.provider,
    apiKeys: opts.apiKeys,
    langsmith: opts.langsmith ?? undefined,
    system,
    messages: [{ role: "user", content: opts.content }],
  }, { conversationId: opts.conversationId, instanceId: asInstanceSlug(opts.instanceId), agentId: opts.agentId, callType: "service", purpose: "title" });

  const title = titleResponse.text.trim();
  // Only over no title: the user may have renamed the conversation while the model wrote this one.
  if (title) {
    await conversationStore.setTitleIfUntitled(opts.conversationId, opts.conversationRowId, title);
  }
}
