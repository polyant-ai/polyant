// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Two process settings a deployment of several engine processes tunes: the
 * shutdown grace (`SHUTDOWN_GRACE_MS`) and the idle timeout of the database
 * pools (`POSTGRES_IDLE_TIMEOUT_MS`). Unset, both keep the single-process
 * behaviour: a 10-second grace and connections kept open.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const poolOptions: Array<Record<string, unknown>> = [];
vi.mock("postgres", () => ({
  default: (_url: string, options: Record<string, unknown>) => {
    poolOptions.push(options);
    return Object.assign(() => undefined, { options: { parsers: {}, serializers: {} } });
  },
}));
vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: () => ({}) }));

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  poolOptions.length = 0;
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const { HTTP_SHUTDOWN_GRACE_MS } = await import("./server/graceful-close.js");
  await import("./database/client.js");
  return { grace: HTTP_SHUTDOWN_GRACE_MS, idle: poolOptions.map((o) => o.idle_timeout) };
}

describe("shutdown grace and pool idle timeout", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps a 10-second grace and every pool connection open when unset", async () => {
    const { grace, idle } = await load({ SHUTDOWN_GRACE_MS: undefined, POSTGRES_IDLE_TIMEOUT_MS: undefined });
    expect(grace).toBe(10_000);
    expect(idle).toEqual([undefined, undefined]);
  });

  it("takes the grace and the idle timeout, in seconds for both pools, from the environment", async () => {
    const { grace, idle } = await load({ SHUTDOWN_GRACE_MS: "25000", POSTGRES_IDLE_TIMEOUT_MS: "30000" });
    expect(grace).toBe(25_000);
    expect(idle).toEqual([30, 30]);
  });
});
