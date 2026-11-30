// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useMemo } from "react";
import { TriangleAlert } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ToolLatencyRow, ToolRow } from "@/lib/api";
import { formatLatency } from "@/lib/format";
import { useI18n } from "@/lib/i18n/context";
import { useFormat } from "@/lib/use-format";

/** Below this share of successful calls a tool's success rate is drawn as a problem. */
const SUCCESS_WARNING = 0.95;
const MAX_ROWS = 10;

interface ToolTableRow {
  tool: string;
  calls: number;
  successRate: number | null;
  p95: number | null;
}

/**
 * How often each tool ran and how well, in one place.
 *
 * The counts come from the conversation steps and the timings from the
 * pipeline traces, which the API returns as two lists; they used to be two
 * cards, a coloured bar chart and a latency chart, and a slow tool could not
 * be read against how often it ran. A tool the traces have no timing for
 * shows a dash rather than a guess.
 */
export function mergeToolRows(usage: readonly ToolRow[], latency: readonly ToolLatencyRow[]): ToolTableRow[] {
  const timing = new Map(latency.map((row) => [row.tool, row]));
  const rows: ToolTableRow[] = usage.map((row) => {
    const t = timing.get(row.tool);
    return { tool: row.tool, calls: row.count, successRate: t?.successRate ?? null, p95: t?.p95 ?? null };
  });
  const counted = new Set(usage.map((row) => row.tool));
  for (const t of latency) {
    if (!counted.has(t.tool)) rows.push({ tool: t.tool, calls: t.callCount, successRate: t.successRate, p95: t.p95 });
  }
  return rows.sort((a, b) => b.calls - a.calls).slice(0, MAX_ROWS);
}

/**
 * The most called tools as bars of their calls, largest first. A tool that
 * fails often carries a warning chip with its success rate beside its count,
 * so the one to look at stands out without reading every row.
 */
export function ToolTable({ usage, latency }: { usage: readonly ToolRow[]; latency: readonly ToolLatencyRow[] }) {
  const { t } = useI18n();
  const fmt = useFormat();
  const rows = useMemo(() => mergeToolRows(usage, latency), [usage, latency]);
  const maxCalls = rows[0]?.calls ?? 0;

  return (
    <Card className="h-full">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{t("analytics.charts.tools")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-center">
        {rows.length === 0 ? (
          <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
            {t("analytics.noData")}
          </div>
        ) : (
          <ul className="flex flex-col gap-3">
            {rows.map((row) => {
              const failing = row.successRate !== null && row.successRate < SUCCESS_WARNING;
              return (
                <li key={row.tool} className="flex flex-col gap-1.5 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate font-mono text-xs" title={row.tool}>
                      {row.tool}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {failing && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning">
                          <TriangleAlert className="size-3" aria-hidden="true" />
                          {t("analytics.table.successShort", { value: `${((row.successRate as number) * 100).toFixed(1)}%` })}
                          <span className="sr-only">{t("analytics.table.oftenFails")}</span>
                        </span>
                      )}
                      {row.p95 !== null && <span className="text-xs text-muted-foreground tabular-nums">p95 {formatLatency(row.p95)}</span>}
                      <span className="w-12 text-right tabular-nums">{fmt.number(row.calls)}</span>
                    </span>
                  </div>
                  <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <span
                      className="block h-full rounded-full bg-foreground"
                      style={{ width: `${maxCalls > 0 ? (row.calls / maxCalls) * 100 : 0}%` }}
                    />
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
