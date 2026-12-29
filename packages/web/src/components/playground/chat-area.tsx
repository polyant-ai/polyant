// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, MessageSquareCode, Database, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { MessageBubble } from "./message-bubble";
import { HookExecutionPill, hookStartedAt } from "@/components/messages/hook-execution-pill";
import { formatActivityTimestamp, parseUTC } from "@/lib/format";
import { ChatInput } from "./chat-input";
import { InstanceSelector } from "./instance-selector";
import { ChatHistoryDialog } from "./chat-sidebar";
import { DebugSheet, type DebugSheetTarget } from "@/components/messages/debug-sheet";
import { ContextStoreSheet } from "@/components/messages/context-store-sheet";
import { useI18n } from "@/lib/i18n/context";
import { useDetailedView } from "@/hooks/use-detailed-view";
import { useFollowBottom } from "@/hooks/use-follow-bottom";
import { useOlderPages } from "@/hooks/use-older-pages";
import { JumpToLatest } from "@/components/messages/jump-to-latest";
import type { ChatMessage } from "./use-chat";
import type { ConversationListItem, HookExecution } from "@/lib/api";

interface ChatAreaProps {
  messages: ChatMessage[];
  historicalHookExecutions: HookExecution[];
  /** True while a loaded conversation has older messages not loaded yet. */
  hasOlder?: boolean;
  /** Load the page before the loaded messages; answers whether it landed. */
  onLoadOlder?: () => Promise<boolean>;
  isStreaming: boolean;
  instanceSlug: string;
  error: string | null;
  conversations: ConversationListItem[];
  conversationsLoading: boolean;
  /** Set when the conversation history could not be read. */
  onRetryConversations?: () => void;
  activeConversationId: string | null;
  onSend: (text: string) => void;
  onStop: () => void;
  onInstanceChange: (slug: string) => void;
  onNewChat: () => void;
  onSelectConversation: (conversationId: string) => void;
}

