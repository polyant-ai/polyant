// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useState } from "react";
import { api } from "@/lib/api";
import { AnalyticsDashboard, type AnalyticsFetcher } from "@/components/analytics/analytics-dashboard";
import { DateRangePicker, type DateRange } from "@/components/analytics/date-range-picker";
import { lastDays } from "@/lib/format";
import { SectionActions } from "./section-actions";

interface AnalyticsTabProps {
  slug: string;
}

export function AnalyticsTab({ slug }: AnalyticsTabProps) {
  const fetchData = useCallback<AnalyticsFetcher>(
    (from, to, part) => api.analytics.instance(slug, from, to, part),
    [slug],
  );
  // The period is drawn beside the section's title, in the agent's sticky header,
  // so it stays in reach while the charts scroll.
  const [range, setRange] = useState<DateRange>(() => lastDays(30));

  return (
    <>
      <SectionActions>
        <DateRangePicker value={range} onChange={setRange} />
      </SectionActions>
      <AnalyticsDashboard fetchData={fetchData} range={range} />
    </>
  );
}
