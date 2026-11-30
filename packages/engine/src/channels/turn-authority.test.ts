// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import { AuthorityLostError, deliverUnder, type TurnAuthority } from "./turn-authority.js";

function authority(): TurnAuthority & { lose: () => void; recorded: number[] } {
  let valid = true;
  const recorded: number[] = [];
  return {
    signal: new AbortController().signal,
    valid: () => valid,
    admit: async () => valid,
    fence: async () => valid,
    deliver: (send) => send(async (chunk) => void recorded.push(chunk.index)),
    forCallee() { return this; },
    finish: async () => undefined,
    lose: () => (valid = false),
    recorded,
  };
}

describe("deliverUnder", () => {
  it("records each attempt through the authority's deliver", async () => {
    const owner = authority();
    await deliverUnder(owner, async (attempt) => {
      await attempt({ index: 0, text: "a" });
      await attempt({ index: 1, text: "b" });
    });
    expect(owner.recorded).toEqual([0, 1]);
  });

  it("stops a chunk whose authority was lost while its attempt was being recorded", async () => {
    const owner = authority();
    const send = vi.fn();
    const recordThenLose: TurnAuthority["deliver"] = (s) =>
      s(async () => {
        owner.lose(); // the lease ran out while the attempt was written
      });

    await expect(
      deliverUnder({ ...owner, deliver: recordThenLose }, async (attempt) => {
        await attempt({ index: 0, text: "a" });
        send();
      }),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(send).not.toHaveBeenCalled();
  });

  it("records no attempt once the authority is lost", async () => {
    const owner = authority();
    owner.lose();
    await expect(deliverUnder(owner, (attempt) => attempt({ index: 0, text: "a" }))).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(owner.recorded).toEqual([]);
  });

  it("passes every attempt without an authority", async () => {
    await expect(deliverUnder(undefined, async (attempt) => (await attempt({ index: 0, text: "a" }), "sent"))).resolves.toBe("sent");
  });
});
