// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";

/**
 * Fixed latency histogram used by the hourly rollups (`lat_buckets`, `dur_buckets`).
 *
 * Bucket i counts values v with edge[i-1] < v <= edge[i] (bucket 0: v <= 10);
 * the last bucket, one past the final edge, counts everything above it.
 *
 * CONTRACT: these edges are stored implicitly in every rolled-up row, as array
 * positions. Changing them requires recomputing every rollup.
 */
export const LATENCY_BUCKET_UPPER_MS: readonly number[] = [
  10, 25, 50, 100, 250, 500, 750, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, 10000,
  12500, 15000, 20000, 25000, 30000, 45000, 60000, 90000, 120000, 180000, 300000,
];

/** The finite edges plus the overflow bucket. */
export const LATENCY_BUCKET_COUNT = LATENCY_BUCKET_UPPER_MS.length + 1;

/** Index of the bucket a duration falls in; negative values count as 0. */
export function bucketIndex(ms: number): number {
  let lo = 0;
  let hi = LATENCY_BUCKET_UPPER_MS.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ms <= LATENCY_BUCKET_UPPER_MS[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * SQL expression mapping a millisecond column to its 0-based bucket index, for
 * GROUP BY; same result as `bucketIndex`. `width_bucket` counts the edges less
 * than or equal to the value, so the edges are shifted by one: durations are
 * integers, hence "edge + 1 <= v" is "edge < v".
 */
export function bucketIndexSql(msColumn: SQL | string): SQL {
  const column = typeof msColumn === "string" ? sql.raw(msColumn) : msColumn;
  const shifted = sql.raw(`ARRAY[${LATENCY_BUCKET_UPPER_MS.map((e) => e + 1).join(",")}]::int[]`);
  return sql`width_bucket(${column}::int, ${shifted})`;
}

/** Element-wise sum; the shorter array is treated as zero-padded (rows store '{}' until first use). */
export function addBuckets(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(Math.max(a.length, b.length));
  for (let i = 0; i < out.length; i++) out[i] = (a[i] ?? 0) + (b[i] ?? 0);
  return out;
}

/**
 * Approximate q-quantile (0..1) from bucket counts, with the semantics of SQL
 * `percentile_cont`: the position r = q * (N - 1) over the sorted observations
 * (0-based), interpolating between the observations at floor(r) and ceil(r).
 * The value of observation k is estimated as lying in its bucket at fraction
 * (k - seenBefore + 0.5) / count between the bucket's lower and upper edge; the
 * overflow bucket estimates `maxMs`. Empty histograms return 0.
 */
export function percentileFromBuckets(counts: readonly number[], q: number, maxMs: number): number {
  let total = 0;
  for (const c of counts) total += c;
  if (total <= 0) return 0;
  const r = Math.min(Math.max(q, 0), 1) * (total - 1);
  const lowIndex = Math.floor(r);
  const highIndex = Math.ceil(r);

  // The estimated value of the k-th (0-based) observation.
  const estimate = (k: number): number => {
    let seen = 0;
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i] ?? 0;
      if (c <= 0) continue;
      if (k < seen + c) {
        if (i >= LATENCY_BUCKET_UPPER_MS.length) return maxMs;
        const lower = i === 0 ? 0 : LATENCY_BUCKET_UPPER_MS[i - 1];
        const upper = LATENCY_BUCKET_UPPER_MS[i];
        return lower + ((k - seen + 0.5) / c) * (upper - lower);
      }
      seen += c;
    }
    return maxMs;
  };

  const low = estimate(lowIndex);
  if (highIndex === lowIndex) return low;
  return low + (r - lowIndex) * (estimate(highIndex) - low);
}
