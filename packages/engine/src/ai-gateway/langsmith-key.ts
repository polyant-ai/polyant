// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a LangSmith API key can reach, asked to LangSmith itself.
 *
 * A key belongs to one organization and an organization lives in one region, so
 * exactly one region accepts it: the region is found, never chosen. A key can
 * cover one workspace, several or the whole organization; when it is not tied to
 * one, LangSmith refuses traces that do not name the workspace.
 *
 * Two questions per region, neither of which stores anything:
 * - the workspaces the key sees (a tracing-only key may not list them);
 * - an empty batch of runs, refused as empty (422) only once the key was
 *   accepted for writing, and with 401/403 otherwise.
 */

import { z } from "zod";
import { LANGSMITH_API_URLS, LANGSMITH_REGIONS, type LangSmithRegion } from "./langsmith-regions.js";

const TIMEOUT_MS = 8_000;
/** A stop for a cursor that never ends; an organization has far fewer workspaces than this many pages. */
const MAX_PAGES = 20;

export interface LangSmithWorkspace {
  id: string;
  name: string;
}

export type LangSmithKeyLookup =
  | {
      status: "found";
      region: LangSmithRegion;
      /** Empty for a tracing-only key, which may not list them. */
      workspaces: LangSmithWorkspace[];
      /** Whether traces sent with this key, and the workspace asked about if any, are accepted. */
      canTrace: boolean;
    }
  /** Every region answered and none accepts the key. */
  | { status: "rejected" }
  /** No region accepts the key, and at least one did not answer. */
  | { status: "unreachable" };

const workspacesPage = z.object({
  items: z.array(z.object({ id: z.string(), display_name: z.string(), is_deleted: z.boolean().optional() })),
  next_cursor: z.string().nullish(),
});

type Answer<T> = { kind: "accepted"; value: T } | { kind: "refused" } | { kind: "unknown" };

const REFUSED = new Set([401, 403]);

async function listWorkspaces(baseUrl: string, apiKey: string, signal: AbortSignal): Promise<Answer<LangSmithWorkspace[]>> {
  const found: LangSmithWorkspace[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL("/api/v2/workspaces", baseUrl);
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { headers: { "x-api-key": apiKey }, signal });
    if (REFUSED.has(res.status)) return { kind: "refused" };
    if (!res.ok) return { kind: "unknown" };
    const body = workspacesPage.parse(await res.json());
    for (const w of body.items) if (!w.is_deleted) found.push({ id: w.id, name: w.display_name });
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  return { kind: "accepted", value: found };
}

async function canSendTraces(
  baseUrl: string,
  apiKey: string,
  workspaceId: string | undefined,
  signal: AbortSignal,
): Promise<Answer<true>> {
  const res = await fetch(new URL("/runs/batch", baseUrl), {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "content-type": "application/json",
      ...(workspaceId ? { "x-tenant-id": workspaceId } : {}),
    },
    body: JSON.stringify({ post: [], patch: [] }),
    signal,
  });
  if (REFUSED.has(res.status)) return { kind: "refused" };
  return res.ok || res.status === 422 ? { kind: "accepted", value: true } : { kind: "unknown" };
}

/** A region that does not answer, or answers something else, is neither a yes nor a no. */
const orUnknown = <T>(answer: Promise<Answer<T>>): Promise<Answer<T>> => answer.catch(() => ({ kind: "unknown" }));

export async function lookupLangSmithKey(apiKey: string, workspaceId?: string): Promise<LangSmithKeyLookup> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const answers = await Promise.all(
    LANGSMITH_REGIONS.map(async (region) => {
      const baseUrl = LANGSMITH_API_URLS[region];
      const [list, send] = await Promise.all([
        orUnknown(listWorkspaces(baseUrl, apiKey, signal)),
        orUnknown(canSendTraces(baseUrl, apiKey, workspaceId, signal)),
      ]);
      return { region, list, send };
    }),
  );

  const home = answers.find(({ list, send }) => list.kind === "accepted" || send.kind === "accepted");
  // The home region answered only half: "cannot trace" or "no workspaces" would be a guess.
  if (home && home.list.kind !== "unknown" && home.send.kind !== "unknown") {
    return {
      status: "found",
      region: home.region,
      workspaces: home.list.kind === "accepted" ? home.list.value : [],
      canTrace: home.send.kind === "accepted",
    };
  }
  const allAnswered = answers.every(({ list, send }) => list.kind !== "unknown" && send.kind !== "unknown");
  return { status: allAnswered ? "rejected" : "unreachable" };
}
