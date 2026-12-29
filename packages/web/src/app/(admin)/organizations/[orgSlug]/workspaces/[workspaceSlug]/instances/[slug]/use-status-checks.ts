// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useEffect, useState } from "react";
import {
  api,
  isForbidden,
  type ChannelConfig,
  type Instance,
  type InstanceHook,
  type RoomConfigResponse,
  type SecretStatus,
  type SkillState,
  type ToolState,
} from "@/lib/api";
import { parseUTC } from "@/lib/format";
import { runStatusChecks, statusVerdict, type AgentCheck } from "./status-checks";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Collects everything `runStatusChecks` needs once at the agent-page boundary.
 * Status and configuration sections share the returned result, and successful
 * writes can call `refresh` when none of the three input objects changed.
 *
 * Seven requests, all GET, all in parallel, all ALLOWED TO FAIL: each check reads
 * `null` as "I could not look" and stays silent, so a viewer who cannot read
 * secrets sees the checks that do not need them rather than a page-wide error.
 * A failed fetch here costs a check, never the page. One that failed for another
 * reason than the role sets `failed`: the list is then incomplete, not all clear.
 *
 * The hook stays local to the page instead of adding a cache layer for seven GETs.
 */
export function useStatusChecks({
  instance,
  tools,
  toolsReadable = true,
  skills,
}: {
  instance: Instance | null;
  tools: ToolState[];
  toolsReadable?: boolean;
  skills: SkillState[];
}): {
  checks: AgentCheck[];
  verdict: ReturnType<typeof statusVerdict>;
  loading: boolean;
  /** Some reads failed, so some checks did not run. */
  failed: boolean;
  refresh: () => void;
} {
  const [checks, setChecks] = useState<AgentCheck[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!instance) return;
    let cancelled = false;
    const slug = instance.slug;

    (async () => {
      const reads = await Promise.allSettled([
          api.secrets.list(slug),
          api.channels.list(slug),
          // One row: the checks read the counts, which cover every document.
          api.knowledge.list(slug, { limit: 1 }),
          api.hooks.list(slug),
          api.hooks.functions(),
          api.room.get(slug),
          api.optouts.list(slug, { status: "opted_out" }),
        ]);
      const [secrets, channels, knowledge, hooks, hookFunctions, room, optOuts] = reads;

      if (cancelled) return;
      setFailed(reads.some((r) => r.status === "rejected" && !isForbidden(r.reason)));

      const value = <T,>(r: PromiseSettledResult<T>): T | null =>
        r.status === "fulfilled" ? r.value : null;

      const since = Date.now() - SEVEN_DAYS_MS;
      const optOutList = value(optOuts)?.optouts ?? null;

      setChecks(
        runStatusChecks({
          instance,
          tools,
          toolsReadable,
          skills,
          optedOutCount: optOutList === null ? null : optOutList.length,
          secrets: (value(secrets)?.secrets ?? null) as SecretStatus[] | null,
          channels: (value(channels)?.channels ?? null) as ChannelConfig[] | null,
          documentCounts: value(knowledge),
          hooks: (value(hooks)?.hooks ?? null) as InstanceHook[] | null,
          hookFunctions: value(hookFunctions)?.hookFunctions.map((f) => f.name) ?? null,
          room: value(room) as RoomConfigResponse | null,
          // Only the recent ones: a count since the beginning of time never falls,
          // so it would light up once and stay lit for good.
          recentOptOuts:
            optOutList === null
              ? null
              : optOutList.filter(
                  (c) => c.updatedAt !== null && parseUTC(c.updatedAt).getTime() >= since,
                ).length,
        }),
      );
      setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [instance, tools, toolsReadable, skills, revision]);

  return { checks, verdict: statusVerdict(checks), loading, failed, refresh };
}

export type StatusChecksState = ReturnType<typeof useStatusChecks>;
