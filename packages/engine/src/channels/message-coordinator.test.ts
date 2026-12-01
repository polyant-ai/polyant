// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MessageCoordinator } from "./message-coordinator.js";
import { drainBackgroundTurns, pendingBackgroundTurns } from "./background-turns.js";
import type { IncomingMessage, OutgoingMessage } from "./types.js";
import { AuthorityLostError, type ConversationAuthority, type RunOutcome, type TurnAuthority } from "./turn-authority.js";
import { asInstanceSlug } from "../instances/identifiers.js";

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    channelType: "whatsapp",
    channelId: "+390000000001",
    instanceId: asInstanceSlug("my-instance"),
    userName: "Alice",
    text: "hello",
    metadata: {},
    ...overrides,
  };
}

describe("MessageCoordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes a single fragment after softDebounceMs", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "hi" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const sendTyping = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
      sendTyping,
    });

    const r = await c.onMessage(makeMsg({ text: "ciao" }));
    expect(r).toEqual({ text: "" });
    expect(handler).not.toHaveBeenCalled();

    // Typing fires at 1500
    await vi.advanceTimersByTimeAsync(1499);
    expect(sendTyping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", undefined);

    // Pipeline fires at 2000 total
    await vi.advanceTimersByTimeAsync(500);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].text).toBe("ciao");
    // Pass a signal of type AbortSignal
    expect(handler.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(handler.mock.calls[0][1].aborted).toBe(false);

    // sendOutbound fires after handler
    await vi.runAllTimersAsync();
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "hi");
  });

  it("concatenates fragments arriving within the soft-debounce window", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "benvenuto!" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "a1" }));
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage(makeMsg({ text: "a2" }));
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage(makeMsg({ text: "a3" }));

    // Still buffering — no flush yet
    expect(handler).not.toHaveBeenCalled();

    // After 2s of inactivity from the last fragment
    await vi.advanceTimersByTimeAsync(2000);
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].text).toBe("a1\na2\na3");
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "benvenuto!");
  });

  it("does not fire typing if pipeline completes before typingDelayMs", async () => {
    // softDebounce < typingDelay: pipeline starts before typing fires
    const handler = vi.fn().mockResolvedValue({ text: "fast" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const sendTyping = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 500, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
      sendTyping,
    });

    await c.onMessage(makeMsg({ text: "x" }));
    await vi.advanceTimersByTimeAsync(500);
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("aborts the in-flight pipeline when a new fragment arrives, then restarts with concatenation", async () => {
    let abortedSignals = 0;
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(
      async (_msg, signal) => {
        // Simulate a slow pipeline that respects AbortSignal.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            abortedSignals++;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return { text: "late-response" };
      },
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    // t=0: first fragment
    await c.onMessage(makeMsg({ text: "first" }));
    // t=2000: pipeline starts (handler running, 5s to complete)
    await vi.advanceTimersByTimeAsync(2000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].text).toBe("first");

    // t=2500: new fragment arrives mid-pipeline → abort + restart
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage(makeMsg({ text: "second" }));
    // Settle the abort microtask chain
    await vi.advanceTimersByTimeAsync(0);
    expect(abortedSignals).toBe(1);

    // t=4500: pipeline timer re-armed from t=2500 → fires at t=2500+2000=4500
    await vi.advanceTimersByTimeAsync(2000);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1][0].text).toBe("first\nsecond");

    // Let the 2nd run complete (5s simulated work)
    await vi.advanceTimersByTimeAsync(5000);
    await vi.runAllTimersAsync();
    expect(sendOutbound).toHaveBeenCalledTimes(1);
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "late-response");
  });

  it("answers old and new fragments in one restart when the aborted run unwinds slower than the debounce", async () => {
    // The aborted run gives its fragments back only once it has finished
    // unwinding. Here that takes 5s against a 2s debounce: a restart that read
    // the buffer when its timer fired answered "second" alone, and a third run
    // then answered "first".
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(
      async (msg, signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 1000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("aborted");
            err.name = "AbortError";
            setTimeout(() => reject(err), 5000);
          });
        });
        return { text: `reply to ${msg.text.replaceAll("\n", "+")}` };
      },
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "first" }));
    await vi.advanceTimersByTimeAsync(2000); // run 1 starts with "first"
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage(makeMsg({ text: "second" })); // aborts run 1, which unwinds until t=7500
    await vi.runAllTimersAsync();

    expect(handler.mock.calls.map(([m]) => m.text)).toEqual(["first", "first\nsecond"]);
    expect(sendOutbound).toHaveBeenCalledTimes(1);
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "reply to first+second");
  });

  it("stops cancelling after maxRestarts, accumulating fragments for a follow-up flush", async () => {
    let handlerCalls = 0;
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(
      async (_msg, signal) => {
        handlerCalls++;
        // Slow pipeline: 5s, respects abort
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return { text: `run-${handlerCalls}` };
      },
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 1000, typingDelayMs: 500, maxRestarts: 2 }),
      handler,
      sendOutbound,
    });

    // First pipeline run starts at t=1000
    await c.onMessage(makeMsg({ text: "f1" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(1);

    // Restart 1 — aborts 1st run
    await c.onMessage(makeMsg({ text: "f2" }));
    await vi.advanceTimersByTimeAsync(0); // settle abort
    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(2);

    // Restart 2 — aborts 2nd run (restartCount reaches cap of 2)
    await c.onMessage(makeMsg({ text: "f3" }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(3);

    // f4 arrives mid-3rd-run: should NOT abort (cap reached), just accumulate
    await c.onMessage(makeMsg({ text: "f4" }));
    await vi.advanceTimersByTimeAsync(100);
    // Still 3 — no 4th call yet
    expect(handler).toHaveBeenCalledTimes(3);

    // Let the 3rd run complete (it started at t=3000, takes 5s → t=8000)
    await vi.runAllTimersAsync();
    // Should have done 3rd run + a 4th run with just "f4"
    expect(handler).toHaveBeenCalledTimes(4);
    expect(handler.mock.calls[3][0].text).toBe("f4");
  });

  it("passes the latest inbound messageSid to sendTyping", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const sendTyping = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 3000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
      sendTyping,
    });

    await c.onMessage(makeMsg({ text: "first", metadata: { messageSid: "SM1" } }));
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage(makeMsg({ text: "second", metadata: { messageSid: "SM2" } }));
    // Typing timer re-armed — now scheduled at t=500+1500=2000
    await vi.advanceTimersByTimeAsync(1500);
    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(sendTyping).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "SM2");
  });

  it("does not send outbound when the pipeline is aborted mid-handler", async () => {
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(
      async (_msg, signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 5000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return { text: "zombie" };
      },
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 1000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "a" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(1);

    // New fragment triggers abort+restart; the 1st handler's final return must NOT be delivered
    await c.onMessage(makeMsg({ text: "b" }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    // 2nd run starts; let it complete
    await vi.runAllTimersAsync();

    expect(sendOutbound).toHaveBeenCalledTimes(1);
    expect(sendOutbound.mock.calls[0][3]).toBe("zombie"); // only the 2nd run delivered
  });

  it("keeps per-conversation state independent", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    const paolo = makeMsg({ channelId: "+393000000001" });
    const marco = makeMsg({ channelId: "+393000000002" });

    await c.onMessage({ ...paolo, text: "p1" });
    await c.onMessage({ ...marco, text: "m1" });
    await vi.advanceTimersByTimeAsync(500);
    await c.onMessage({ ...paolo, text: "p2" });

    await vi.advanceTimersByTimeAsync(2000);
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(2);
    const texts = handler.mock.calls.map((c) => c[0].text);
    expect(texts).toContain("p1\np2");
    expect(texts).toContain("m1");
  });

  it("shutdown aborts in-flight pipelines and clears state", async () => {
    let aborted = false;
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(
      async (_msg, signal) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => resolve(), 10_000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            aborted = true;
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return { text: "never" };
      },
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);

    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 1000, typingDelayMs: 500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "x" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(1);

    c.shutdown();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toBe(true);
    expect(sendOutbound).not.toHaveBeenCalled();
  });

  /**
   * The constructor no longer validates the timings, because they no longer
   * arrive as numbers: both sources that produce them are already constrained —
   * Zod refuses a negative env var at boot, and the migration's CHECK refuses a
   * negative column. What is worth pinning instead is that the resolution is per
   * BURST and per agent, which is the behaviour that replaced the three fixed
   * numbers.
   */
  it("resolves the timings once per burst, from the agent the message names", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const resolveTimings = vi.fn(async (msg: { instanceId: string }) =>
      msg.instanceId === "fast-agent"
        ? { softDebounceMs: 100, typingDelayMs: 0, maxRestarts: 3 }
        : { softDebounceMs: 5000, typingDelayMs: 0, maxRestarts: 3 },
    );

    const c = new MessageCoordinator({ resolveTimings, handler, sendOutbound });

    await c.onMessage(makeMsg({ text: "a", instanceId: asInstanceSlug("fast-agent") }));
    await c.onMessage(
      makeMsg({ text: "b", instanceId: asInstanceSlug("slow-agent"), channelId: "+390000000002" }),
    );

    // The fast agent's window has passed; the slow one's has not.
    await vi.advanceTimersByTimeAsync(100);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].instanceId).toBe("fast-agent");

    await vi.advanceTimersByTimeAsync(4900);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1][0].instanceId).toBe("slow-agent");
  });

  it("asks the resolver once per burst, not once per fragment", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const resolveTimings = vi.fn(async () => ({
      softDebounceMs: 1000,
      typingDelayMs: 0,
      maxRestarts: 3,
    }));

    const c = new MessageCoordinator({ resolveTimings, handler, sendOutbound });

    await c.onMessage(makeMsg({ text: "one" }));
    await c.onMessage(makeMsg({ text: "two" }));
    await c.onMessage(makeMsg({ text: "three" }));

    // A burst belongs to one conversation and therefore to one agent: asking
    // again per fragment would let the window change mid-burst.
    expect(resolveTimings).toHaveBeenCalledTimes(1);
  });

  /**
   * The window pinned here is the timings read. It is a DB round-trip in
   * production (`findInstanceBySlug`), and two fragments of one conversation
   * arrive as two concurrent webhook requests, so both used to see no state,
   * both installed one, and the second `states.set` discarded the first
   * fragment.
   *
   * Invoking the two calls WITHOUT an intervening `await` is the whole test:
   * every other case in this file awaits each fragment in turn, which is
   * exactly why the overwrite went unseen.
   */
  it("keeps both fragments when the second arrives while the burst state is being installed", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    let releaseTimings: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseTimings = resolve;
    });
    const resolveTimings = vi.fn(async () => {
      await gate;
      return { softDebounceMs: 1000, typingDelayMs: 0, maxRestarts: 3 };
    });

    const c = new MessageCoordinator({ resolveTimings, handler, sendOutbound });

    const first = c.onMessage(makeMsg({ text: "first" }));
    const second = c.onMessage(makeMsg({ text: "second" }));
    releaseTimings();
    await Promise.all([first, second]);

    // One burst, not two: the second fragment waited for the state to be
    // installed and then appended to it.
    expect(resolveTimings).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].text).toBe("first\nsecond");
  });

  /**
   * A failed timings read belongs to the fragment that owns it. The one that was
   * merely waiting behind it must not inherit the error — it starts the burst
   * itself instead.
   */
  it("does not fail a waiting fragment when the first fragment's timings read rejects", async () => {
    const handler = vi.fn().mockResolvedValue({ text: "ok" });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    let releaseTimings: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseTimings = resolve;
    });
    const resolveTimings = vi.fn(async () => {
      if (resolveTimings.mock.calls.length === 1) {
        await gate;
        throw new Error("agent lookup failed");
      }
      return { softDebounceMs: 1000, typingDelayMs: 0, maxRestarts: 3 };
    });

    const c = new MessageCoordinator({ resolveTimings, handler, sendOutbound });

    const first = c.onMessage(makeMsg({ text: "first" }));
    const second = c.onMessage(makeMsg({ text: "second" }));
    releaseTimings();

    await expect(first).rejects.toThrow("agent lookup failed");
    await expect(second).resolves.toEqual({ text: "" });

    await vi.advanceTimersByTimeAsync(1000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].text).toBe("second");
  });

  it("keeps an acknowledged burst visible to shutdown until its reply is sent", async () => {
    // The adapter answered the webhook before the debounce window even
    // started, so the sender will not retry: shutdown has to wait for the
    // window, the pipeline and the reply, not just for open HTTP requests.
    let finishTurn!: (r: OutgoingMessage) => void;
    const handler = vi.fn(() => new Promise<OutgoingMessage>((r) => (finishTurn = r)));
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });
    const before = pendingBackgroundTurns();

    await c.onMessage(makeMsg({ channelId: "+390000000077", text: "ciao" }));
    expect(pendingBackgroundTurns()).toBe(before + 1);

    const drain = drainBackgroundTurns(60_000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(pendingBackgroundTurns()).toBe(before + 1);

    finishTurn({ text: "risposta" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000077", "risposta");
    expect(pendingBackgroundTurns()).toBe(before);
    c.shutdown();
    await vi.advanceTimersByTimeAsync(60_000);
    await drain;
  });
  it("does not cancel a run that has started a tool: the new fragment gets its own run once that one is saved", async () => {
    // What a tool did is only in the history if its run is saved: a run cancelled after a booking would be
    // restarted on the same words, on a history without that booking, and could book again.
    const booked: string[] = [];
    let finishFirst!: () => void;
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(async (msg, signal) => {
      if (msg.text.includes("prenota")) {
        if (msg.toolGate?.("book") === false) return { text: "" };
        booked.push(msg.text);
        // The booking is done; the model still writes its reply.
        await new Promise<void>((resolve, reject) => {
          finishFirst = resolve;
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
        return { text: "Prenotato." };
      }
      return { text: "Ok." };
    });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "prenota martedì alle 10" }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(booked).toEqual(["prenota martedì alle 10"]);

    await c.onMessage(makeMsg({ text: "grazie" }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(handler.mock.calls[0][1].aborted).toBe(false);
    expect(handler).toHaveBeenCalledTimes(1);

    finishFirst();
    await vi.runAllTimersAsync();
    expect(booked).toEqual(["prenota martedì alle 10"]);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1][0].text).toBe("grazie");
    expect(sendOutbound.mock.calls.map((call) => call[3])).toEqual(["Prenotato.", "Ok."]);
  });

  it("still cancels and restarts a run that has started no tool yet", async () => {
    const handler = vi.fn<(m: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>>(async (_msg, signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
      return { text: "ok" };
    });
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound: vi.fn().mockResolvedValue(undefined),
    });
    await c.onMessage(makeMsg({ text: "first" }));
    await vi.advanceTimersByTimeAsync(2000);
    await c.onMessage(makeMsg({ text: "second" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(handler.mock.calls[0][1].aborted).toBe(true);
    // A tool the cancelled run reaches after the cut does not run.
    expect(handler.mock.calls[0][0].toolGate?.("book")).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(handler.mock.calls[1][0].text).toBe("first\nsecond");
    await vi.runAllTimersAsync();
  });

  it("logs each burst once when it closes: fragments, runs, restarts and the gaps between fragments", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    let calls = 0;
    const handler = vi.fn(async (_msg: IncomingMessage, signal: AbortSignal) => {
      calls++;
      if (calls === 1) {
        // The second fragment arrives while the first run is in flight.
        await new Promise((r) => setTimeout(r, 500));
        if (signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      return { text: "ok" };
    });
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound: vi.fn().mockResolvedValue(undefined),
    });

    await c.onMessage(makeMsg({ text: "a" }));
    await vi.advanceTimersByTimeAsync(800);
    await c.onMessage(makeMsg({ text: "b" }));
    await vi.advanceTimersByTimeAsync(2100); // run 1 starts
    await c.onMessage(makeMsg({ text: "c" })); // cancels it
    await vi.runAllTimersAsync();
    spy.mockRestore();

    const burst = lines.filter((l) => l.includes("burst closed"));
    expect(burst).toHaveLength(1);
    expect(burst[0]).toContain("fragments=3");
    expect(burst[0]).toContain("runs=2");
    expect(burst[0]).toContain("restarts=1");
    expect(burst[0]).toMatch(/gapsMs=\[800,2100\]/);
    // Stable identifiers only: never the contact's address.
    expect(burst[0]).not.toContain("+390000000001");
  });
});


/**
 * A conversation's authority that admits everything until the test loses it.
 * `runs` lists the deliveries each run was begun for, `finishes` how each run
 * that ended said it ended; `lost` is shared by every run.
 */
function fakeConversation(overrides: Partial<TurnAuthority> = {}) {
  const controller = new AbortController();
  let lost = false;
  const runs: string[][] = [];
  const authorities: TurnAuthority[] = [];
  const finishes: RunOutcome[] = [];
  const conversation: ConversationAuthority = {
    valid: () => !lost,
    beginRun: (refs) => {
      runs.push(refs);
      const authority: TurnAuthority = {
        signal: controller.signal,
        valid: () => !lost,
        admit: async () => !lost,
        fence: async () => !lost,
        deliver: (send) => send(async () => undefined),
        forCallee() { return this; },
        finish: async (outcome) => void finishes.push(outcome),
        ...overrides,
      };
      authorities.push(authority);
      return authority;
    },
  };
  return {
    conversation,
    runs,
    authorities,
    finishes,
    lose: () => {
      lost = true;
      controller.abort();
    },
  };
}

const image = (name: string) => ({ type: "image" as const, fileName: name });

describe("MessageCoordinator — fragment identity", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps each fragment's text, attachments and delivery together across a restore and a run after a point of no return", async () => {
    const runs: IncomingMessage[] = [];
    let releaseSecond!: () => void;
    const handler = vi.fn(async (msg: IncomingMessage, signal: AbortSignal): Promise<OutgoingMessage> => {
      runs.push(msg);
      if (runs.length === 1) {
        // Cancelled by the second fragment: unwinds only once aborted.
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        );
      }
      if (runs.length === 2) {
        msg.toolGate?.("book"); // past the point of no return
        await new Promise<void>((resolve) => (releaseSecond = resolve));
      }
      return { text: "" };
    });
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 }),
      handler,
      sendOutbound: vi.fn().mockResolvedValue(undefined),
    });

    await c.onMessage(makeMsg({ text: "a", attachments: [image("A")], deliveryRef: "d1" }));
    await vi.advanceTimersByTimeAsync(2000); // run 1 starts
    await c.onMessage(makeMsg({ text: "b", attachments: [image("B")], deliveryRef: "d2" })); // cancels it
    await vi.advanceTimersByTimeAsync(2000); // run 2: a and b, restored together
    expect(runs).toHaveLength(2);
    await c.onMessage(makeMsg({ text: "c", attachments: [image("C")], deliveryRef: "d3" })); // waits for run 2
    releaseSecond();
    await vi.runAllTimersAsync();

    expect(runs.map((m) => m.text)).toEqual(["a", "a\nb", "c"]);
    expect(runs.map((m) => m.attachments?.map((a) => a.fileName))).toEqual([["A"], ["A", "B"], ["C"]]);
    expect(runs.map((m) => m.deliveryRefs)).toEqual([["d1"], ["d1", "d2"], ["d3"]]);
    // The seed's own delivery is not the run's.
    expect(runs.map((m) => m.deliveryRef)).toEqual([undefined, undefined, undefined]);
  });
});


