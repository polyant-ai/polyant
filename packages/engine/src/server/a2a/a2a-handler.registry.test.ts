// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Role, type Part } from "@a2a-js/sdk";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";

import { asInstanceSlug } from "../../instances/identifiers.js";

vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(async () => ({
    id: "u1", slug: "acme", name: "Acme", description: "d", authEnabled: false,
  })),
}));

// The card's `authEnabled` is a setting, read under the configuration serving the
// agent; this suite has no database.
vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ authEnabled: false })),
}));

// The task store is a table; this suite has no database. The SDK's in-memory
// store stands in for it, one per agent slug as the real store scopes them.
vi.mock("./postgres-task.store.js", async (importOriginal) => {
  const { InMemoryTaskStore } = await import("@a2a-js/sdk/server");
  const { refuseMessageToRunningTask, TASK_LEASE_MS } = await importOriginal<typeof import("./postgres-task.store.js")>();
  return {
    refuseMessageToRunningTask,
    TASK_LEASE_MS,
    PostgresTaskStore: class {
      private readonly views = new Map<string, InstanceType<typeof InMemoryTaskStore>>();
      viewFor(slug: string) {
        if (!this.views.has(slug)) this.views.set(slug, new InMemoryTaskStore());
        return this.views.get(slug)!;
      }
    },
  };
});

import { findInstanceBySlug } from "../../instances/store.js";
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

  it("should_build_a_handler_and_cache_it_per_slug", async () => {
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);
    const h1 = await reg.getHandler(asInstanceSlug("acme"));
    const h2 = await reg.getHandler(asInstanceSlug("acme"));
    expect(h1).toBe(h2); // cached — same instance
    expect(findInstanceBySlug).toHaveBeenCalledTimes(1); // built once
  });

  it("should_throw_when_the_instance_is_missing", async () => {
    (findInstanceBySlug as any).mockResolvedValueOnce(undefined);
    const reg = new A2aHandlerRegistry();
    reg.setStreamMessageHandler(fakeStreamHandler);
    await expect(reg.getHandler(asInstanceSlug("ghost"))).rejects.toThrow();
  });

  it("should_throw_when_the_stream_handler_is_not_set", async () => {
    const reg = new A2aHandlerRegistry();
    await expect(reg.getHandler(asInstanceSlug("acme"))).rejects.toThrow();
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

      const first = await reg.getHandler(asInstanceSlug("acme"));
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
      const rebuilt = await reg.getHandler(asInstanceSlug("acme"));
      expect(rebuilt).not.toBe(first);

      await rebuilt.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);

      expect(turnSignal?.aborted).toBe(true);
      void events.return(undefined);
    });
  });

  /*
    The SDK refuses a message only for a task in a final state: a message to a
    task whose turn was running started a second turn on it, both writing the
    same task.
  */
  describe("a message to a task whose turn is running", () => {
    const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };
    const message = (messageId: string, taskId = "") => ({
      tenant: "",
      message: { messageId, contextId: "", taskId, role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
      configuration: undefined,
      metadata: undefined,
    });

    async function startHangingTurn() {
      const turns: AbortSignal[] = [];
      const hangingTurn = (async (_msg: unknown, signal: AbortSignal) => {
        turns.push(signal);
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
      const handler = await reg.getHandler(asInstanceSlug("acme"));
      const events = handler.sendMessageStream(message("m1"), context);
      const opening = await events.next();
      const payload = (opening.value as { payload: { value: { id?: string; taskId?: string } } }).payload;
      const taskId = payload.value.id ?? payload.value.taskId ?? "";
      await vi.waitFor(() => expect(turns).toHaveLength(1));
      return { handler, context, events, taskId, turns };
    }

    it("should_refuse_a_send_without_starting_a_second_turn", async () => {
      const { handler, context, events, taskId, turns } = await startHangingTurn();

      await expect(handler.sendMessage(message("m2", taskId), context)).rejects.toMatchObject({
        name: "UnsupportedOperationError",
      });

      expect(turns).toHaveLength(1);
      await handler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
      void events.return(undefined);
    });

    it("should_refuse_a_streamed_send_without_starting_a_second_turn", async () => {
      const { handler, context, events, taskId, turns } = await startHangingTurn();

      await expect(handler.sendMessageStream(message("m2", taskId), context).next()).rejects.toMatchObject({
        name: "UnsupportedOperationError",
      });

      expect(turns).toHaveLength(1);
      await handler.cancelTask({ tenant: "", id: taskId, metadata: undefined }, context);
      void events.return(undefined);
    });
  });
});
