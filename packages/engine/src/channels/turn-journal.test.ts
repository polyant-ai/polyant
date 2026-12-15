// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { idempotencyKeyOf, inMemoryTurnJournal } from "./turn-journal.js";

describe("inMemoryTurnJournal", () => {
  it("numbers model steps across every pass of the run, and calls within each step", () => {
    const journal = inMemoryTurnJournal("run");
    expect([journal.position(1), journal.position(1), journal.position(3)]).toEqual([
      { step: 0, index: 0 },
      { step: 0, index: 1 },
      { step: 1, index: 0 },
    ]);
    journal.startPass();
    // The same number of messages in a new pass is a new step: no key is reused.
    expect(journal.position(1)).toEqual({ step: 2, index: 0 });
  });

  it("derives each call's key from the run, the step and the index", async () => {
    const journal = inMemoryTurnJournal("run");
    const call = await journal.beginToolCall({ step: 2, index: 1, toolName: "t", input: {} });
    expect(call.idempotencyKey).toBe(idempotencyKeyOf("run", 2, 1));
    expect(idempotencyKeyOf("run", 2, 1)).not.toBe(idempotencyKeyOf("run", 21, 1));
  });

  it("lists only the calls that ended, in the order they started", async () => {
    const journal = inMemoryTurnJournal("run");
    const first = await journal.beginToolCall({ step: 0, index: 0, toolName: "a", input: 1 });
    const second = await journal.beginToolCall({ step: 0, index: 1, toolName: "b", input: 2 });
    journal.endToolCall(second, { error: "failed" });
    expect(journal.completedToolCalls().map((c) => c.toolName)).toEqual(["b"]);
    journal.endToolCall(first, { output: "ok" });
    expect(journal.completedToolCalls().map((c) => [c.toolName, c.outcome])).toEqual([
      ["a", { output: "ok" }],
      ["b", { error: "failed" }],
    ]);
  });
});
