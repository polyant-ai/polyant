// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { instanceFilter, pctChange, previousRange, snapToHours } from "./query-helpers.js";

describe("instanceFilter", () => {
  it("returns empty SQL when instanceId is undefined", () => {
    const result = instanceFilter(undefined);
    // sql`` template produces an object; just verify no throw
    expect(result).toBeDefined();
  });

  it("accepts allowed column 'instance_id'", () => {
    expect(() => instanceFilter("my-bot", "instance_id")).not.toThrow();
  });

  it("accepts allowed column 'c.instance_id'", () => {
    expect(() => instanceFilter("my-bot", "c.instance_id")).not.toThrow();
  });

  it("throws for SQL injection attempt via column name", () => {
    expect(() => instanceFilter("my-bot", "instance_id; DROP TABLE users; --")).toThrow(
      "is not in the allowlist",
    );
  });

  it("throws for arbitrary column names not in allowlist", () => {
    expect(() => instanceFilter("my-bot", "user_id")).toThrow(
      "is not in the allowlist",
    );
  });
});

describe("pctChange", () => {
  it("returns null when previous is 0: there is nothing to compare against", () => {
    expect(pctChange(5, 0)).toBeNull();
    expect(pctChange(0, 0)).toBeNull();
  });

  it("calculates percentage correctly", () => {
    expect(pctChange(150, 100)).toBe(50);
  });
});

describe("previousRange", () => {
  it("returns the window of the same length that ends where the range starts", () => {
    const range = { from: new Date("2026-01-08T00:00:00Z"), to: new Date("2026-01-10T00:00:00Z") };
    expect(previousRange(range)).toEqual({
      from: new Date("2026-01-06T00:00:00Z"),
      to: new Date("2026-01-08T00:00:00Z"),
    });
  });
});

describe("snapToHours", () => {
  const iso = (r: { from: Date; to: Date }) => [r.from.toISOString(), r.to.toISOString()];

  it("floors the start and ceils an end that falls inside an hour", () => {
    const r = snapToHours({ from: new Date("2026-01-06T10:20:00Z"), to: new Date("2026-01-06T10:40:00Z") });
    expect(iso(r)).toEqual(["2026-01-06T10:00:00.000Z", "2026-01-06T11:00:00.000Z"]);
  });

  it("keeps an end that is already on an hour boundary as the exclusive end", () => {
    const r = snapToHours({ from: new Date("2026-01-06T00:00:00Z"), to: new Date("2026-01-08T00:00:00Z") });
    expect(iso(r)).toEqual(["2026-01-06T00:00:00.000Z", "2026-01-08T00:00:00.000Z"]);
  });

  it("gives a previous window of the same length that ends where the snapped one starts", () => {
    const r = snapToHours({ from: new Date("2026-01-06T10:20:00Z"), to: new Date("2026-01-07T10:20:00Z") });
    const prev = previousRange(r);
    expect(prev.to.getTime()).toBe(r.from.getTime());
    expect(prev.to.getTime() - prev.from.getTime()).toBe(r.to.getTime() - r.from.getTime());
  });
});
