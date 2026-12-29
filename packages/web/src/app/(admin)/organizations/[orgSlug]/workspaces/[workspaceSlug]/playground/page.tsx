// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useEffect, useRef } from "react";
import { ChatArea } from "@/components/playground/chat-area";
import { useChat } from "@/components/playground/use-chat";
import { useConversations } from "@/components/playground/use-conversations";

export default function PlaygroundPage() {
  const { conversations, loading, failed, refresh } = useConversations();
  const chat = useChat("");

  // Refresh conversation list when streaming completes
  const wasStreamingRef = useRef(false);
  useEffect(() => {
    if (wasStreamingRef.current && !chat.state.isStreaming) {
      refresh();
    }
    wasStreamingRef.current = chat.state.isStreaming;
  }, [chat.state.isStreaming, refresh]);

  const handleSend = useCallback(
    (text: string) => {
      chat.sendMessage(text);
    },
    [chat],
  );

  const handleNewChat = useCallback(() => {
    chat.newChat();
  }, [chat]);

  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      // Find the conversation to get the instanceId (slug)
      const conv = conversations.find(
        (c) => c.conversationId === conversationId,
      );
      // Pass instanceSlug directly to loadConversation — avoids setInstance resetting state
      chat.loadConversation(conversationId, conv?.instanceId ?? undefined);
    },
    [chat, conversations],
  );

  const handleInstanceChange = useCallback(
    (slug: string) => {
      chat.setInstance(slug);
    },
    [chat],
  );

  return (
    <div data-full-bleed className="-m-6 flex h-[calc(100vh-4rem)]">
      <ChatArea
        messages={chat.state.messages}
        historicalHookExecutions={chat.state.historicalHookExecutions}
        hasOlder={chat.state.historyStart > 0}
        onLoadOlder={chat.loadOlder}
        isStreaming={chat.state.isStreaming}
        instanceSlug={chat.state.instanceSlug}
        error={chat.state.error}
        conversations={conversations}
        conversationsLoading={loading}
        onRetryConversations={failed ? refresh : undefined}
        activeConversationId={chat.state.conversationId}
        onSend={handleSend}
        onStop={chat.stopStreaming}
        onInstanceChange={handleInstanceChange}
        onNewChat={handleNewChat}
        onSelectConversation={handleSelectConversation}
      />
    </div>
  );
}
