// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type LangSmithKeyLookup } from "@/lib/api";

/** Long enough that typing a key by hand asks LangSmith once, not at every character. */
const DEBOUNCE_MS = 500;

export interface KeyQuestion {
  /** The key being typed, or null for the one the agent already holds. */
  apiKey: string | null;
  workspaceId: string | null;
}

/**
 * Asks the engine what LangSmith says of a key, whenever the question changes.
 *
 * `result` is null while there is no answer to the CURRENT question, so an
 * answer about the previous key is never shown, or saved, for this one.
 */
export function useLangsmithKeyLookup(
  slug: string,
  question: KeyQuestion | null,
  onAnswer: (question: KeyQuestion, result: LangSmithKeyLookup) => void,
) {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ id: string; result: LangSmithKeyLookup } | null>(null);
  const id = question ? JSON.stringify([slug, question.apiKey, question.workspaceId, attempt]) : null;
  const onAnswerRef = useRef(onAnswer);
  useEffect(() => {
    onAnswerRef.current = onAnswer;
  });

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const [, apiKey, workspaceId] = JSON.parse(id) as [string, string | null, string | null];
    const timer = setTimeout(async () => {
      const result = await api.langsmith
        .lookupKey(slug, { ...(apiKey ? { apiKey } : {}), ...(workspaceId ? { workspaceId } : {}) })
        // The engine did not answer, or this person may not ask: the key is unverified either way.
        .catch((): LangSmithKeyLookup => ({ status: "unreachable" }));
      if (cancelled) return;
      onAnswerRef.current({ apiKey, workspaceId }, result);
      setAnswer({ id, result });
    }, apiKey ? DEBOUNCE_MS : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [id, slug]);

  const result = id !== null && answer?.id === id ? answer.result : null;
  return { result, checking: id !== null && result === null, retry: useCallback(() => setAttempt((n) => n + 1), []) };
}
