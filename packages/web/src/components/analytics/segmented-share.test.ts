// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { foldTail, MAX_SHARE_PARTS } from "./segmented-share";

const others = (count: number) => `others:${count}`;
const part = (key: string, value: number) => ({ key, label: key, value });

describe("foldTail", () => {
  it("keeps a short list whole, largest first, and drops empty parts", () => {
    expect(foldTail([part("b", 2), part("a", 5), part("z", 0)], others).map((p) => p.key)).toEqual(["a", "b"]);
  });

  // The break this catches: a sixth channel getting a generated colour instead of
  // folding into one "others" block whose value is the sum of what it folds.
  it("folds the tail into one part that adds up what it holds", () => {
    const parts = [part("a", 50), part("b", 30), part("c", 20), part("d", 10), part("e", 6), part("f", 4)];
    const folded = foldTail(parts, others);
    expect(folded).toHaveLength(MAX_SHARE_PARTS);
    expect(folded.slice(0, 4).map((p) => p.key)).toEqual(["a", "b", "c", "d"]);
    expect(folded[4]).toMatchObject({ label: "others:2", value: 10 });
    expect(folded.reduce((sum, p) => sum + p.value, 0)).toBe(120);
  });
});
