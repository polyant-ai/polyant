// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";

const { rows } = vi.hoisted(() => ({ rows: vi.fn<() => Promise<Array<{ status: string }>>>() }));
vi.mock("../database/client.js", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => rows() }) }) }) },
}));
vi.mock("../instances/resolve-instance-id.js", () => ({ resolveInstanceId: async () => "uuid-1" }));

import { OptoutStatusCache, forgetOptoutStatuses, getOptoutStatus } from "./contact-optouts.store.js";
import { asInstanceSlug } from "../instances/identifiers.js";

describe("OptoutStatusCache", () => {
  it("loads on miss and serves subsequent reads from cache", async () => {
    const loader = vi.fn().mockResolvedValue("opted_out");
    const cache = new OptoutStatusCache(loader);
    expect(await cache.get("inst", "whatsapp", "+39111")).toBe("opted_out");
    expect(await cache.get("inst", "whatsapp", "+39111")).toBe("opted_out");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("invalidates a single contact on write", async () => {
    const loader = vi.fn().mockResolvedValueOnce("opted_in").mockResolvedValueOnce("opted_out");
    const cache = new OptoutStatusCache(loader);
    expect(await cache.get("inst", "whatsapp", "+39111")).toBe("opted_in");
    cache.invalidate("inst", "whatsapp", "+39111");
    expect(await cache.get("inst", "whatsapp", "+39111")).toBe("opted_out");
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("keys are scoped per (instance, channel, id)", async () => {
    const loader = vi.fn(async (_i: string, _c: string, id: string) => (id === "a" ? "opted_out" : "opted_in"));
    const cache = new OptoutStatusCache(loader);
    expect(await cache.get("inst", "whatsapp", "a")).toBe("opted_out");
    expect(await cache.get("inst", "whatsapp", "b")).toBe("opted_in");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe("getOptoutStatus", () => {
  it("does not cache a status read before an opt-out that committed while the read was waiting", async () => {
    let finishOldRead!: (found: Array<{ status: string }>) => void;
    rows
      .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
      .mockResolvedValueOnce([{ status: "opted_out" }]);
    const slug = asInstanceSlug("agent");

    const inFlight = getOptoutStatus(slug, "whatsapp", "+39111");
    forgetOptoutStatuses();
    finishOldRead([]);

    expect(await inFlight).toBe("opted_in");
    expect(await getOptoutStatus(slug, "whatsapp", "+39111")).toBe("opted_out");
  });
});

