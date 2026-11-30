// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InvalidationBus } from "./cache-invalidation.js";

/** One Postgres channel shared by the processes of a test, with a way to drop and restore a listener. */
function hub() {
  const listeners: Array<{ onNotify: (payload: string) => void; onListen?: () => void }> = [];
  const bus = (): InvalidationBus => ({
    async listen(_channel, onNotify, onListen) {
      const entry = { onNotify, onListen };
      listeners.push(entry);
      onListen?.();
      return { unlisten: async () => void listeners.splice(listeners.indexOf(entry), 1) };
    },
    async notify(_channel, payload) {
      for (const listener of [...listeners]) listener.onNotify(payload);
    },
  });
  return { bus, reconnectAll: () => listeners.forEach((l) => l.onListen?.()) };
}

/** A fresh copy of the module: what another engine process holds. */
async function aProcess() {
  vi.resetModules();
  return import("./cache-invalidation.js");
}

/** A process-local cache, as a Map, registered under `kind`. */
function registered(mod: Awaited<ReturnType<typeof aProcess>>, kind: string, entries: string[]) {
  const map = new Map(entries.map((key) => [key, true]));
  const shared = mod.sharedCache(kind, { drop: (key) => map.delete(key), dropAll: () => map.clear() });
  return { map, shared };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("shared cache invalidation", () => {
  let net: ReturnType<typeof hub>;
  beforeEach(() => {
    net = hub();
  });

  it("drops the entry another process invalidated, and only that one", async () => {
    const a = await aProcess();
    const b = await aProcess();
    const onA = registered(a, "prompts", ["agent-1", "agent-2"]);
    const onB = registered(b, "prompts", ["agent-1", "agent-2"]);
    await a.startCacheInvalidation(net.bus());
    await b.startCacheInvalidation(net.bus());

    onA.shared.invalidate("agent-1");
    await settle();

    expect([...onA.map.keys()]).toEqual(["agent-2"]);
    expect([...onB.map.keys()]).toEqual(["agent-2"]);
  });

  it("drops everything of the kind when another process invalidates it all, and leaves other kinds alone", async () => {
    const a = await aProcess();
    const b = await aProcess();
    const prompts = registered(a, "prompts", []);
    const onB = registered(b, "prompts", ["agent-1", "agent-2"]);
    const otherKind = registered(b, "hooks", ["agent-1"]);
    await a.startCacheInvalidation(net.bus());
    await b.startCacheInvalidation(net.bus());

    prompts.shared.invalidateAll();
    await settle();

    expect(onB.map.size).toBe(0);
    expect([...otherKind.map.keys()]).toEqual(["agent-1"]);
  });

  it("drops every shared cache when its listening connection comes back, since signals were lost meanwhile", async () => {
    const b = await aProcess();
    const prompts = registered(b, "prompts", ["agent-1"]);
    const hooks = registered(b, "hooks", ["agent-2"]);
    await b.startCacheInvalidation(net.bus());
    expect(prompts.map.size).toBe(1);

    net.reconnectAll();

    expect(prompts.map.size).toBe(0);
    expect(hooks.map.size).toBe(0);
  });

  it("sends a key too long for a notification as an invalidation of the whole kind", async () => {
    const a = await aProcess();
    const b = await aProcess();
    const onA = registered(a, "optout", []);
    const onB = registered(b, "optout", ["short"]);
    await a.startCacheInvalidation(net.bus());
    await b.startCacheInvalidation(net.bus());

    onA.shared.invalidate("x".repeat(10_000));
    await settle();

    expect(onB.map.size).toBe(0);
  });

  it("refuses a kind registered twice in one process", async () => {
    const a = await aProcess();
    registered(a, "prompts", []);
    expect(() => registered(a, "prompts", [])).toThrow(/registered twice/);
  });
});

/** A read that waits until the test lets it finish. */
function deferred<V>() {
  let resolve!: (value: V) => void;
  const promise = new Promise<V>((r) => (resolve = r));
  return { promise, resolve };
}

describe("a read an invalidation overtook", () => {
  let net: ReturnType<typeof hub>;
  beforeEach(() => {
    net = hub();
  });

  /** A Map-backed cache that fills itself through `load`, as the engine's caches do. */
  function readThrough(mod: Awaited<ReturnType<typeof aProcess>>, kind: string) {
    const map = new Map<string, string>();
    const shared = mod.sharedCache(kind, { drop: (key) => map.delete(key), dropAll: () => map.clear() });
    const get = (key: string, read: () => Promise<string>) =>
      map.has(key) ? Promise.resolve(map.get(key)!) : shared.load(key, read, (value) => map.set(key, value));
    return { map, shared, get };
  }

  it("returns the value but does not cache it, and the next read loads the fresh one", async () => {
    const a = await aProcess();
    const cache = readThrough(a, "prompts");
    const slow = deferred<string>();

    const inFlight = cache.get("agent-1", () => slow.promise);
    cache.shared.invalidate("agent-1");
    slow.resolve("before the write");

    expect(await inFlight).toBe("before the write");
    expect(cache.map.has("agent-1")).toBe(false);
    expect(await cache.get("agent-1", async () => "after the write")).toBe("after the write");
    expect(cache.map.get("agent-1")).toBe("after the write");
  });

  it("does not cache a read overtaken by another process's invalidation", async () => {
    const a = await aProcess();
    const b = await aProcess();
    const onA = readThrough(a, "prompts");
    const onB = readThrough(b, "prompts");
    await a.startCacheInvalidation(net.bus());
    await b.startCacheInvalidation(net.bus());
    const slow = deferred<string>();

    const inFlight = onB.get("agent-1", () => slow.promise);
    onA.shared.invalidate("agent-1");
    await settle();
    slow.resolve("before the write");

    expect(await inFlight).toBe("before the write");
    expect(onB.map.has("agent-1")).toBe(false);
  });

  it("does not cache a read overtaken by a drop of everything, such as a reconnection", async () => {
    const b = await aProcess();
    const cache = readThrough(b, "prompts");
    await b.startCacheInvalidation(net.bus());
    const slow = deferred<string>();

    const inFlight = cache.get("agent-1", () => slow.promise);
    net.reconnectAll();
    slow.resolve("before the write");

    await inFlight;
    expect(cache.map.has("agent-1")).toBe(false);
  });

  it("caches a read when only another key was dropped, or when the drop came before the read", async () => {
    const a = await aProcess();
    const cache = readThrough(a, "prompts");
    cache.shared.invalidate("agent-1");
    const slow = deferred<string>();

    const inFlight = cache.get("agent-1", () => slow.promise);
    cache.shared.invalidate("agent-2");
    slow.resolve("current");

    await inFlight;
    expect(cache.map.get("agent-1")).toBe("current");
  });

  it("guards each of two concurrent reads of one key", async () => {
    const a = await aProcess();
    const cache = readThrough(a, "prompts");
    const first = deferred<string>();
    const second = deferred<string>();

    const one = cache.get("agent-1", () => first.promise);
    const two = cache.get("agent-1", () => second.promise);
    cache.shared.forget("agent-1");
    first.resolve("old");
    second.resolve("old");
    await Promise.all([one, two]);
    expect(cache.map.has("agent-1")).toBe(false);

    await cache.get("agent-1", async () => "new");
    expect(cache.map.get("agent-1")).toBe("new");
  });

  it("lets a failed read through without caching anything", async () => {
    const a = await aProcess();
    const cache = readThrough(a, "prompts");
    await expect(cache.get("agent-1", async () => Promise.reject(new Error("db down")))).rejects.toThrow("db down");
    expect(cache.map.has("agent-1")).toBe(false);
    await cache.get("agent-1", async () => "back");
    expect(cache.map.get("agent-1")).toBe("back");
  });
});
