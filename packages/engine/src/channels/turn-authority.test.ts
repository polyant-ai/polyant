// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A turn's authority is asked at the boundary of every effect it cannot take
 * back: before a tool, before a hook, before a send, and inside the save. A
 * turn that has lost it does none of them, and nothing is sent in its place.
 * Without an authority every check passes (the other suites cover that path
 * unchanged).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getEnabledHooksMock, executeMock, appendMessagesMock } = vi.hoisted(() => ({
  getEnabledHooksMock: vi.fn(),
  executeMock: vi.fn(),
  appendMessagesMock: vi.fn(),
}));

vi.mock("../hooks/hooks.store.js", () => ({ getEnabledHooks: getEnabledHooksMock }));
vi.mock("../hooks/hook-executions.store.js", () => ({ recordHookExecution: vi.fn(async () => undefined) }));
vi.mock("../hooks/actions/function-action.js", () => ({ functionActionExecutor: { execute: executeMock } }));
vi.mock("../audit/audit-logger.js", () => ({ createAuditLogger: () => ({ log: vi.fn() }) }));
// The turn's preflight resolves the agent's configuration; the real resolver opens a database connection.
vi.mock("../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ providerRefusal: null, tierModels: {} })),
  invalidateInstanceConfigCache: vi.fn(),
}));
vi.mock("../conversations/index.js", () => ({ conversationStore: { appendMessages: appendMessagesMock } }));

import { asInstanceSlug } from "../instances/identifiers.js";
import { MessageCoordinator } from "./message-coordinator.js";
import { AuthorityLostError, deliverUnder, type ReplyChunk, type RunOutcome, type TurnAuthority, type TurnEffect } from "./turn-authority.js";
import type { IncomingMessage } from "./types.js";
import { runHooks } from "../hooks/hook-runner.js";
import type { InstanceHookRow } from "../hooks/hook-types.js";
import { wrapToolWithAudit } from "../agents/supervisor/index.js";
import { persistTurn } from "../pipeline.js";

/** An authority that records what it was asked and refuses what the test says. */
function fakeAuthority(opts: { refuse?: TurnEffect[]; fence?: boolean; loseAfterAttempts?: number } = {}) {
  let lost = false;
  const controller = new AbortController();
  const admitted: TurnEffect[] = [];
  const attempts: ReplyChunk[] = [];
  const outcomes: RunOutcome[] = [];
  const fenced: unknown[] = [];
  const authority: TurnAuthority = {
    signal: controller.signal,
    valid: () => !lost,
    admit: async (effect) => {
      if (opts.refuse?.includes(effect)) return false;
      admitted.push(effect);
      return true;
    },
    fence: async (tx) => {
      fenced.push(tx);
      return opts.fence ?? true;
    },
    deliver: (send) =>
      send(async (chunk) => {
        attempts.push(chunk);
        if (opts.loseAfterAttempts !== undefined && attempts.length >= opts.loseAfterAttempts) lost = true;
      }),
    finish: async (outcome) => void outcomes.push(outcome),
  };
  return { authority, admitted, attempts, outcomes, fenced };
}

describe("deliverUnder", () => {
  it("sends every chunk when there is no authority", async () => {
    const sent: string[] = [];
    await deliverUnder(undefined, async (attempt) => {
      for (const [index, text] of ["a", "b"].entries()) {
        await attempt({ index, text });
        sent.push(text);
      }
    });
    expect(sent).toEqual(["a", "b"]);
  });

  it("sends nothing when the send is not admitted", async () => {
    const { authority } = fakeAuthority({ refuse: ["send"] });
    const send = vi.fn();
    await expect(deliverUnder(authority, send)).rejects.toBeInstanceOf(AuthorityLostError);
    expect(send).not.toHaveBeenCalled();
  });

  it("records each chunk before it leaves and stops at the first chunk after the authority is lost", async () => {
    const { authority, attempts } = fakeAuthority({ loseAfterAttempts: 2 });
    const sent: string[] = [];
    await expect(
      deliverUnder(authority, async (attempt) => {
        for (const [index, text] of ["a", "b", "c"].entries()) {
          await attempt({ index, text });
          sent.push(text);
        }
      }),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(sent).toEqual(["a"]);
    expect(attempts.map((c) => c.text)).toEqual(["a", "b"]);
  });
});

describe("the message coordinator under an authority", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const timings = { softDebounceMs: 100, typingDelayMs: 50, maxRestarts: 3 };
  const msg = (authority: TurnAuthority, text = "ciao"): IncomingMessage => ({
    channelType: "whatsapp",
    channelId: "+390000000001",
    instanceId: asInstanceSlug("shop"),
    text,
    metadata: {},
    turnAuthority: authority,
  });

  it("sends the reply as an admitted attempt and then tells how the run ended", async () => {
    const { authority, admitted, attempts, outcomes } = fakeAuthority();
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({ resolveTimings: async () => timings, handler: async () => ({ text: "ciao!" }), sendOutbound });

    await c.onMessage(msg(authority));
    await vi.runAllTimersAsync();

    expect(sendOutbound).toHaveBeenCalledWith("shop", "whatsapp", "+390000000001", "ciao!");
    expect(admitted).toEqual(["send"]);
    expect(attempts).toEqual([{ index: 0, text: "ciao!" }]);
    expect(outcomes).toEqual(["answered"]);
  });

  it("tells a run that had nothing to send that it ended silent", async () => {
    const { authority, outcomes } = fakeAuthority();
    const c = new MessageCoordinator({ resolveTimings: async () => timings, handler: async () => ({ text: "" }), sendOutbound: vi.fn() });

    await c.onMessage(msg(authority));
    await vi.runAllTimersAsync();

    expect(outcomes).toEqual(["silent"]);
  });

  it("sends nothing and tells nothing when the turn lost its authority", async () => {
    const { authority, outcomes } = fakeAuthority();
    const sendOutbound = vi.fn();
    const c = new MessageCoordinator({
      resolveTimings: async () => timings,
      handler: async () => {
        throw new AuthorityLostError("save");
      },
      sendOutbound,
    });

    await c.onMessage(msg(authority));
    await vi.runAllTimersAsync();

    expect(sendOutbound).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
  });

  it("does not send a reply whose send is refused", async () => {
    const { authority, outcomes } = fakeAuthority({ refuse: ["send"] });
    const sendOutbound = vi.fn();
    const c = new MessageCoordinator({ resolveTimings: async () => timings, handler: async () => ({ text: "ciao!" }), sendOutbound });

    await c.onMessage(msg(authority));
    await vi.runAllTimersAsync();

    expect(sendOutbound).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
  });
});

