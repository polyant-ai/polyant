// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json.js";

describe("canonicalJson", () => {
  it("should_give_the_same_text_for_the_same_data_whatever_the_key_order", () => {
    const a = { b: 1, a: { d: [1, { y: 2, x: 1 }], c: "s" } };
    const b = { a: { c: "s", d: [1, { x: 1, y: 2 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"c":"s","d":[1,{"x":1,"y":2}]},"b":1}');
  });

  it("should_keep_array_order_because_only_the_section_knows_if_it_means_something", () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it("should_drop_undefined_fields_and_write_dates_as_iso_strings_as_json_does", () => {
    expect(canonicalJson({ a: undefined, b: null, at: new Date("2026-12-07T10:00:00Z") })).toBe(
      '{"at":"2026-12-07T10:00:00.000Z","b":null}',
    );
  });

  it("should_refuse_a_value_json_cannot_hold", () => {
    expect(() => canonicalJson({ n: 10n })).toThrow(TypeError);
  });
});
