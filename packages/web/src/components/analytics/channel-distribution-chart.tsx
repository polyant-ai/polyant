// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ChannelRow } from "@/lib/api";
import { useI18n } from "@/lib/i18n/context";
import { useFormat } from "@/lib/use-format";
import { SegmentedShare, foldTail } from "./segmented-share";
import { channelLabel } from "./channels";

interface ChannelDistributionChartProps {
  data: ChannelRow[];
}

/** Conversations per channel, busiest first. */
export function ChannelDistributionChart({ data }: ChannelDistributionChartProps) {
  const { t } = useI18n();
  const fmt = useFormat();

  // The largest channels by name, the rest as "others".
  const parts = useMemo(
    () =>
      foldTail(
        data.map((r) => ({ key: r.channel, label: channelLabel(r.channel), value: r.conversations })),
        (count) => t("analytics.charts.otherChannels", { count }),
      ),
    [data, t],
  );

  return (
    <Card className="h-full">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{t("analytics.charts.channelDistribution")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-center">
        {parts.length === 0 ? (
          <div className="flex h-[200px] items-center justify-center text-sm text-muted-foreground">
            {t("analytics.noData")}
          </div>
        ) : (
          <SegmentedShare parts={parts} formatValue={fmt.number} label={t("analytics.charts.channelDistribution")} />
        )}
      </CardContent>
    </Card>
  );
}
