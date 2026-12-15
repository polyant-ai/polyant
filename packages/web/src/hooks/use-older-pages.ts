// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** How many messages a transcript loads at a time. */
export const MESSAGE_PAGE_SIZE = 50;

export interface OlderPageRequest {
  offset: number;
  limit: number;
  /** Always chronological: the caller prepends the result as-is. */
  order: "asc";
}

/**
 * The page just before a loaded window that starts at `windowStart` (its first
 * message's position from the start of the conversation), or null at the start.
 * Counted from the start, the position does not move when new messages arrive,
 * and `limit` stops at the window, so a page never repeats a message on screen.
 */
export function olderPageRequest(windowStart: number, pageSize = MESSAGE_PAGE_SIZE): OlderPageRequest | null {
  if (windowStart <= 0) return null;
  const offset = Math.max(0, windowStart - pageSize);
  return { offset, limit: windowStart - offset, order: "asc" };
}

/**
 * A transcript that opens on its newest messages and loads the previous page
 * when the reader scrolls to the top. Put `sentinelRef` on an empty element at
 * the top of the scrolling container. `loadOlder` prepends a page and answers
 * whether it did; the reader's place on screen is kept when the page lands.
 * `content` is whatever changes when messages are added, prepended or replaced.
 */
export function useOlderPages(
  scrollRef: RefObject<HTMLElement | null>,
  { hasOlder, loadOlder, content }: { hasOlder: boolean; loadOlder: () => Promise<boolean>; content: unknown },
) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const busy = useRef(false);
  const heightBefore = useRef<number | null>(null);
  const load = useRef(loadOlder);
  useEffect(() => {
    load.current = loadOlder;
  }, [loadOlder]);

  const loadPage = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setLoadingOlder(true);
    heightBefore.current = scrollRef.current?.scrollHeight ?? 0;
    try {
      if (!(await load.current())) heightBefore.current = null;
    } catch {
      heightBefore.current = null;
    } finally {
      busy.current = false;
      setLoadingOlder(false);
    }
  }, [scrollRef]);

  // After a page is prepended, keep the reader on the message they were reading.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (heightBefore.current == null || !el) return;
    el.scrollTop = el.scrollHeight - heightBefore.current;
    heightBefore.current = null;
  }, [content, scrollRef]);

  // Load the previous page when the top of the transcript comes into view. Watched
  // again after each change, so a short page that leaves the top visible loads the next.
  useEffect(() => {
    if (!hasOlder) return;
    const sentinel = sentinelRef.current;
    const root = scrollRef.current;
    if (!sentinel || !root) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) void loadPage();
    }, { root, threshold: 0 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasOlder, content, loadPage, scrollRef]);

  return { sentinelRef, loadingOlder };
}
