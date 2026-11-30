// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A burst on an agent with hooks, through the real coordinator and the real hook
 * runner: whether a hook takes the run past its point of no return decides
 * whether the contact gets one reply for the burst or one per run.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { getEnabledHooks, execute } = vi.hoisted(() => ({
  getEnabledHooks: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("../hooks/hooks.store.js", () => ({ getEnabledHooks }));
vi.mock("../hooks/hook-executions.store.js", () => ({ recordHookExecution: vi.fn(async () => undefined) }));
vi.mock("../hooks/actions/function-action.js", () => ({ functionActionExecutor: { execute } }));

import { MessageCoordinator } from "./message-coordinator.js";
import type { IncomingMessage, OutgoingMessage } from "./types.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { runHooks } from "../hooks/hook-runner.js";
import { _registerHookForTests, _resetHookRegistryForTests } from "../hooks/hook-registry.js";
import type { EngineHookDefinition, InstanceHookRow } from "../hooks/hook-types.js";

const msg = (text: string): IncomingMessage => ({
  channelType: "whatsapp",
  channelId: "+390000000001",
  instanceId: asInstanceSlug("my-instance"),
  userName: "Alice",
  text,
  metadata: {},
});

const row = (functionName: string): InstanceHookRow => ({
  id: functionName,
  instanceId: "u1",
  event: "message_received",
  actionType: "function",
  actionConfig: { functionName },
  enabled: true,
  position: 0,
  timeoutMs: 60_000,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

const definition = (name: string, reach?: EngineHookDefinition["reach"]): EngineHookDefinition => ({
  name,
  description: name,
  requiredSecrets: [],
  handler: async () => undefined,
  ...(reach ? { reach } : {}),
});

/** The pipeline's first step as it is in production: message_received hooks, then the reply. */
const handler = async (m: IncomingMessage, signal: AbortSignal): Promise<OutgoingMessage> => {
  await runHooks("message_received", payloadOf(m), {
    instanceId: m.instanceId,
    conversationId: "c1",
    secrets: {},
    abortSignal: signal,
    ...(m.toolGate ? { gate: m.toolGate } : {}),
  });
  if (signal.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  }
  return { text: `reply to ${m.text.replaceAll("\n", "+")}` };
};

const payloadOf = (m: IncomingMessage) => ({
  instance: { slug: m.instanceId },
  conversation: { id: "c1" },
  channel: { type: m.channelType, id: m.channelId },
  user: { name: m.userName ?? "" },
  message: { text: m.text },
});

/** "hi", then "I need" and "an appointment" while the first run's hook is still running. */
async function burst(): Promise<ReturnType<typeof vi.fn>> {
  const sendOutbound = vi.fn().mockResolvedValue(undefined);
  const c = new MessageCoordinator({
    resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 60_000, maxRestarts: 3 }),
    handler,
    sendOutbound,
  });
  await c.onMessage(msg("hi"));
  await vi.advanceTimersByTimeAsync(2000); // the run starts, its hook takes 1 s
  expect(execute).toHaveBeenCalledTimes(1);
  await c.onMessage(msg("I need"));
  await c.onMessage(msg("an appointment"));
  await vi.runAllTimersAsync();
  return sendOutbound;
}

describe("a burst on an agent with message_received hooks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _resetHookRegistryForTests();
    execute.mockReset().mockImplementation(
      (_hook: InstanceHookRow, _payload: unknown, ctx: { abortSignal?: AbortSignal }) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          ctx.abortSignal?.addEventListener("abort", () => (clearTimeout(timer), resolve()));
        }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetHookRegistryForTests();
  });

  it("gets one reply to the whole burst when its hooks write only the engine's own state", async () => {
    _registerHookForTests(definition("conversation-reset", "engine"));
    getEnabledHooks.mockResolvedValue([row("conversation-reset")]);

    const sendOutbound = await burst();

    expect(sendOutbound).toHaveBeenCalledTimes(1);
    expect(sendOutbound.mock.calls[0][3]).toBe("reply to hi+I need+an appointment");
  });

  it("answers the first fragment on its own once a hook that can act outside the engine has run", async () => {
    _registerHookForTests(definition("crm-lookup"));
    getEnabledHooks.mockResolvedValue([row("crm-lookup")]);

    const sendOutbound = await burst();

    expect(sendOutbound.mock.calls.map((call) => call[3])).toEqual([
      "reply to hi",
      "reply to I need+an appointment",
    ]);
  });

  it("treats a plugin's hook as external even when it declares the engine's reach", async () => {
    _registerHookForTests(definition("lookup", "engine"), "crm");
    getEnabledHooks.mockResolvedValue([row("crm:lookup")]);

    const sendOutbound = await burst();

    expect(sendOutbound.mock.calls.map((call) => call[3])).toEqual([
      "reply to hi",
      "reply to I need+an appointment",
    ]);
  });
});
