// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What breaks if this is wrong: the turn pays for the JSON copy and hashing of every exchange,
 * or a batch whose first write fails comes back with its request already stripped and its
 * blob references lost.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { asInstanceUuid } from "../instances/identifiers.js";

const mocks = vi.hoisted(() => ({
  exchangeInserts: [] as unknown[][],
  blobUpserts: [] as unknown[][],
  failExchangeInserts: 0,
}));

vi.mock("../database/client.js", () => ({ db: {} }));
vi.mock("./exchange-blobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./exchange-blobs.js")>();
  return { ...actual, extractBlobs: vi.fn(actual.extractBlobs) };
});

const { extractBlobs } = await import("./exchange-blobs.js");
const { recordExchanges } = await import("./exchange.store.js");
const { initializeBufferedInsertQueues, flushBufferedInsertQueues } = await import("../utils/buffered-insert-queue.js");
const { db } = await import("../database/client.js");

const SYSTEM = `You are an assistant. ${"Follow the rules. ".repeat(100)}`;
const request = () => ({
  model: "m",
  system: [{ type: "text", text: SYSTEM }, { type: "text", text: "tail" }],
  messages: [{ role: "user", content: "question" }],
});

// A fake database: blob upserts and exchange inserts are recorded; exchange inserts can be made to fail.
const fakeDb = {
  insert: () => {
    return {
      values: (v: unknown[]) => {
        const isBlobs = (v[0] as { content?: unknown }).content !== undefined && (v[0] as { hash?: unknown }).hash !== undefined;
        if (isBlobs) {
          mocks.blobUpserts.push(v);
          return { onConflictDoUpdate: () => Promise.resolve() };
        }
        if (mocks.failExchangeInserts > 0) {
          mocks.failExchangeInserts--;
          return Promise.reject(new Error("connection reset"));
        }
        mocks.exchangeInserts.push(v);
        return Promise.resolve();
      },
    };
  },
};
Object.assign(db, fakeDb);

describe("recordExchanges", () => {
  beforeEach(async () => {
    // A row left in the queue by an earlier test is written before this one starts counting.
    await flushBufferedInsertQueues();
    mocks.exchangeInserts.length = 0;
    mocks.blobUpserts.length = 0;
    mocks.failExchangeInserts = 0;
    vi.mocked(extractBlobs).mockClear();
    initializeBufferedInsertQueues(fakeDb as never);
  });

  it("does not split the request on the call path", () => {
    recordExchanges("log-1", { agentId: asInstanceUuid("00000000-0000-4000-8000-000000000001"), system: SYSTEM }, [
      { stepIndex: 0, attempt: 1, status: 200, request: request(), response: null },
    ]);
    expect(extractBlobs).not.toHaveBeenCalled();
  });

  it("keeps blob references when the first write fails and the batch is retried", async () => {
    mocks.failExchangeInserts = 1;
    recordExchanges("log-2", { agentId: asInstanceUuid("00000000-0000-4000-8000-000000000001"), system: SYSTEM }, [
      { stepIndex: 0, attempt: 1, status: 200, request: request(), response: null },
    ]);
    // A drain flushes twice: the first attempt fails and requeues the row, the second writes it.
    await flushBufferedInsertQueues();
    expect(mocks.failExchangeInserts).toBe(0);

    expect(mocks.exchangeInserts).toHaveLength(1);
    const row = mocks.exchangeInserts[0]![0] as { request: { system: { text: unknown }[] }; requestBlobs: { hash: string }[] };
    expect(row.requestBlobs).toHaveLength(1);
    expect(row.request.system[0]!.text).toBeNull();
    // The blob was upserted again with the retry, and the request was split once.
    expect(mocks.blobUpserts.length).toBeGreaterThanOrEqual(1);
    expect(extractBlobs).toHaveBeenCalledTimes(1);
  });

  it("does not split a row of a call without an agent", async () => {
    recordExchanges("log-3", { system: SYSTEM }, [{ stepIndex: 0, attempt: 1, status: 200, request: request(), response: null }]);
    await flushBufferedInsertQueues();
    expect(extractBlobs).not.toHaveBeenCalled();
    expect((mocks.exchangeInserts[0]![0] as { requestBlobs: unknown }).requestBlobs).toBeNull();
  });
});
