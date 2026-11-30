// SPDX-License-Identifier: AGPL-3.0-or-later

/** POSTGRES_IDLE_TIMEOUT_MS stays within what a Node timer can wait. */

import { afterEach, describe, expect, it, vi } from "vitest";

async function loadWith(value: string): Promise<{ exited: boolean; idleTimeoutMs?: number }> {
  vi.resetModules();
  vi.stubEnv("POSTGRES_IDLE_TIMEOUT_MS", value);
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("exit");
  }) as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { config } = await import("./config.js");
    return { exited: false, idleTimeoutMs: config.postgres.idleTimeoutMs };
  } catch {
    return { exited: exit.mock.calls.length > 0 };
  }
}

describe("POSTGRES_IDLE_TIMEOUT_MS", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("accepts the longest delay a Node timer waits for", async () => {
    expect(await loadWith("2147483647")).toEqual({ exited: false, idleTimeoutMs: 2_147_483_647 });
  });

  it("refuses a longer one, which Node would turn into 1 ms", async () => {
    expect(await loadWith("2147483648")).toEqual({ exited: true });
  });
});
