// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The one canonical JSON form of a section's data.
 *
 * Two exports of the same configuration must produce the same bytes, because a
 * later step hashes them. Object keys are sorted, `undefined` is dropped as
 * JSON drops it, and a `Date` becomes its ISO string. Array order is kept: only
 * the section knows whether its arrays are ordered, so each section sorts the
 * arrays whose order means nothing before it returns them.
 */

export type CanonicalValue = null | boolean | number | string | CanonicalValue[] | { [key: string]: CanonicalValue };

export function canonicalize(value: unknown): CanonicalValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalize(item)));
  if (typeof value === "object") {
    const out: { [key: string]: CanonicalValue } = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonicalize(item);
    }
    return out;
  }
  throw new TypeError(`A ${typeof value} has no JSON form`);
}

/** The canonical JSON text of `value`: sorted keys, no whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}
