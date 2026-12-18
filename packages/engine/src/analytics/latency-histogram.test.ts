// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import {
  LATENCY_BUCKET_COUNT, LATENCY_BUCKET_UPPER_MS, addBuckets, bucketIndex, percentileFromBuckets,
} from "./latency-histogram.js";

function histogram(values: number[]): number[] {
  const counts = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
  for (const v of values) counts[bucketIndex(v)]++;
  return counts;
}

function exact(sorted: number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
}

/** Deterministic pseudo-random in [0,1). */
function rng(seed: number): () => number {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

function bucketBounds(ms: number): [number, number] {
  const i = bucketIndex(ms);
  return [i === 0 ? 0 : LATENCY_BUCKET_UPPER_MS[i - 1], LATENCY_BUCKET_UPPER_MS[i] ?? Infinity];
}

describe("latency histogram", () => {
  it("has 28 buckets and places edges in their own bucket", () => {
    expect(LATENCY_BUCKET_COUNT).toBe(28);
    expect(bucketIndex(0)).toBe(0);
    expect(bucketIndex(10)).toBe(0);
    expect(bucketIndex(11)).toBe(1);
    expect(bucketIndex(300000)).toBe(26);
    expect(bucketIndex(300001)).toBe(27);
  });

  const r = rng(42);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
  const distributions: Record<string, number[]> = {
    uniform: Array.from({ length: 5000 }, () => Math.floor(r() * 20000)),
    lognormal: Array.from({ length: 5000 }, () => Math.round(Math.exp(7 + 0.9 * gauss()))),
    bimodal: Array.from({ length: 5000 }, () =>
      Math.max(1, Math.round(r() < 0.7 ? 300 + 80 * gauss() : 12000 + 2000 * gauss()))),
  };

  for (const [name, values] of Object.entries(distributions)) {
    it(`approximates p50/p95/p99 within the exact percentile's bucket (${name})`, () => {
      const sorted = [...values].sort((a, b) => a - b);
      const counts = histogram(values);
      const max = sorted[sorted.length - 1];
      for (const q of [0.5, 0.95, 0.99]) {
        const [lo, hi] = bucketBounds(exact(sorted, q));
        const approx = percentileFromBuckets(counts, q, max);
        expect(approx).toBeGreaterThanOrEqual(lo);
        expect(approx).toBeLessThanOrEqual(hi);
      }
    });
  }

  it("returns 0 for an empty histogram", () => {
    expect(percentileFromBuckets([], 0.5, 0)).toBe(0);
    expect(percentileFromBuckets(new Array(LATENCY_BUCKET_COUNT).fill(0), 0.99, 500)).toBe(0);
  });

  it("interpolates between neighbouring observations like percentile_cont for sparse data", () => {
    // Two turns of 100 ms and 10000 ms: the median lies between them. Each is estimated at the
    // middle of its bucket (75 and 9000), and the median is their midpoint.
    const counts = histogram([100, 10000]);
    expect(percentileFromBuckets(counts, 0.5, 10000)).toBeCloseTo(4537.5, 6);
    expect(percentileFromBuckets(counts, 0, 10000)).toBeCloseTo(75, 6);
    expect(percentileFromBuckets(counts, 1, 10000)).toBeCloseTo(9000, 6);
    expect(percentileFromBuckets(counts, 0.95, 10000)).toBeCloseTo(75 + 0.95 * (9000 - 75), 6);
  });

  it("puts a single observation at the middle of its bucket", () => {
    expect(percentileFromBuckets(histogram([100]), 0.5, 100)).toBeCloseTo(75, 6);
  });

  it("returns maxMs when everything is in the overflow bucket", () => {
    expect(percentileFromBuckets(histogram([400000, 500000]), 0.5, 500000)).toBe(500000);
  });

  it("adds element-wise and pads the shorter array", () => {
    expect(addBuckets([1, 2], [1, 1, 5])).toEqual([2, 3, 5]);
    expect(addBuckets([], [])).toEqual([]);
  });
});
