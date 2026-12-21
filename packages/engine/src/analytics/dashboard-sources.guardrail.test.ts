// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The dashboard reads the hourly rollups, never the raw tables.
 *
 * The raw tables (`ai_logs`, `pipeline_traces`, `conversation_messages`, the
 * messages' `steps` and the traces' `tool_calls`) are the large ones, and the
 * analytics retention deletes them: a dashboard window that read them would
 * cost more with the volume and show less once their rows are gone. The rollup
 * tables and `tool_call_events` keep the figures. `conversations` is the one
 * raw table still read, for the unique users.
 *
 * This test fails when a dashboard read names one of the raw tables or columns.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_READS = ["analytics.store.ts", "latency.store.ts", "dashboard-read.ts"];
const RAW = /\b(steps|tool_calls|ai_logs|pipeline_traces|conversation_messages)\b/g;

describe("dashboard reads", () => {
  for (const file of DASHBOARD_READS) {
    it(`${file} reads no raw telemetry table`, () => {
      const text = readFileSync(join(DIR, file), "utf8");
      expect([...text.matchAll(RAW)].map((m) => m[1])).toEqual([]);
    });
  }

  it("still reads the rollups, so the scan is looking at real code", () => {
    const text = readFileSync(join(DIR, "analytics.store.ts"), "utf8");
    expect(text).toContain("analytics_hourly_calls");
  });
});
