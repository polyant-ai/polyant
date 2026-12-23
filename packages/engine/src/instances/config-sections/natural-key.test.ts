// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { diffKeyed, diffRecord, matchByKey, underPath } from "./natural-key.js";

const name = (e: { name: string }) => e.name;

describe("matchByKey", () => {
  it("should_pair_entries_by_key_and_split_the_rest_into_added_and_removed", () => {
    const existing = [{ id: 1, name: "a" }, { id: 2, name: "b" }];
    const wanted = [{ name: "b" }, { name: "c" }];
    const { pairs, added, removed } = matchByKey(existing, wanted, name, name);
    expect(pairs).toEqual([{ existing: { id: 2, name: "b" }, wanted: { name: "b" } }]);
    expect(added).toEqual([{ name: "c" }]);
    expect(removed).toEqual([{ id: 1, name: "a" }]);
  });

  it("should_pair_a_repeated_key_in_order_and_remove_the_surplus", () => {
    const existing = [{ id: 1, name: "x" }, { id: 2, name: "x" }, { id: 3, name: "x" }];
    const wanted = [{ name: "x", n: 1 }, { name: "x", n: 2 }];
    const { pairs, added, removed } = matchByKey(existing, wanted, name, name);
    expect(pairs.map((p) => [p.existing.id, p.wanted.n])).toEqual([[1, 1], [2, 2]]);
    expect(added).toEqual([]);
    expect(removed.map((e) => e.id)).toEqual([3]);
  });
});

describe("diffKeyed", () => {
  it("should_report_added_removed_and_each_changed_field_by_natural_key", () => {
    const before = [{ name: "a", v: 1, w: "same" }, { name: "b", v: 1, w: "same" }];
    const after = [{ name: "b", v: 2, w: "same" }, { name: "c", v: 1, w: "same" }];
    expect(diffKeyed(before, after, name)).toEqual([
      { op: "removed", path: ["a"], before: { name: "a", v: 1, w: "same" } },
      { op: "changed", path: ["b", "v"], before: 1, after: 2 },
      { op: "added", path: ["c"], after: { name: "c", v: 1, w: "same" } },
    ]);
  });

  it("should_tell_two_entries_with_the_same_key_apart_by_occurrence", () => {
    const changes = diffKeyed([{ name: "x", v: 1 }, { name: "x", v: 2 }], [{ name: "x", v: 1 }], name);
    expect(changes).toEqual([{ op: "removed", path: ["x#2"], before: { name: "x", v: 2 } }]);
  });

  it("should_diff_a_nested_list_by_its_own_key_under_the_parent", () => {
    type Def = { name: string; p: string };
    const before = [{ name: "src", defs: [{ name: "d1", p: "old" }] as Def[] }];
    const after = [{ name: "src", defs: [{ name: "d1", p: "new" }, { name: "d2", p: "x" }] as Def[] }];
    const changes = diffKeyed(before, after, name, {
      defs: (a, b, prefix) => underPath(diffKeyed(a as Def[], b as Def[], name), prefix),
    });
    expect(changes).toEqual([
      { op: "changed", path: ["src", "defs", "d1", "p"], before: "old", after: "new" },
      { op: "added", path: ["src", "defs", "d2"], after: { name: "d2", p: "x" } },
    ]);
  });
});

describe("diffRecord", () => {
  it("should_report_each_field_whose_value_differs_deeply", () => {
    expect(diffRecord({ a: [1], b: { c: 1 }, d: 1 }, { a: [1], b: { c: 2 }, e: 1 })).toEqual([
      { op: "changed", path: ["b"], before: { c: 1 }, after: { c: 2 } },
      { op: "changed", path: ["d"], before: 1, after: undefined },
      { op: "changed", path: ["e"], before: undefined, after: 1 },
    ]);
  });
});