describe("a tool under an authority", () => {
  const wrap = (authority: TurnAuthority, toolGate?: (name: string) => boolean) => {
    const inner = { execute: vi.fn().mockResolvedValue({ status: "booked" }) };
    const wrapped = wrapToolWithAudit("booking:create", inner as never, asInstanceSlug("shop"), "shop:whatsapp:1", [], {
      replyHandled: false,
      replyTexts: [],
      turnAuthority: authority,
      ...(toolGate ? { toolGate } : {}),
    } as never);
    return { inner, wrapped };
  };

  it("runs once admitted", async () => {
    const { authority, admitted } = fakeAuthority();
    const { inner, wrapped } = wrap(authority);

    await expect(wrapped.execute!({ slot: "1" }, {} as never)).resolves.toEqual({ status: "booked" });
    expect(inner.execute).toHaveBeenCalledOnce();
    expect(admitted).toEqual(["tool"]);
  });

  it("does not run when refused, and tells the model it was not run", async () => {
    const { authority } = fakeAuthority({ refuse: ["tool"] });
    const { inner, wrapped } = wrap(authority);

    const result = await wrapped.execute!({ slot: "1" }, {} as never);

    expect(inner.execute).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining("Not run"), notRun: true });
  });

  it("asks the channel's veto first and admits nothing the channel refused", async () => {
    const { authority, admitted } = fakeAuthority();
    const { inner, wrapped } = wrap(authority, () => false);

    await wrapped.execute!({ slot: "1" }, {} as never);

    expect(inner.execute).not.toHaveBeenCalled();
    expect(admitted).toEqual([]);
  });
});

describe("hooks under an authority", () => {
  const hook = (id: string): InstanceHookRow => ({
    id,
    instanceId: "u1",
    event: "message_received",
    actionType: "function",
    actionConfig: { functionName: `fn-${id}` },
    enabled: true,
    position: 0,
    timeoutMs: 10_000,
    createdAt: new Date(0),
  } as InstanceHookRow);
  const payload = {
    instance: { slug: "shop" },
    conversation: { id: "c1" },
    channel: { type: "whatsapp", id: "+39" },
    user: { name: "P" },
    message: { text: "hi" },
  };

  beforeEach(() => {
    getEnabledHooksMock.mockReset().mockResolvedValue([hook("a"), hook("b")]);
    executeMock.mockReset().mockResolvedValue(undefined);
  });

  it("admits each hook right before it runs", async () => {
    const { authority, admitted } = fakeAuthority();
    await runHooks("message_received", payload as never, { instanceId: asInstanceSlug("shop"), conversationId: "c1", secrets: {}, turnAuthority: authority });
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(admitted).toEqual(["hook", "hook"]);
  });

  it("runs no hook once refused", async () => {
    const { authority } = fakeAuthority({ refuse: ["hook"] });
    await runHooks("message_received", payload as never, { instanceId: asInstanceSlug("shop"), conversationId: "c1", secrets: {}, turnAuthority: authority });
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe("the save under an authority", () => {
  const committed: unknown[][] = [];
  beforeEach(() => {
    committed.length = 0;
    // A transaction: the rows commit only when everything inside it succeeds.
    appendMessagesMock.mockReset().mockImplementation(
      async (_id: string, rows: unknown[], options?: { inTransaction?: (tx: unknown) => Promise<void> }) => {
        await options?.inTransaction?.({ tx: "save" });
        committed.push(rows);
      },
    );
  });
  const save = (authority: TurnAuthority) =>
    persistTurn({
      conversationId: "shop:whatsapp:+39",
      instanceId: asInstanceSlug("shop"),
      userMessage: "ciao",
      assistantResponse: "ciao!",
      turnAuthority: authority,
    });

  it("fences inside the save's own transaction and commits when the fence holds", async () => {
    const { authority, fenced } = fakeAuthority();
    await save(authority);
    expect(fenced).toEqual([{ tx: "save" }]);
    expect(committed).toHaveLength(1);
  });

  it("commits nothing and throws when the fence is refused", async () => {
    const { authority } = fakeAuthority({ fence: false });
    await expect(save(authority)).rejects.toBeInstanceOf(AuthorityLostError);
    expect(committed).toEqual([]);
  });
});
