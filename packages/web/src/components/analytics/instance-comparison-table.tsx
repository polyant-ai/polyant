// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { InstanceComparisonRow } from "@/lib/api";
import { useI18n } from "@/lib/i18n/context";
import { useFormat } from "@/lib/use-format";
import { cn } from "@/lib/utils";

interface InstanceComparisonTableProps {
  data: InstanceComparisonRow[];
}

/**
 * What each agent cost in the period, as bars largest first, with its
 * conversations beside the figure. The agent that costs the most per
 * conversation is drawn in the accent: the most expensive in total is
 * usually just the busiest, the one per conversation is the one to look at.
 */
export function InstanceComparisonTable({ data }: InstanceComparisonTableProps) {
  const { t } = useI18n();
  const fmt = useFormat();
  const rows = useMemo(() => [...data].sort((a, b) => b.cost - a.cost), [data]);
  const maxCost = rows[0]?.cost ?? 0;
  // Only among two agents or more: a lone agent is the dearest of nothing.
  const dearest = useMemo(() => {
    const counted = rows.filter((row) => row.conversations > 0);
    if (counted.length < 2) return null;
    let best = counted[0];
    for (const row of counted) {
      if (row.cost / row.conversations > best.cost / best.conversations) best = row;
    }
    return best.instanceId;
  }, [rows]);

  return (
    <Card className="h-full">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{t("analytics.charts.instanceComparison")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-center">
        {rows.length === 0 ? (
          <div className="flex h-[100px] items-center justify-center text-sm text-muted-foreground">
            {t("analytics.noData")}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <ul className="flex flex-col gap-2.5">
              {rows.map((row) => (
                <li key={row.instanceId} className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-3 text-sm sm:grid-cols-[minmax(8rem,14rem)_minmax(0,1fr)]">
                  <span className="truncate" title={row.name}>
                    {row.name}
                  </span>
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn("h-3.5 rounded-r-sm", row.instanceId === dearest ? "bg-accent" : "bg-foreground")}
                      style={{ width: `${maxCost > 0 ? Math.max(1, (row.cost / maxCost) * 70) : 0}%` }}
                    />
                    <span className="shrink-0 font-medium tabular-nums">{fmt.currency(row.cost)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      · {t("analytics.table.conversationsCount", { count: row.conversations })}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            {dearest && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <span aria-hidden className="size-2.5 rounded-[2px] bg-accent ring-1 ring-border" />
                {t("analytics.charts.dearestPerConversation")}
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