export function ChatArea({
  messages,
  historicalHookExecutions,
  hasOlder = false,
  onLoadOlder,
  isStreaming,
  instanceSlug,
  error,
  conversations,
  conversationsLoading,
  onRetryConversations,
  activeConversationId,
  onSend,
  onStop,
  onInstanceChange,
  onNewChat,
  onSelectConversation,
}: ChatAreaProps) {
  const { t, locale } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [debugTarget, setDebugTarget] = useState<DebugSheetTarget | null>(null);
  const [stateOpen, setStateOpen] = useState(false);
  // The picked agent's name, reported by the selector.
  const [pickedName, setPickedName] = useState<string | null>(null);
  const [showActivity, setShowActivity] = useDetailedView();

  const timeline = useMemo(() => {
    const items: ({ kind: "message"; message: ChatMessage; ts: number } | { kind: "hook"; execution: HookExecution; ts: number })[] =
      messages.map((message) => ({ kind: "message", message, ts: message.createdAt ? parseUTC(message.createdAt).getTime() : Number.MAX_SAFE_INTEGER }));
    const oldestMessage = Math.min(...items.map((item) => item.ts));
    for (const execution of historicalHookExecutions) {
      const ts = parseUTC(hookStartedAt(execution)).getTime();
      if (ts >= oldestMessage) items.push({ kind: "hook", execution, ts });
    }
    return items.sort((a, b) => a.ts - b.ts);
  }, [messages, historicalHookExecutions]);

  // Follow the conversation as it grows, gliding while a reply streams in,
  // unless the reader has scrolled up to read something older.
  const { sentinelRef, loadingOlder } = useOlderPages(scrollRef, {
    hasOlder: hasOlder && Boolean(onLoadOlder),
    loadOlder: onLoadOlder ?? (async () => false),
    content: messages,
  });
  const { following, jumpToBottom } = useFollowBottom(scrollRef, true, timeline, { smooth: isStreaming });
  // Another conversation, or a new message of one's own, starts at the bottom
  // whatever was being read before.
  useEffect(() => {
    jumpToBottom();
  }, [activeConversationId, jumpToBottom]);
  const send = (text: string) => {
    jumpToBottom();
    onSend(text);
  };

  return (
    <div className="flex flex-1 flex-col" data-tour="chat-box">
      {/* Header with instance selector + actions */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <InstanceSelector
          value={instanceSlug}
          onChange={onInstanceChange}
          onNameChange={setPickedName}
          disabled={isStreaming}
        />

        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <Label htmlFor="playground-activity" className="mr-2 flex items-center gap-2 text-sm font-normal text-muted-foreground">
            <Switch id="playground-activity" checked={showActivity} onCheckedChange={setShowActivity} />
            {t("conversations.detail.detailedToggle")}
          </Label>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label={t("conversations.state.button")}
                disabled={!activeConversationId}
                onClick={() => setStateOpen(true)}
              >
                <Database className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("conversations.state.button")}</TooltipContent>
          </Tooltip>
          <ChatHistoryDialog
            conversations={conversations}
            loading={conversationsLoading}
            onRetry={onRetryConversations}
            activeConversationId={activeConversationId}
            onSelectConversation={onSelectConversation}
          />
          <Button size="sm" onClick={onNewChat}>
            <Plus className="mr-2 size-4" />
            {t("playground.newChat")}
          </Button>
        </div>
      </div>

      {/* Messages area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto">
        {messages.length === 0 ? (
          <div className="flex h-full min-h-[400px] flex-col items-center justify-center text-center">
            <MessageSquareCode className="size-12 text-muted-foreground/30" />
            <h2 className="mt-4 text-xl font-semibold tracking-tight">
              {t("playground.title")}
            </h2>
            <p className="mt-2 max-w-sm text-sm text-muted-foreground">
              {pickedName
                ? t("playground.emptyHintAgent", { name: pickedName })
                : t("playground.emptyHint")}
            </p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4 p-4">
            <div ref={sentinelRef} aria-hidden="true" />
            {loadingOlder && (
              <div className="flex justify-center py-2">
                <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label={t("common.loading")} />
              </div>
            )}
            {timeline.map((item) => {
              if (item.kind === "hook") {
                return showActivity ? <HookExecutionPill key={`hook-${item.execution.id}`} execution={item.execution} timestamp={formatActivityTimestamp(hookStartedAt(item.execution), locale)} /> : null;
              }
              const msg = item.message;
              const messageId = msg.dbMessageId ?? msg.id;
              // Inspect affordance only when we can address the persisted turn:
              // a known conversationId + a DB message id, and not the live stream.
              const canInspect =
                msg.role === "assistant" &&
                !msg.isStreaming &&
                !!activeConversationId &&
                !!messageId;
              return (
                <MessageBubble
                  key={msg.id}
                  message={msg}
                  showActivity={showActivity}
                  onDebugClick={
                    canInspect
                      ? () =>
                          setDebugTarget({
                            conversationId: activeConversationId,
                            messageId,
                            instanceId: instanceSlug,
                          })
                      : undefined
                  }
                />
              );
            })}
          </div>
        )}
        {!following && <JumpToLatest onClick={jumpToBottom} />}
      </div>

      {/* Error */}
      {error && (
        <div className="border-t border-destructive/20 bg-destructive/5 px-4 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* Input */}
      <ChatInput
        onSend={send}
        onStop={onStop}
        isStreaming={isStreaming}
        disabled={!instanceSlug}
      />

      <DebugSheet
        open={debugTarget !== null}
        onOpenChange={(o) => !o && setDebugTarget(null)}
        target={debugTarget}
      />
      <ContextStoreSheet
        open={stateOpen}
        onOpenChange={setStateOpen}
        conversationId={activeConversationId}
        instanceId={instanceSlug}
      />
    </div>
  );
}
