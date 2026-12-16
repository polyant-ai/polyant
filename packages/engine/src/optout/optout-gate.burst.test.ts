// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * STOP followed by a second fragment, through the real coordinator and the real
 * opt-out gate: the fragment cancels the run before it passes its point of no
 * return, and the restarted run reads "STOP\nok thanks", which is no keyword.
 * The contact's opt-out must still hold.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { statuses, configGate } = vi.hoisted(() => ({
  statuses: new Map<string, "opted_in" | "opted_out">(),
  configGate: { wait: null as Promise<void> | null },
}));

vi.mock("./contact-optouts.store.js", () => ({
  getOptoutStatus: async (_slug: string, type: string, id: string) => statuses.get(`${type}:${id}`) ?? "opted_in",
  setOptoutStatus: async (args: { channelType: string; channelId: string; status: "opted_in" | "opted_out" }) =>
    void statuses.set(`${args.channelType}:${args.channelId}`, args.status),
  forgetOptoutStatuses: () => undefined,
}));
vi.mock("../instances/config-resolver.js", () => ({
  // The first read is cold: the window in which the second fragment lands.
  resolveInstanceConfig: async () => {
    if (configGate.wait) await configGate.wait;
    return {
      optout: { enabled: true, stopKeywords: ["STOP"], resumeKeywords: ["START"], closingMessage: "Bye.", resumeMessage: null, injectPromptHint: true },
    };
  },
}));
vi.mock("../instances/resolve-instance-id.js", () => ({ resolveInstanceId: async () => "uuid-1" }));
vi.mock("../conversations/index.js", () => ({
  conversationStore: { ensureConversation: async () => ({ created: false }), appendMessages: async () => undefined },
}));
vi.mock("../audit/audit-logger.js", () => ({ createAuditLogger: () => ({ log: () => undefined }) }));
vi.mock("../conversations/live-updates.js", () => ({ notifyConversationChanged: () => undefined }));

import { runOptoutGate } from "./optout-gate.js";
import { MessageCoordinator } from "../channels/message-coordinator.js";
import type { IncomingMessage, TurnResult } from "../channels/types.js";
import { asInstanceSlug } from "../instances/identifiers.js";

const msg = (text: string): IncomingMessage => ({
  channelType: "whatsapp",
  channelId: "+390000000001",
  instanceId: asInstanceSlug("acme"),
  userName: "Alice",
  text,
  metadata: {},
});

/** The message handler's first step as in production: the gate, then the model. */
const handler = async (m: IncomingMessage, signal: AbortSignal): Promise<TurnResult> => {
  const gate = await runOptoutGate(m);
  if (signal.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  }
  if (!gate.proceed) return { outcome: { kind: "answered" }, text: gate.reply };
  return { outcome: { kind: "answered" }, text: "model reply" };
};

describe("STOP then a second fragment before the opt-out gate commits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    statuses.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    configGate.wait = null;
  });

  it("honors a standalone STOP merged before the first run", async () => {
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 60_000, maxRestarts: 3 }),
      handler, sendOutbound,
    });
    await c.onMessage(msg("hello"));
    await c.onMessage(msg("STOP"));
    await vi.runAllTimersAsync();
    expect(statuses.get("whatsapp:+390000000001")).toBe("opted_out");
    expect(sendOutbound).toHaveBeenCalledWith("acme", "whatsapp", "+390000000001", "Bye.");
  });

  it("keeps the contact opted out, and the restarted run stays silent", async () => {
    let releaseConfig!: () => void;
    configGate.wait = new Promise<void>((resolve) => (releaseConfig = resolve));
    const sendOutbound = vi.fn().mockResolvedValue(undefined);
    const c = new MessageCoordinator({
      resolveTimings: async () => ({ softDebounceMs: 2000, typingDelayMs: 60_000, maxRestarts: 3 }),
      handler,
      sendOutbound,
    });

    await c.onMessage(msg("STOP"));
    await vi.advanceTimersByTimeAsync(2000); // the run starts and waits on the cold config read
    await c.onMessage(msg("ok thanks")); // cancels it before its point of no return
    configGate.wait = null;
    releaseConfig();
    await vi.runAllTimersAsync();

    expect(statuses.get("whatsapp:+390000000001")).toBe("opted_out");
    expect(sendOutbound).not.toHaveBeenCalled();
  });
});
