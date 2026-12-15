// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useMemo } from "react";
import { Line, LineChart, CartesianGrid, ReferenceDot, ReferenceLine, XAxis, YAxis } from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import type { DailyTrendRow, LatencyDailyRow } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { useI18n } from "@/lib/i18n/context";
import { useFormat } from "@/lib/use-format";
import { dailyCacheHitRates, dailyCostPerTurn, dayTick } from "./daily-series";

/**
 * One daily ratio as a line over the period. Days without a value are skipped:
 * the line joins the days that have one, and a quiet day draws no fall to zero.
 */
function DailyRatioCard({
  title,
  values,
  days,
  tick,
  format,
  domain,
  annotate = false,
}: {
  title: string;
  values: readonly (number | null)[];
  days: readonly string[];
  tick: (value: number) => string;
  format: (value: number) => string;
  domain?: [number, number];
  /** Draw the period's average as a reference line and label the highest and lowest day. */
  annotate?: boolean;
}) {
  const { t, locale } = useI18n();
  const chartConfig = { value: { label: title, color: "var(--chart-1)" } } satisfies ChartConfig;
  const rows = useMemo(() => days.map((date, i) => ({ date, value: values[i] })), [days, values]);
  const marks = useMemo(() => {
    if (!annotate) return null;
    const known = rows.filter((r): r is { date: string; value: number } => r.value !== null);
    if (known.length < 2) return null;
    const mean = known.reduce((sum, r) => sum + r.value, 0) / known.length;
    const high = known.reduce((a, b) => (b.value > a.value ? b : a));
    const low = known.reduce((a, b) => (b.value < a.value ? b : a));
    return { mean, high, low };
  }, [annotate, rows]);

  return (
    <Card className="h-full">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-center">
        {values.every((value) => value === null) ? (
          <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">
            {t("analytics.noData")}
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="h-[260px] w-full">
            <LineChart data={rows} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={dayTick} />
              <YAxis domain={domain} width="auto" tickLine={false} axisLine={false} tickMargin={8} tickFormatter={(v) => tick(Number(v))} />
              <ChartTooltip
                content={
                  <ChartTooltipContent
                    labelFormatter={(v) => formatDate(String(v), locale)}
                    formatter={(value) => (
                      <div className="flex flex-1 items-center justify-between gap-4 leading-none">
                        <span className="flex items-center gap-2 text-muted-foreground">
                          <span aria-hidden className="size-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: "var(--color-value)" }} />
                          {title}
                        </span>
                        <span className="font-mono font-medium tabular-nums text-foreground">{format(Number(value))}</span>
                      </div>
                    )}
                  />
                }
              />
              {marks && (
                <ReferenceLine
                  y={marks.mean}
                  stroke="var(--muted-foreground)"
                  strokeDasharray="4 4"
                  label={{ value: t("analytics.charts.average", { value: format(marks.mean) }), position: "insideTopRight", fontSize: 11, fill: "var(--muted-foreground)" }}
                />
              )}
              <Line dataKey="value" type="linear" stroke="var(--color-value)" strokeWidth={2} dot={false} connectNulls />
              {marks && (
                <ReferenceDot
                  x={marks.high.date}
                  y={marks.high.value}
                  r={5}
                  fill="var(--accent)"
                  stroke="var(--foreground)"
                  label={{ value: format(marks.high.value), position: "top", fontSize: 11, fontWeight: 600, fill: "var(--foreground)" }}
                />
              )}
              {marks && (
                <ReferenceDot
                  x={marks.low.date}
                  y={marks.low.value}
                  r={5}
                  fill="var(--background)"
                  stroke="var(--foreground)"
                  label={{ value: format(marks.low.value), position: "bottom", fontSize: 11, fontWeight: 600, fill: "var(--foreground)" }}
                />
              )}
            </LineChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/**
 * The period's cache hit rate as a figure on a 0–100% meter, with the daily
 * trend under it on a narrow scale: on a full 0–100% axis the days, which move
 * a few points, drew a flat line. The scale's ends are printed on it.
 */
export function CacheHitRateChart({ data, days }: { data: DailyTrendRow[]; days: readonly string[] }) {
  const { t, locale } = useI18n();
  const values = useMemo(() => dailyCacheHitRates(data, days), [data, days]);
  const overall = useMemo(() => {
    const prompt = data.reduce((sum, row) => sum + row.promptTokens, 0);
    return prompt > 0 ? data.reduce((sum, row) => sum + row.cachedInputTokens, 0) / prompt : null;
  }, [data]);
  const rows = useMemo(() => days.map((date, i) => ({ date, value: values[i] })), [days, values]);
  const known = values.filter((v): v is number => v !== null);
  const lo = known.length > 0 ? Math.max(0, Math.floor(Math.min(...known) * 100 - 1) / 100) : 0;
  const hi = known.length > 0 ? Math.min(1, Math.ceil(Math.max(...known) * 100 + 1) / 100) : 1;
  const title = t("analytics.charts.cacheHitRate");
  const chartConfig = { value: { label: title, color: "var(--chart-1)" } } satisfies ChartConfig;

  return (
    <Card className="h-full">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col justify-center">
        {overall === null ? (
          <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">
            {t("analytics.noData")}
          </div>
        ) : (
      <div className="flex flex-col gap-4">
        <div className="flex items-baseline gap-3">
          <span className="text-5xl font-semibold tracking-tight tabular-nums">{percent(overall ?? 0)}</span>
          <span className="text-sm text-muted-foreground">{t("analytics.charts.cacheHitRateHint")}</span>
        </div>
        <div className="flex flex-col gap-1">
          <div className="h-2.5 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((overall ?? 0) * 100)} aria-label={title}>
            <div className="h-full rounded-full bg-foreground" style={{ width: `${(overall ?? 0) * 100}%` }} />
          </div>
          <div className="flex justify-between text-xs text-muted-foreground"><span>0%</span><span>100%</span></div>
        </div>
        <ChartContainer config={chartConfig} className="h-[110px] w-full">
          <LineChart data={rows} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
            <YAxis domain={[lo, hi]} ticks={[lo, hi]} width="auto" tickLine={false} axisLine={false} tickFormatter={(v) => percent(Number(v))} />
            <XAxis dataKey="date" hide />
            <ChartTooltip content={<ChartTooltipContent labelFormatter={(v) => formatDate(String(v), locale)} formatter={(value) => percent(Number(value))} />} />
            <Line dataKey="value" type="linear" stroke="var(--color-value)" strokeWidth={2} dot={false} connectNulls />
          </LineChart>
        </ChartContainer>
      </div>
        )}
      </CardContent>
    </Card>
  );
}

export function CostPerTurnChart({
  data,
  latency,
  days,
}: {
  data: DailyTrendRow[];
  latency: LatencyDailyRow[];
  days: readonly string[];
}) {
  const { t } = useI18n();
  const fmt = useFormat();
  const values = useMemo(() => dailyCostPerTurn(data, latency, days), [data, latency, days]);
  return (
    <DailyRatioCard
      title={t("analytics.charts.costPerTurn")}
      values={values}
      days={days}
      tick={fmt.currencyTick}
      format={fmt.currency}
      annotate
    />
  );
}
