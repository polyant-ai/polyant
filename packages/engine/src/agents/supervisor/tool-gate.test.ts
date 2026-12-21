// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";

// The turn's preflight resolves the agent's configuration; doubled here, the real resolver opens a database connection.
vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ providerRefusal: null, tierModels: {} })),
  invalidateInstanceConfigCache: vi.fn(),
}));

describe("wrapToolWithAudit — the channel's tool gate", () => {
  const wrap = async (toolGate: (name: string) => boolean, inner: { execute: ReturnType<typeof vi.fn> }) => {
    const { wrapToolWithAudit } = await import("./index.js");
    return wrapToolWithAudit("booking:create", inner as never, asInstanceSlug("agent"), asInstanceUuid("b79be1cc-74dc-45e8-a295-7ec9834ed94a"), "agent:whatsapp:1", [],
      { replyHandled: false, replyTexts: [], toolGate } as never);
  };

  it("does not run a tool the channel refuses, and tells the model it was not run", async () => {
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const gate = vi.fn(() => false);
    const wrapped = await wrap(gate, inner);

    const result = await wrapped.execute!({ slot: "1" }, {} as never);

    expect(inner.execute).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining("Not run"), notRun: true });
    // Asked with the name the model knows the tool by.
    expect(gate).toHaveBeenCalledWith("booking__create");
  });

  it("runs the tool when the channel lets it", async () => {
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const wrapped = await wrap(() => true, inner);

    await expect(wrapped.execute!({ slot: "1" }, {} as never)).resolves.toEqual({ status: "booked" });
    expect(inner.execute).toHaveBeenCalledTimes(1);
  });
});

describe("wrapToolWithAudit — the turn's tool observer", () => {
  const wrap = async (inner: { execute: ReturnType<typeof vi.fn> }, toolGate?: (name: string) => boolean) => {
    const { wrapToolWithAudit } = await import("./index.js");
    const observer = { onToolCall: vi.fn(), onToolResult: vi.fn() };
    const wrapped = wrapToolWithAudit("booking:create", inner as never, asInstanceSlug("agent"), asInstanceUuid("b79be1cc-74dc-45e8-a295-7ec9834ed94a"), "agent:web:1", [],
      { replyHandled: false, replyTexts: [], toolObserver: observer, ...(toolGate ? { toolGate } : {}) } as never);
    return { wrapped, observer };
  };

  it("reports the call under the model's name for it, then what the model got back", async () => {
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const { wrapped, observer } = await wrap(inner);

    await wrapped.execute!({ slot: "1" }, { toolCallId: "c1" } as never);

    expect(observer.onToolCall).toHaveBeenCalledWith({ toolCallId: "c1", toolName: "booking__create", input: { slot: "1" } });
    expect(observer.onToolResult).toHaveBeenCalledWith({ toolCallId: "c1", output: { status: "booked" } });
  });

  it("reports a tool the channel refused with the result the model reads", async () => {
    const { wrapped, observer } = await wrap({ execute: vi.fn() }, () => false);

    await wrapped.execute!({}, { toolCallId: "c1" } as never);

    expect(observer.onToolResult).toHaveBeenCalledWith({ toolCallId: "c1", output: expect.objectContaining({ notRun: true }) });
  });

  it("reports a tool that throws as an error result and still throws", async () => {
    const { wrapped, observer } = await wrap({ execute: vi.fn().mockRejectedValue(new Error("timeout")) });

    await expect(wrapped.execute!({}, { toolCallId: "c1" } as never)).rejects.toThrow("timeout");
    expect(observer.onToolResult).toHaveBeenCalledWith({ toolCallId: "c1", output: { error: "timeout" } });
  });
});

describe("wrapToolWithAudit — the turn's authority", () => {
  const authority = (admit: boolean) => {
    const admitted: string[] = [];
    const turnAuthority = {
      signal: new AbortController().signal,
      valid: () => true,
      admit: async (effect: string) => (admit ? (admitted.push(effect), true) : false),
      fence: async () => true,
      deliver: async <T>(send: (attempt: () => Promise<void>) => Promise<T>) => send(async () => undefined),
      finish: async () => undefined,
    };
    return { turnAuthority, admitted };
  };
  const wrap = async (turnAuthority: unknown, inner: { execute: ReturnType<typeof vi.fn> }, toolGate?: (name: string) => boolean) => {
    const { wrapToolWithAudit } = await import("./index.js");
    return wrapToolWithAudit("booking:create", inner as never, asInstanceSlug("agent"), asInstanceUuid("b79be1cc-74dc-45e8-a295-7ec9834ed94a"), "agent:whatsapp:1", [],
      { replyHandled: false, replyTexts: [], turnAuthority, ...(toolGate ? { toolGate } : {}) } as never);
  };

  it("runs a tool once admitted", async () => {
    const { turnAuthority, admitted } = authority(true);
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const wrapped = await wrap(turnAuthority, inner);

    await expect(wrapped.execute!({ slot: "1" }, {} as never)).resolves.toEqual({ status: "booked" });
    expect(admitted).toEqual(["tool"]);
  });

  it("does not run a tool the authority refuses, and tells the model it was not run", async () => {
    const { turnAuthority } = authority(false);
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const wrapped = await wrap(turnAuthority, inner);

    const result = await wrapped.execute!({ slot: "1" }, {} as never);

    expect(inner.execute).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining("Not run"), notRun: true });
  });

  it("asks the channel's veto first and admits nothing the channel refused", async () => {
    const { turnAuthority, admitted } = authority(true);
    const inner = { execute: vi.fn() };
    const wrapped = await wrap(turnAuthority, inner, () => false);

    await wrapped.execute!({ slot: "1" }, {} as never);

    expect(inner.execute).not.toHaveBeenCalled();
    expect(admitted).toEqual([]);
  });
});
