// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";

/** A fresh copy of the module, with nothing registered. */
async function registry() {
  vi.resetModules();
  return import("./cache-invalidation.js");
}

/** A cache, as a Map, registered under `kind`. */
function registered(mod: Awaited<ReturnType<typeof registry>>, kind: string, entries: string[]) {
  const map = new Map(entries.map((key) => [key, true]));
  const shared = mod.sharedCache(kind, { drop: (key) => map.delete(key), dropAll: () => map.clear() });
  return { map, shared };
}

describe("shared cache invalidation", () => {
  it("drops the entry at once without a transport, and announces nothing", async () => {
    const mod = await registry();
    const prompts = registered(mod, "prompts", ["agent-1", "agent-2"]);

    prompts.shared.invalidate("agent-1");

    expect([...prompts.map.keys()]).toEqual(["agent-2"]);
  });

  it("announces each invalidation through the registered transport after the local drop", async () => {
    const mod = await registry();
    const announced: Array<[string, string | undefined]> = [];
    mod.setInvalidationTransport({ announce: (kind, key) => announced.push([kind, key]) });
    const prompts = registered(mod, "prompts", ["agent-1"]);

    prompts.shared.invalidate("agent-1");
    prompts.shared.invalidateAll();

    expect(prompts.map.size).toBe(0);
    expect(announced).toEqual([["prompts", "agent-1"], ["prompts", undefined]]);
  });

  it("drops what a received invalidation names, of its kind only", async () => {
    const mod = await registry();
    const prompts = registered(mod, "prompts", ["agent-1", "agent-2"]);
    const hooks = registered(mod, "hooks", ["agent-1"]);

    mod.receiveInvalidation("prompts", "agent-1");
    expect([...prompts.map.keys()]).toEqual(["agent-2"]);
    mod.receiveInvalidation("prompts");
    expect(prompts.map.size).toBe(0);
    expect([...hooks.map.keys()]).toEqual(["agent-1"]);
    mod.receiveInvalidation("unknown", "x");

    mod.dropEverySharedCache();
    expect(hooks.map.size).toBe(0);
  });

  it("refuses a kind registered twice", async () => {
    const mod = await registry();
    registered(mod, "prompts", []);
    expect(() => registered(mod, "prompts", [])).toThrow(/registered twice/);
  });
});
