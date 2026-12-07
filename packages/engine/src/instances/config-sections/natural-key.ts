// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Matching and diffing entries by natural key.
 *
 * Some tables have no unique constraint on the key a person reads (two hooks may
 * run the same function on the same event, two tasks may share a name). Entries
 * with the same key are paired in order of appearance, so the n-th one on each
 * side is "the same" entry. A diff names a repeated key `key#2`, `key#3`...
 */

import { isDeepStrictEqual } from "node:util";
import type { SectionChange } from "./section.js";

export interface KeyMatch<E, D> {
  /** Entries present on both sides: update `existing` to `wanted`. */
  readonly pairs: { existing: E; wanted: D }[];
  /** Wanted entries with no existing counterpart: insert. */
  readonly added: D[];
  /** Existing entries the wanted data does not have: delete. */
  readonly removed: E[];
}

export function matchByKey<E, D>(
  existing: readonly E[],
  wanted: readonly D[],
  existingKey: (entry: E) => string,
  wantedKey: (entry: D) => string,
): KeyMatch<E, D> {
  const pool = new Map<string, E[]>();
  for (const entry of existing) {
    const key = existingKey(entry);
    pool.set(key, [...(pool.get(key) ?? []), entry]);
  }
  const pairs: { existing: E; wanted: D }[] = [];
  const added: D[] = [];
  for (const entry of wanted) {
    const candidates = pool.get(wantedKey(entry));
    const match = candidates?.shift();
    if (match === undefined) added.push(entry);
    else pairs.push({ existing: match, wanted: entry });
  }
  const removed = [...pool.values()].flat();
  return { pairs, added, removed };
}

/** Each entry under a unique label: its key, then `key#2` for the second with the same key. */
function labelled<T>(entries: readonly T[], keyOf: (entry: T) => string): Map<string, T> {
  const seen = new Map<string, number>();
  const out = new Map<string, T>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    out.set(n === 1 ? key : `${key}#${n}`, entry);
  }
  return out;
}

/** Field-by-field changes between two records, under `prefix`. */
export function diffRecord(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  prefix: readonly string[] = [],
): SectionChange[] {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changes: SectionChange[] = [];
  for (const field of fields) {
    if (isDeepStrictEqual(before[field], after[field])) continue;
    changes.push({ op: "changed", path: [...prefix, field], before: before[field], after: after[field] });
  }
  return changes;
}

/**
 * Changes between two lists of entries matched by natural key: entries added,
 * entries removed, and each changed field of an entry on both sides.
 * `nested` diffs a field holding a child list by the child's own key.
 */
export function diffKeyed<T extends object>(
  before: readonly T[],
  after: readonly T[],
  keyOf: (entry: T) => string,
  nested: Partial<Record<keyof T & string, (a: unknown, b: unknown, prefix: readonly string[]) => SectionChange[]>> = {},
): SectionChange[] {
  const a = labelled(before, keyOf);
  const b = labelled(after, keyOf);
  const changes: SectionChange[] = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const was = a.get(key);
    const now = b.get(key);
    if (was === undefined) changes.push({ op: "added", path: [key], after: now });
    else if (now === undefined) changes.push({ op: "removed", path: [key], before: was });
    else {
      const wasRecord = was as Record<string, unknown>;
      const nowRecord = now as Record<string, unknown>;
      const fields = [...new Set([...Object.keys(wasRecord), ...Object.keys(nowRecord)])].sort();
      for (const field of fields) {
        const child = nested[field as keyof T & string];
        if (child) changes.push(...child(wasRecord[field], nowRecord[field], [key, field]));
        else if (!isDeepStrictEqual(wasRecord[field], nowRecord[field])) {
          changes.push({ op: "changed", path: [key, field], before: wasRecord[field], after: nowRecord[field] });
        }
      }
    }
  }
  return changes;
}

/** Prefix every change's path, for a child list diffed inside its parent entry. */
export function underPath(changes: SectionChange[], prefix: readonly string[]): SectionChange[] {
  return changes.map((c) => ({ ...c, path: [...prefix, ...c.path] }));
}

/** Compare two strings by code unit, for sorting that does not depend on the locale. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
