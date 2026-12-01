// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Role, type Part } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { NotFoundException } from "@nestjs/common";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";

const U1 = asInstanceUuid("u1");

vi.mock("../../instances/store.js", () => ({
  findInstanceById: vi.fn(async (id: string) => ({
    id, slug: "acme", name: "Acme", description: "d", authEnabled: false,
  })),
  findInstanceBySlug: vi.fn(),
}));

vi.mock("../../instances/instance-meta.js", () => ({ resolveInstanceUuid: async () => "u1" }));

import { findInstanceById, findInstanceBySlug } from "../../instances/store.js";
import { A2aHandlerRegistry } from "./a2a-handler.registry.js";

// The platform policies are a row; this suite has no database. The values are
// the shipped defaults, so the assertions read the same as before they moved.
vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

const fakeStreamHandler = (async () => ({
  textStream: (async function* () {})(),
  fullStream: (async function* () {})(),
  completed: Promise.resolve({ text: "" }),
})) as never;

describe("A2aHandlerRegistry", () => {
  beforeEach(() => vi.clearAllMocks());

  it("should_build_a_handler_and_cache_it_per_agent_id", async () => {
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);
    const h1 = await reg.getHandler(U1, asInstanceSlug("acme"));
    const h2 = await reg.getHandler(U1, asInstanceSlug("acme"));
    expect(h1).toBe(h2); // cached — same instance
  });

  it("should_not_hand_a_reused_slug_the_previous_agent's_handler", async () => {
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);
    const before = await reg.getHandler(U1, asInstanceSlug("acme"));
    const after = await reg.getHandler(asInstanceUuid("u2"), asInstanceSlug("acme"));
    expect(after).not.toBe(before);
  });

  it("hands the agent the request was authorized for nothing once its slug passed to another agent", async () => {
    // Authorized for u1 under "acme"; meanwhile u1 was renamed and "acme" given to u2.
    vi.mocked(findInstanceById).mockResolvedValueOnce({ id: "u1", slug: "acme-old", name: "Acme", description: "d", authEnabled: false } as never);
    vi.mocked(findInstanceBySlug).mockResolvedValue({ id: "u2", slug: "acme", name: "Other", description: "d", authEnabled: false } as never);
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);

    await expect(reg.getHandler(U1, asInstanceSlug("acme"))).rejects.toBeInstanceOf(NotFoundException);
    expect(findInstanceById).toHaveBeenCalledWith("u1");
  });

  it("should_throw_when_the_instance_is_missing", async () => {
    vi.mocked(findInstanceById).mockResolvedValueOnce(undefined);
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);
    await expect(reg.getHandler(asInstanceUuid("ghost"), asInstanceSlug("ghost"))).rejects.toThrow();
  });

  it("should_throw_when_the_stream_handler_is_not_set", async () => {
    const reg = new A2aHandlerRegistry();
    await expect(reg.getHandler(U1, asInstanceSlug("acme"))).rejects.toThrow();
  });

  /*
    The SDK finds a running task's event bus through the handler's bus manager.
    Each handler built its own, and handlers live 30 s in the cache, so a turn
    outliving that was unreachable: cancel only marked the task canceled while
    the turn kept running, and resubscribe got no events.
  */
  describe("a task that outlives the handler cache", () => {
    afterEach(() => vi.restoreAllMocks());

    it("should_abort_its_turn_when_canceled_through_the_rebuilt_handler", async () => {
      let turnSignal: AbortSignal | undefined;
      const hangingTurn = (async (_msg: unknown, signal: AbortSignal) => {
        turnSignal = signal;
        return {
          textStream: (async function* () {})(),
          // eslint-disable-next-line require-yield -- never yields: the turn runs until canceled
          fullStream: (async function* () {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
          })(),
          completed: new Promise(() => {}),
        };
      }) as never;
      const reg = new A2aHandlerRegistry();
      reg.setStreamMessageHandler(hangingTurn);
      const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
      const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };

      const first = await reg.getHandler(U1, asInstanceSlug("acme"));
      const events = first.sendMessageStream(
        {
          tenant: "",
          message: { messageId: "m1", contextId: "", taskId: "", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
          configuration: undefined,
          metadata: undefined,
        },
        context,
      );
      const opening = await events.next();
      const payload = (opening.value as { payload: { $case: string; value: { id?: string; taskId?: string } } }).payload;
      const taskId = payload.value.id ?? payload.value.taskId ?? "";
      expect(taskId).not.toBe("");
      await vi.waitFor(() => expect(turnSignal).toBeDefined());

      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
      const rebuilt = await reg.getHandler(U1, asInstanceSlug("acme"));
      expect(rebuilt).not.toBe(first);

      await rebuilt.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);

      expect(turnSignal?.aborted).toBe(true);
      void events.return(undefined);
    });
  });
});
