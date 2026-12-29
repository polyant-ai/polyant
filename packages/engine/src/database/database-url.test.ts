// SPDX-License-Identifier: AGPL-3.0-or-later

import { inspect } from "node:util";
import { describe, it, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Everything a boot with this DATABASE_URL would print. */
async function bootOutput(url: string): Promise<string> {
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", url);
  let output = "";
  vi.spyOn(console, "error").mockImplementation((...a) => void (output += inspect(a, { depth: 8 })));
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  try {
    await import("./client.js");
  } catch (err) {
    output += inspect(err, { depth: 8 });
  }
  return output;
}

describe("a DATABASE_URL that cannot be read", () => {
  it.each([
    ["an unencoded #", "postgres://app:s3cret#word@db.internal:5432/polyant"],
    ["an unencoded /", "postgres://app:s3cret/word@db.internal:5432/polyant"],
    ["digits before #", "postgres://app:4417#s3cret@db.internal:5432/polyant"],
  ])("stops the boot without printing the password (%s)", async (_n, url) => {
    const output = await bootOutput(url);
    expect(output).toContain("DATABASE_URL");
    expect(output).not.toContain("s3cret");
  });

  it.each([
    "postgres://app:s3cret%23%2F@db.internal:5432/polyant",
    "postgresql://app:pw@one:5432,two:5433/polyant?sslmode=require",
    "postgres:///polyant",
  ])("accepts %s", async (url) => {
    expect(await bootOutput(url)).toBe("");
  });
});