describe("MessageCoordinator — turn authority", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const timings = async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 });

  it("begins each run's authority for exactly that run's deliveries, and hands it to the run", async () => {
    const owner = fakeConversation();
    const runs: IncomingMessage[] = [];
    let releaseSecond!: () => void;
    const handler = vi.fn(async (msg: IncomingMessage, signal: AbortSignal): Promise<OutgoingMessage> => {
      runs.push(msg);
      if (runs.length === 1) {
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        );
      }
      if (runs.length === 2) {
        msg.toolGate?.("book");
        await new Promise<void>((resolve) => (releaseSecond = resolve));
      }
      return { text: "" };
    });
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound: vi.fn().mockResolvedValue(undefined) });
    const msg = (text: string, deliveryRef: string) => makeMsg({ text, deliveryRef, conversationAuthority: owner.conversation });

    await c.onMessage(msg("a", "d1"));
    await vi.advanceTimersByTimeAsync(2000);
    await c.onMessage(msg("b", "d2"));
    await vi.advanceTimersByTimeAsync(2000);
    await c.onMessage(msg("c", "d3"));
    releaseSecond();
    await vi.runAllTimersAsync();

    expect(owner.runs).toEqual([["d1"], ["d1", "d2"], ["d3"]]);
    expect(runs.map((m) => m.authority)).toEqual(owner.authorities);
  });

  it("ends the burst when its run loses the authority: no restore, no further run, no reply", async () => {
    const owner = fakeConversation();
    const handler = vi.fn(async (msg: IncomingMessage): Promise<OutgoingMessage> => {
      msg.toolGate?.("book"); // the next fragment waits for this run
      await c.onMessage(makeMsg({ text: "more", conversationAuthority: owner.conversation }));
      throw new AuthorityLostError("tool");
    });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "book it", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(sendOutbound).not.toHaveBeenCalled();
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("stops the run when the authority's signal fires, and ends the burst", async () => {
    const owner = fakeConversation();
    const handler = vi.fn(
      (_msg: IncomingMessage, signal: AbortSignal) =>
        new Promise<OutgoingMessage>((_, reject) =>
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        ),
    );
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "hi", conversationAuthority: owner.conversation }));
    await vi.advanceTimersByTimeAsync(2000);
    owner.lose();
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(sendOutbound).not.toHaveBeenCalled();
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("sends the reply through the run's authority, handing the channel the attempt to record each chunk", async () => {
    const deliver = vi.fn((send: Parameters<TurnAuthority["deliver"]>[0]) => send(async () => undefined));
    const owner = fakeConversation({ deliver: deliver as TurnAuthority["deliver"] });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({ resolveTimings: timings, handler: vi.fn().mockResolvedValue({ text: "hi" }), sendOutbound });

    await c.onMessage(makeMsg({ text: "ciao", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "hi", {
      attempt: expect.any(Function),
    });
  });

  it("does not send a reply once the authority is lost", async () => {
    const owner = fakeConversation();
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: timings,
      handler: vi.fn(async () => {
        owner.lose(); // after the turn, before the send
        return { text: "hi" };
      }),
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "ciao", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(sendOutbound).not.toHaveBeenCalled();
  });

  it("starts no further run when the authority is lost while the reply is on its way, even if the send succeeds", async () => {
    const owner = fakeConversation();
    const handler = vi.fn(async (msg: IncomingMessage): Promise<OutgoingMessage> => {
      msg.commitGate?.(); // saved: the next fragment waits for this run
      return { text: "hi" };
    });
    let finishSend!: () => void;
    const sendOutbound = vi.fn(() => new Promise<void>((resolve) => (finishSend = resolve)));
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner.conversation }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sendOutbound).toHaveBeenCalledTimes(1);
    await c.onMessage(makeMsg({ text: "b", conversationAuthority: owner.conversation }));
    owner.lose();
    finishSend(); // the provider confirms after the loss
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(owner.runs).toHaveLength(1); // no run was even begun for b
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("starts no run for a burst whose authority was lost while it waited", async () => {
    const owner = fakeConversation();
    const handler = vi.fn().mockResolvedValue({ text: "hi" });
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound: vi.fn().mockResolvedValue(undefined) });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner.conversation }));
    owner.lose();
    await vi.runAllTimersAsync();

    expect(handler).not.toHaveBeenCalled();
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("does not show typing once the conversation's authority is lost", async () => {
    const owner = fakeConversation();
    const sendTyping = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: timings,
      handler: vi.fn().mockResolvedValue({ text: "" }),
      sendOutbound: vi.fn().mockResolvedValue(undefined),
      sendTyping,
    });

    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner.conversation }));
    owner.lose();
    await vi.runAllTimersAsync();

    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("waits for the run's follow-up work and ends the burst when it lost the authority there", async () => {
    const owner = fakeConversation();
    const handler = vi.fn(async (msg: IncomingMessage): Promise<OutgoingMessage> => {
      msg.commitGate?.();
      await c.onMessage(makeMsg({ text: "b", conversationAuthority: owner.conversation }));
      const followUp = Promise.reject(new AuthorityLostError("save"));
      followUp.catch(() => undefined);
      return { text: "", followUp };
    });
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound: vi.fn().mockResolvedValue(undefined) });

    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not send a reply whose follow-up already found the authority lost", async () => {
    const owner = fakeConversation(); // valid() still true: only the follow-up's fence said no
    const followUp = Promise.reject(new AuthorityLostError("save"));
    followUp.catch(() => undefined);
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: timings,
      handler: vi.fn(async () => ({ text: "hi", followUp })),
      sendOutbound,
    });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(sendOutbound).not.toHaveBeenCalled();
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("tells the channel when a reply confirms an opt-out, and only then", async () => {
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: timings,
      handler: vi.fn().mockResolvedValue({ text: "You are unsubscribed.", optoutConfirmation: true }),
      sendOutbound,
    });

    await c.onMessage(makeMsg({ text: "STOP" }));
    await vi.runAllTimersAsync();

    expect(sendOutbound).toHaveBeenCalledWith("my-instance", "whatsapp", "+390000000001", "You are unsubscribed.", {
      optoutConfirmation: true,
    });
  });
});

