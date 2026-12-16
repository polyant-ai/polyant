// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, expect, it, vi } from "vitest";
import { installFileLogger, shutdownFileLogger } from "./file-logger.js";

const write = vi.hoisted(() => vi.fn());
vi.mock("fs", () => ({
  existsSync: () => true,
  readdirSync: () => [],
  createWriteStream: () => ({ write, end: vi.fn() }),
}));

afterEach(() => {
  shutdownFileLogger();
  vi.unstubAllGlobals();
});

it("redacts formatted console messages and nested arguments before console and file output", () => {
  const output = vi.fn();
  vi.stubGlobal("console", { log: output, info: output, debug: output, warn: output, error: output });
  installFileLogger();
  output.mockClear();
  const details = {
    to: "+14155550100",
    nested: [{ conversationId: "shop:telegram:-987654", error: new Error("alice@example.org") }],
    token: "secret-value",
  };
  console.log("sent to %s", "whatsapp:+393331234567");
  console.warn("delivery", details);
  console.error("failed for shop:slack:D0DM42");

  console.info("contact +14155550101");
  console.debug("trace +14155550102");

  for (const sink of [output, write]) {
    const text = sink.mock.calls.flat().join(" ");
    expect(text).not.toMatch(/1415555010|-987654|alice|example\.org|393331234567|D0DM42|secret-value/);
    expect(text).toContain("sent to whatsapp:#");
    expect(text).toContain("shop:telegram:#");
    expect(text).toContain("Error: #");
    expect(text).toContain("shop:slack:#");
  }
  expect(output).toHaveBeenCalledWith(expect.stringContaining("contact #"));
  expect(output).toHaveBeenCalledWith(expect.stringContaining("trace #"));
  expect(write).toHaveBeenCalledTimes(3);
  expect(details.to).toBe("+14155550100");
});
