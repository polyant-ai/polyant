// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { fitHistoryToolNames, sanitizeToolCallId, toModelToolName } from "./model-tool-wire.js";

describe("model tool wire identifiers", () => {
  it("keeps the established namespace mapping and replaces every other invalid character", () => {
    expect(toModelToolName("innova:valida.richiámata")).toBe("innova__valida_richi_mata");
    expect(toModelToolName("search_knowledge-v2")).toBe("search_knowledge-v2");
  });

  it("maps invalid tool call id characters to underscores", () => {
    expect(sanitizeToolCallId("hook:run/42")).toBe("hook_run_42");
  });

  it("uses a legal placeholder for empty identifiers", () => {
    expect(toModelToolName("")).toBe("_");
    expect(sanitizeToolCallId("")).toBe("_");
  });
});

describe("fitHistoryToolNames (#424)", () => {
  // The 67-char key a turn stored while the agent ran on a 128 provider.
  const STORED = "mcp__aws-iac__get_cloudformation_pre_deploy_validation_instructions";
  const EQUIPPED = "mcp__aws-iac__get_cloudformation_pre_deploy_validation__0123abcd";
  const turn = (name: string): ModelMessage[] => [
    { role: "user", content: "validate it" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: name, input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: name, output: { type: "text", value: "ok" } }] },
  ] as unknown as ModelMessage[];
  const namesOf = (messages: ModelMessage[]) =>
    messages.flatMap((m) => (Array.isArray(m.content) ? (m.content as Array<{ toolName?: string }>).map((p) => p.toolName) : []));

  it("gives a stored key the name this turn equips its tool under", () => {
    const fitted = fitHistoryToolNames(turn(STORED), { maxNameLength: 64, renamed: { [STORED]: EQUIPPED } });
    expect(namesOf(fitted)).toEqual([EQUIPPED, EQUIPPED]);
  });

  it("cuts a key still over the limit to it, the same way for the call and its result", () => {
    const fitted = fitHistoryToolNames(turn(STORED), { maxNameLength: 64, renamed: {} });
    const [call, result] = namesOf(fitted);
    expect(call).toHaveLength(64);
    expect(call).toMatch(/^mcp__aws-iac__get_cloudformation_pre_deploy_validation__[0-9a-f]{8}$/);
    expect(result).toBe(call);
    expect(namesOf(fitHistoryToolNames(turn(STORED), { maxNameLength: 64, renamed: {} }))).toEqual([call, call]);
  });

  it("keeps two cut keys that share a prefix as two names", () => {
    const shared = "mcp__gh__" + "x".repeat(70);
    const [a] = namesOf(fitHistoryToolNames(turn(`${shared}_a`), { maxNameLength: 64, renamed: {} }));
    const [b] = namesOf(fitHistoryToolNames(turn(`${shared}_b`), { maxNameLength: 64, renamed: {} }));
    expect(a).not.toBe(b);
  });

  it("reads only the map's own keys, not names an object inherits", () => {
    // A key over the limit that the map only inherits is cut, not renamed.
    const renamed = Object.create({ [STORED]: EQUIPPED }) as Record<string, string>;
    const [call] = namesOf(fitHistoryToolNames(turn(STORED), { maxNameLength: 64, renamed }));
    expect(call).not.toBe(EQUIPPED);
    expect(call).toHaveLength(64);
  });

  it("returns the same array when every name already fits", () => {
    const history = turn("search_knowledge");
    expect(fitHistoryToolNames(history, { maxNameLength: 64, renamed: {} })).toBe(history);
    const stored = turn(STORED);
    expect(fitHistoryToolNames(stored, { maxNameLength: 128, renamed: {} })).toBe(stored);
  });

  it("leaves a key that fits as it is, even when this turn equips its tool under another key", () => {
    // Back on a 128 provider after Bedrock: the 64-char key still fits, so the
    // replayed bytes stay the same whether or not the server answers this turn.
    const history = turn(EQUIPPED);
    expect(fitHistoryToolNames(history, { maxNameLength: 128, renamed: { [EQUIPPED]: STORED } })).toBe(history);
  });
});
