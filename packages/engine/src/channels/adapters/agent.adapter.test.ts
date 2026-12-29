// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { AgentChannelAdapter } from "./agent.adapter.js";
import type { IncomingMessage, TurnResult } from "../types.js";
import { asInstanceSlug } from "../../instances/identifiers.js";

describe("AgentChannelAdapter", () => {
  it("dispatches a synthetic IncomingMessage and returns the response text", async () => {
    const adapter = new AgentChannelAdapter();
    const handler = vi.fn(async (msg: IncomingMessage): Promise<TurnResult> => ({
      outcome: { kind: "answered" },
      text: `echo: ${msg.text}`,
      attachments: [],
    }));
    await adapter.initialize(handler);

    const result = await adapter.dispatch({
      targetInstanceId: asInstanceSlug("tgt-uuid"),
      prompt: "hello",
      callerSlug: "acme",
      callerConversationId: "conv-1",
      depth: 1,
    });

    expect(result).toBe("echo: hello");
    expect(handler).toHaveBeenCalledTimes(1);
    const msg = handler.mock.calls[0][0];
    expect(msg.channelType).toBe("agent");
    expect(msg.channelId).toBe("agent:acme");
    expect(msg.instanceId).toBe("tgt-uuid");
    expect(msg.text).toBe("hello");
    expect((msg.metadata as any).agentCall).toEqual({
      callerSlug: "acme",
      callerConversationId: "conv-1",
      parentTraceId: undefined,
      depth: 1,
    });
  });

  it("rejects a refused child turn instead of returning the warning to the parent as an answer", async () => {
    const adapter = new AgentChannelAdapter();
    await adapter.initialize(async () => ({ text: "warning", outcome: { kind: "refused", reason: "content_filter" } }));
    await expect(adapter.dispatch({
      targetInstanceId: asInstanceSlug("child"), prompt: "hello", callerSlug: "parent", callerConversationId: "c", depth: 1,
    })).rejects.toThrow("content_filter");
  });

  it("throws when dispatch is called before initialize", async () => {
    const adapter = new AgentChannelAdapter();
    await expect(
      adapter.dispatch({
        targetInstanceId: asInstanceSlug("x"),
        prompt: "x",
        callerSlug: "x",
        callerConversationId: "x",
        depth: 1,
      })
    ).rejects.toThrow(/not initialized/i);
  });

  it("propagates AbortSignal to the handler", async () => {
    const adapter = new AgentChannelAdapter();
    const handler = vi.fn(async (_msg: IncomingMessage, signal?: AbortSignal) => {
      expect(signal).toBeDefined();
      return { outcome: { kind: "answered" } as const, text: "ok", attachments: [] };
    });
    await adapter.initialize(handler);
    const ac = new AbortController();
    await adapter.dispatch({
      targetInstanceId: asInstanceSlug("x"),
      prompt: "x",
      callerSlug: "x",
      callerConversationId: "x",
      depth: 1,
      signal: ac.signal,
    });
    expect(handler).toHaveBeenCalled();
  });

  it("names one target conversation per caller conversation", async () => {
    const adapter = new AgentChannelAdapter();
    const handler = vi.fn(async (_msg: IncomingMessage): Promise<TurnResult> => ({ outcome: { kind: "answered" }, text: "ok", attachments: [] }));
    await adapter.initialize(handler);
    for (const callerConversationId of ["parent-a", "parent-b", "parent-a"]) {
      await adapter.dispatch({
        targetInstanceId: asInstanceSlug("x"),
        prompt: "x",
        callerSlug: "acme",
        callerConversationId,
        depth: 1,
      });
    }
    const [a, b, again] = handler.mock.calls.map(([msg]) => msg.conversationId);
    expect(a).toMatch(/^x:agent:agent:acme:[0-9a-f]{32}$/);
    expect(b).not.toBe(a);
    expect(again).toBe(a);
  });
});
