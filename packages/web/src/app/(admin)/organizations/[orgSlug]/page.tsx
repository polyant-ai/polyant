// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useI18n } from "@/lib/i18n/context";
import { PageHeader } from "@/components/layout/page-header";
import { api } from "@/lib/api";
import { AnalyticsDashboard } from "@/components/analytics/analytics-dashboard";
import { FirstStepsCard } from "@/components/onboarding/first-steps-card";
import { DateRangePicker, type DateRange } from "@/components/analytics/date-range-picker";
import { lastDays } from "@/lib/format";
import { useState } from "react";

export default function DashboardPage() {
  const { t } = useI18n();
  const [range, setRange] = useState<DateRange>(() => lastDays(30));

  return (
    <div>
      {/* The period sits in the title block, so it stays in reach while the charts scroll. */}
      <PageHeader title={t("dashboard.title")} actions={<DateRangePicker value={range} onChange={setRange} />} />

      <FirstStepsCard />

      <div className="mt-6">
        <AnalyticsDashboard
          fetchData={api.analytics.global}
          showInstanceComparison
          range={range}
        />
      </div>
    </div>
  );
}