describe("MessageCoordinator — how a run ended", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const timings = async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 });

  async function endOf(handler: (msg: IncomingMessage, signal: AbortSignal) => Promise<OutgoingMessage>, sendOutbound = vi.fn().mockResolvedValue(undefined)) {
    const owner = fakeConversation();
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound });
    await c.onMessage(makeMsg({ text: "a", deliveryRef: "d1", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();
    return owner.finishes;
  }

  it("saved: the turn's save committed", async () => {
    expect(await endOf(async () => ({ text: "hi", outcome: "saved" }))).toEqual(["saved"]);
  });

  it("replied: a reply went out with nothing saved", async () => {
    expect(await endOf(async () => ({ text: "warning" }))).toEqual(["replied"]);
  });

  it("silent: nothing saved and nothing sent", async () => {
    expect(await endOf(async () => ({ text: "" }))).toEqual(["silent"]);
  });

  it("handed-off: queued for a Room", async () => {
    expect(await endOf(async () => ({ text: "", outcome: "handed-off" }))).toEqual(["handed-off"]);
  });

  it("failed: the handler failed, or the apology for its error was sent", async () => {
    expect(await endOf(async () => Promise.reject(new Error("db down")))).toEqual(["failed"]);
    expect(await endOf(async () => ({ text: "I apologize", outcome: "failed" }))).toEqual(["failed"]);
  });

  it("failed: an unsaved reply could not be sent", async () => {
    expect(await endOf(async () => ({ text: "hi" }), vi.fn().mockRejectedValue(new Error("503")))).toEqual(["failed"]);
  });

  it("admits an unsaved reply as an effect before it leaves, and sends nothing when refused", async () => {
    const admitted: string[] = [];
    const owner = fakeConversation({ admit: async (effect) => (admitted.push(effect), false) });
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({ resolveTimings: timings, handler: async () => ({ text: "I apologize", outcome: "failed" }), sendOutbound });

    await c.onMessage(makeMsg({ text: "a", deliveryRef: "d1", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(admitted).toEqual(["reply-direct"]);
    expect(sendOutbound).not.toHaveBeenCalled();
  });

  it("does not admit a saved reply again: its save already passed the point of no return", async () => {
    const admitted: string[] = [];
    const owner = fakeConversation({ admit: async (effect) => (admitted.push(effect), true) });
    const c = new MessageCoordinator({ resolveTimings: timings, handler: async () => ({ text: "hi", outcome: "saved" }), sendOutbound: vi.fn().mockResolvedValue(undefined) });

    await c.onMessage(makeMsg({ text: "a", deliveryRef: "d1", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(admitted).toEqual([]);
  });

  it("not told when the authority was lost", async () => {
    expect(await endOf(async () => Promise.reject(new AuthorityLostError("tool")))).toEqual([]);
  });

  it("not told for a run a newer fragment cancelled; the run replacing it is", async () => {
    const owner = fakeConversation();
    let calls = 0;
    const handler = vi.fn(async (_msg: IncomingMessage, signal: AbortSignal): Promise<OutgoingMessage> => {
      if (++calls === 1) {
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))),
        );
      }
      return { text: "hi", outcome: "saved" };
    });
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound: vi.fn().mockResolvedValue(undefined) });

    await c.onMessage(makeMsg({ text: "a", deliveryRef: "d1", conversationAuthority: owner.conversation }));
    await vi.advanceTimersByTimeAsync(2000);
    await c.onMessage(makeMsg({ text: "b", deliveryRef: "d2", conversationAuthority: owner.conversation }));
    await vi.runAllTimersAsync();

    expect(owner.runs).toEqual([["d1"], ["d1", "d2"]]);
    expect(owner.finishes).toEqual(["saved"]);
  });
});

