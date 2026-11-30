// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { cn } from "@/lib/utils";

export interface SharePart {
  key: string;
  label: string;
  value: number;
}

/**
 * The fills of the parts, in a fixed order that never cycles: the largest part
 * is always black, the second the accent, then lighter greys. Each comes with
 * the ink that stays legible on it. Five at most: a longer list is folded into
 * "others" before it gets here (`foldTail`).
 */
const FILLS = [
  { fill: "bg-foreground", ink: "text-background" },
  { fill: "bg-accent", ink: "text-accent-foreground" },
  { fill: "bg-foreground/55", ink: "text-background" },
  { fill: "bg-foreground/25", ink: "text-foreground" },
  { fill: "bg-foreground/10", ink: "text-foreground" },
] as const;

export const MAX_SHARE_PARTS = FILLS.length;

/**
 * The largest parts by name and the rest folded into one "others" part, so a
 * whole with many small parts still reads as at most `MAX_SHARE_PARTS` blocks.
 * Parts already marked as a tail (`keepLast`) stay last, after the fold.
 */
export function foldTail(
  parts: readonly SharePart[],
  othersLabel: (count: number) => string,
  max = MAX_SHARE_PARTS,
): SharePart[] {
  const sorted = [...parts].filter((p) => p.value > 0).sort((a, b) => b.value - a.value);
  if (sorted.length <= max) return sorted;
  const named = sorted.slice(0, max - 1);
  const rest = sorted.slice(max - 1);
  return [...named, { key: "__others", label: othersLabel(rest.length), value: rest.reduce((sum, p) => sum + p.value, 0) }];
}

/**
 * One whole split into its parts: a bar of blocks, each part's share printed on
 * it where it fits, and a legend that names every part with its figure. `thin`
 * is the compact form for a second, smaller split under the first (the tiers
 * under the models), where the figures sit in the legend line instead.
 */
export function SegmentedShare({
  parts,
  formatValue = String,
  thin = false,
  label,
}: {
  parts: readonly SharePart[];
  formatValue?: (value: number) => string;
  thin?: boolean;
  /** What the bar shows, for a screen reader: the legend below carries the figures. */
  label: string;
}) {
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  if (total <= 0) return null;
  const shown = parts.slice(0, MAX_SHARE_PARTS);
  const pct = (value: number) => Math.round((value / total) * 100);

  return (
    <div className="flex flex-col gap-3">
      <div
        role="img"
        aria-label={label}
        className={cn("flex w-full gap-0.5 overflow-hidden", thin ? "h-2 rounded-full" : "h-24 rounded-lg")}
      >
        {shown.map((part, i) => (
          <div
            key={part.key}
            className={cn(
              "flex min-w-1 items-end px-1.5 pb-1.5 text-xs font-semibold tabular-nums",
              FILLS[i].fill,
              FILLS[i].ink,
            )}
            style={{ width: `${(part.value / total) * 100}%` }}
          >
            {!thin && pct(part.value) >= 12 ? `${pct(part.value)}%` : null}
          </div>
        ))}
      </div>
      <ul className={cn(thin ? "flex flex-wrap gap-x-4 gap-y-1" : "flex flex-col gap-2")}>
        {shown.map((part, i) => (
          <li key={part.key} className="flex min-w-0 items-center gap-2 text-sm">
            <span aria-hidden className={cn("size-2.5 shrink-0 rounded-[2px] ring-1 ring-border", FILLS[i].fill)} />
            <span className={cn("min-w-0 truncate", !thin && "flex-1")} title={part.label}>
              {part.label}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {thin ? `${pct(part.value)}%` : `${pct(part.value)}% · ${formatValue(part.value)}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
