// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  getOptoutStatus,
  setOptoutStatus,
  readOptoutRow,
  setOptoutStatusIfUnchanged,
  resolveInstanceConfig,
  resolveInstanceId,
  ensureConversation,
  appendMessages,
  auditLog,
  forgetOptoutStatuses,
  transaction,
  notifyConversationChanged,
} = vi.hoisted(() => ({
  readOptoutRow: vi.fn(),
  setOptoutStatusIfUnchanged: vi.fn(),
  notifyConversationChanged: vi.fn(),
  forgetOptoutStatuses: vi.fn(),
  transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ tx: true })),
  getOptoutStatus: vi.fn(),
  setOptoutStatus: vi.fn(),
  resolveInstanceConfig: vi.fn(),
  resolveInstanceId: vi.fn(),
  ensureConversation: vi.fn(),
  appendMessages: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock("./contact-optouts.store.js", () => ({
  getOptoutStatus,
  setOptoutStatus,
  forgetOptoutStatuses,
  readOptoutRow,
  setOptoutStatusIfUnchanged,
}));
vi.mock("../database/client.js", () => ({ db: { transaction } }));
vi.mock("../conversations/live-updates.js", () => ({ notifyConversationChanged }));
vi.mock("../instances/config-resolver.js", () => ({ resolveInstanceConfig }));
vi.mock("../instances/resolve-instance-id.js", () => ({ resolveInstanceId }));
vi.mock("../conversations/index.js", () => ({ conversationStore: { ensureConversation, appendMessages } }));
vi.mock("../audit/audit-logger.js", () => ({ createAuditLogger: () => ({ log: auditLog }) }));

import { runOptoutGate } from "./optout-gate.js";
import type { IncomingMessage } from "../channels/types.js";
import { AuthorityLostError, type TurnAuthority, type TurnEffect } from "../channels/turn-authority.js";

const baseMsg = (text: string): IncomingMessage => ({
  channelType: "whatsapp",
  channelId: "+39111",
  instanceId: "acme" as never,
  userName: "Mario",
  text,
  metadata: {},
});

const enabledConfig = {
  optout: { enabled: true, stopKeywords: ["STOP"], resumeKeywords: ["START"], closingMessage: "Bye.", resumeMessage: "Hi again.", injectPromptHint: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  resolveInstanceConfig.mockResolvedValue(enabledConfig);
  resolveInstanceId.mockResolvedValue("uuid-1");
  ensureConversation.mockResolvedValue({ created: true });
  appendMessages.mockResolvedValue(undefined);
  // The row as read at decision time: the cached status, at version v1.
  readOptoutRow.mockImplementation(async () => ({ status: (await getOptoutStatus()) ?? "opted_in", version: "v1" }));
  setOptoutStatusIfUnchanged.mockResolvedValue(true);
});

describe("runOptoutGate", () => {
  it("proceeds for synthetic channels without touching the store", async () => {
    const res = await runOptoutGate({ ...baseMsg("STOP"), channelType: "room" as never });
    expect(res).toEqual({ proceed: true });
    expect(resolveInstanceConfig).not.toHaveBeenCalled();
  });

  it("proceeds for auto-task messages", async () => {
    const res = await runOptoutGate(baseMsg("### Task:\nGenerate a title"));
    expect(res).toEqual({ proceed: true });
  });

  it("proceeds when the feature is disabled", async () => {
    resolveInstanceConfig.mockResolvedValue({ optout: { ...enabledConfig.optout, enabled: false } });
    const res = await runOptoutGate(baseMsg("STOP"));
    expect(res).toEqual({ proceed: true });
  });

  it("records opt-out and returns the closing message on STOP", async () => {
    getOptoutStatus.mockResolvedValue("opted_in");
    const res = await runOptoutGate(baseMsg("STOP"));
    expect(setOptoutStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "opted_out", source: "user", channelId: "+39111" }));
    expect(res).toEqual({ proceed: false, reply: "Bye." });
    expect(appendMessages).toHaveBeenCalled(); // exchange persisted
  });

  it("returns silence (empty reply) for a normal message while opted out", async () => {
    getOptoutStatus.mockResolvedValue("opted_out");
    const res = await runOptoutGate(baseMsg("are you there?"));
    expect(res).toEqual({ proceed: false, reply: "" });
    expect(setOptoutStatus).not.toHaveBeenCalled();
    expect(appendMessages).not.toHaveBeenCalled(); // silenced messages are not persisted
  });

  it("clears opt-out and returns the resume message on START", async () => {
    getOptoutStatus.mockResolvedValue("opted_out");
    const res = await runOptoutGate(baseMsg("START"));
    expect(setOptoutStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "opted_in", source: "user" }));
    expect(res).toEqual({ proceed: false, reply: "Hi again." });
  });
});

