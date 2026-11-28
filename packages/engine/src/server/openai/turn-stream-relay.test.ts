// SPDX-License-Identifier: AGPL-3.0-or-later

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import { TurnStreamRelay } from "./turn-stream-relay.js";

function fakeResponse() {
  const res = new EventEmitter() as EventEmitter & { writes: string[]; ended: boolean; writableFinished: boolean; write: (t: string) => boolean; end: () => void };
  res.writes = [];
  res.ended = false;
  res.writableFinished = false;
  res.write = (t: string) => { res.writes.push(t); return true; };
  res.end = () => { res.ended = true; res.writableFinished = true; };
  return res;
}

describe("TurnStreamRelay writes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends the first event at once and the next ones of the window together", () => {
    const res = fakeResponse();
    const relay = new TurnStreamRelay(res as unknown as Response);

    relay.write("a");
    expect(res.writes).toEqual(["a"]);

    relay.write("b");
    relay.write("c");
    expect(res.writes).toEqual(["a"]);

    vi.advanceTimersByTime(40);
    expect(res.writes).toEqual(["a", "bc"]);
  });

  it("sends at once again after a quiet window", () => {
    const res = fakeResponse();
    const relay = new TurnStreamRelay(res as unknown as Response);

    relay.write("a");
    vi.advanceTimersByTime(40);
    vi.advanceTimersByTime(40);
    relay.write("b");
    expect(res.writes).toEqual(["a", "b"]);
  });

  it("sends what is queued before ending the response", () => {
    const res = fakeResponse();
    const relay = new TurnStreamRelay(res as unknown as Response);

    relay.write("a");
    relay.write("done");
    relay.end();
    expect(res.writes).toEqual(["a", "done"]);
    expect(res.ended).toBe(true);
    vi.advanceTimersByTime(100);
    expect(res.writes).toEqual(["a", "done"]);
  });

  it("drops what is queued once the client has gone", () => {
    const res = fakeResponse();
    const relay = new TurnStreamRelay(res as unknown as Response);

    relay.write("a");
    relay.write("b");
    res.emit("close");
    relay.write("c");
    vi.advanceTimersByTime(100);
    expect(res.writes).toEqual(["a"]);
    expect(relay.clientGone).toBe(true);
  });
});