describe("MessageCoordinator — authority changes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const timings = async () => ({ softDebounceMs: 2000, typingDelayMs: 1500, maxRestarts: 3 });

  it("ends the burst when a run cannot even begin", async () => {
    const owner: ConversationAuthority = {
      valid: () => true,
      beginRun: () => {
        throw new Error("inbox unreachable");
      },
    };
    const handler = vi.fn().mockResolvedValue({ text: "hi" });
    const c = new MessageCoordinator({ resolveTimings: timings, handler, sendOutbound: vi.fn().mockResolvedValue(undefined) });

    const before = pendingBackgroundTurns();
    await c.onMessage(makeMsg({ text: "a", conversationAuthority: owner }));
    await vi.runAllTimersAsync();

    expect(handler).not.toHaveBeenCalled();
    expect(pendingBackgroundTurns()).toBe(before);
  });

  it("starts a new burst under the new authority for a fragment the conversation was taken over for", async () => {
    const old = fakeConversation();
    const taken = fakeConversation();
    const runs: IncomingMessage[] = [];
    const c = new MessageCoordinator({
      resolveTimings: timings,
      handler: vi.fn(async (msg: IncomingMessage) => (runs.push(msg), { text: "" })),
      sendOutbound: vi.fn().mockResolvedValue(undefined),
    });

    await c.onMessage(makeMsg({ text: "a", deliveryRef: "d1", conversationAuthority: old.conversation }));
    old.lose();
    await c.onMessage(makeMsg({ text: "b", deliveryRef: "d2", conversationAuthority: taken.conversation }));
    await vi.runAllTimersAsync();

    expect(old.runs).toEqual([]);
    expect(taken.runs).toEqual([["d2"]]);
    expect(runs.map((m) => m.text)).toEqual(["b"]);
  });
});