describe("runOptoutGate under a turn authority", () => {
  const authority = (fence: boolean, refuse?: TurnEffect): TurnAuthority => ({
    signal: new AbortController().signal,
    valid: () => true,
    admit: vi.fn(async (effect: TurnEffect) => effect !== refuse),
    fence: vi.fn(async () => fence),
    deliver: (send) => send(async () => undefined),
    forCallee() { return this; },
    finish: async () => undefined,
  });

  beforeEach(() => getOptoutStatus.mockResolvedValue("opted_in"));

  it("writes the transition and the exchange in one transaction, fenced first", async () => {
    const order: string[] = [];
    const turn = authority(true);
    vi.mocked(turn.fence).mockImplementation(async (tx) => (order.push(`fence ${JSON.stringify(tx)}`), true));
    setOptoutStatus.mockImplementation(async (_args, tx) => void order.push(`status ${JSON.stringify(tx)}`));
    appendMessages.mockImplementation(async (_id, _rows, opts) => void order.push(`messages ${JSON.stringify(opts?.executor)}`));

    const res = await runOptoutGate({ ...baseMsg("STOP"), authority: turn });

    expect(res).toEqual({ proceed: false, reply: "Bye.", saved: true });
    expect(turn.admit).toHaveBeenCalledWith("reply-direct");
    // The fence gets the confirmation that is then sent, as saved.
    expect(turn.fence).toHaveBeenCalledWith({ tx: true }, { reply: "Bye." });
    expect(order).toEqual(['fence {"tx":true}', 'status {"tx":true}', 'messages {"tx":true}']);
  });

  it("passes the run's point of no return before it writes, and records only the transition in a run already cancelled", async () => {
    const order: string[] = [];
    const turn = authority(true);
    vi.mocked(turn.admit).mockImplementation(async () => (order.push("admit"), true));
    transaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
      order.push("transaction");
      return work({ tx: true });
    });

    await runOptoutGate({ ...baseMsg("STOP"), authority: turn, commitGate: () => (order.push("gate"), true) });
    expect(order).toEqual(["gate", "admit", "transaction"]);

    vi.clearAllMocks();
    const fenced = authority(true);
    const res = await runOptoutGate({ ...baseMsg("STOP"), authority: fenced, commitGate: () => false });
    expect(res).toEqual({ proceed: false, reply: "" });
    expect(appendMessages).not.toHaveBeenCalled();
    expect(setOptoutStatus).not.toHaveBeenCalled();
    // Only over the version it decided on, after the fence, in one transaction.
    expect(fenced.fence).toHaveBeenCalledWith({ tx: true }, { completes: false });
    expect(setOptoutStatusIfUnchanged).toHaveBeenCalledWith(
      expect.objectContaining({ status: "opted_out", source: "user" }),
      "v1",
      { tx: true },
    );
  });

  it("writes nothing for a cancelled run whose authority is lost", async () => {
    const res = await runOptoutGate({ ...baseMsg("STOP"), authority: authority(false), commitGate: () => false });

    expect(res).toEqual({ proceed: false, reply: "" });
    expect(setOptoutStatusIfUnchanged).not.toHaveBeenCalled();
    expect(setOptoutStatus).not.toHaveBeenCalled();
  });

  it("signals the conversation and drops the cached statuses only once the transaction committed", async () => {
    const order: string[] = [];
    transaction.mockImplementationOnce(async (work: (tx: unknown) => Promise<unknown>) => {
      const out = await work({ tx: true });
      order.push("commit");
      return out;
    });
    forgetOptoutStatuses.mockImplementation(() => void order.push("forget"));
    notifyConversationChanged.mockImplementation(() => void order.push("notify"));

    await runOptoutGate({ ...baseMsg("STOP"), authority: authority(true) });

    expect(order).toEqual(["commit", "forget", "notify"]);
  });

  it("changes nothing when the fence finds the authority lost", async () => {
    await expect(runOptoutGate({ ...baseMsg("STOP"), authority: authority(false) })).rejects.toBeInstanceOf(AuthorityLostError);

    expect(setOptoutStatus).not.toHaveBeenCalled();
    expect(appendMessages).not.toHaveBeenCalled();
  });

  it("does nothing when the confirmation is not admitted", async () => {
    await expect(
      runOptoutGate({ ...baseMsg("STOP"), authority: authority(true, "reply-direct") }),
    ).rejects.toBeInstanceOf(AuthorityLostError);

    expect(transaction).not.toHaveBeenCalled();
    expect(setOptoutStatus).not.toHaveBeenCalled();
  });
});
