// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useParams } from "next/navigation";
import { api, isForbidden, type ConversationListItem } from "@/lib/api";
import { useResource } from "@/hooks/use-resource";

const PAGE_SIZE = 30;
const NONE: ConversationListItem[] = [];

export function useConversations() {
  const { orgSlug, workspaceSlug } = useParams<{ orgSlug: string; workspaceSlug: string }>();
  const { data, error, loading, reload } = useResource(["playground-conversations", orgSlug, workspaceSlug], () =>
    api.conversations.list({ limit: PAGE_SIZE }).then((result) => result.conversations),
  );

  return {
    conversations: data ?? NONE,
    loading: loading && data === undefined,
    // A role that may not read the conversations has no history here: nothing to retry.
    failed: error !== undefined && data === undefined && !isForbidden(error),
    refresh: reload,
  };
}
