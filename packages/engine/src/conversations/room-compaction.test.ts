// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rows: [] as Array<{ id: string }>, insert: vi.fn(), deleted: vi.fn() }));
vi.mock("../database/client.js", () => ({
  db: {
    transaction: async (run: (tx: unknown) => Promise<unknown>) => run({
      execute: async () => undefined,
      select: () => ({ from: () => ({ where: async () => mocks.rows }) }),
      delete: () => ({ where: () => ({ returning: async () => { mocks.deleted(); return [{ role: "user" }, { role: "assistant" }]; } }) }),
      insert: () => ({ values: () => ({ returning: async () => { mocks.insert(); return [{ createdAt: new Date() }]; } }) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    }),
  },
}));

import { conversationStore } from "./store.js";

describe("room compaction snapshot", () => {
  it("does not delete anything or insert another summary when a source row is gone", async () => {
    mocks.rows = [{ id: "one" }, { id: "two" }];
    expect(await conversationStore.replaceOldestMessages("room", ["one", "two"], "first")).toBe(true);
    mocks.rows = [];
    expect(await conversationStore.replaceOldestMessages("room", ["one", "two"], "second")).toBe(false);
    expect(mocks.deleted).toHaveBeenCalledTimes(1);
    expect(mocks.insert).toHaveBeenCalledTimes(1);
  });
});
