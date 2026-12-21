// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { lateHoursOf } from "./late-hours.js";

const HOUR = 3_600_000;
const NOW = new Date(Date.UTC(2026, 5, 10, 12, 0, 1));

describe("lateHoursOf", () => {
  it("marks every hour before the current one and none of the current hour", () => {
    const times = [
      new Date(NOW.getTime() + 5_000), // current hour
      new Date(Date.UTC(2026, 5, 10, 11, 59, 59)), // the previous hour, which can close under a write
      new Date(Date.UTC(2026, 5, 10, 11, 1, 0)), // same hour: one mark
      new Date(Date.UTC(2026, 5, 10, 3, 30, 0)),
    ];
    expect(lateHoursOf(times, NOW).map((h) => h.toISOString())).toEqual([
      "2026-06-10T03:00:00.000Z",
      "2026-06-10T11:00:00.000Z",
    ]);
  });

  it("does not cap the number of hours a write touches", () => {
    const times = Array.from({ length: 200 }, (_, i) => new Date(NOW.getTime() - (i + 2) * HOUR));
    expect(lateHoursOf(times, NOW)).toHaveLength(200);
  });

  it("ignores missing and invalid times", () => {
    expect(lateHoursOf([null, undefined, new Date(Number.NaN)], NOW)).toEqual([]);
  });
});
