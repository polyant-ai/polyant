// SPDX-License-Identifier: AGPL-3.0-or-later

/** send_message_to_human sends nothing once its Room cycle's lease is lost, up to the adapter call. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSendOutbound, adapterCalls, leaseHeld } = vi.hoisted(() => ({
  mockSendOutbound: vi.fn(),
  adapterCalls: [] as string[],
  /** What the database says of the cycle's lease. */
  leaseHeld: vi.fn(async () => true),
}));

vi.mock("../../room/room-lease-check.js", () => ({ roomLeaseHeld: leaseHeld }));

vi.mock("../../channels/channel-manager.js", () => ({ channelManager: { sendOutbound: mockSendOutbound } }));
vi.mock("../../instances/resolve-instance-id.js", () => ({ resolveInstanceId: vi.fn(async () => "inst-1") }));
vi.mock("../../room/room.store.js", () => ({
  getRoomByInstanceId: vi.fn(async () => ({ outboundChannel: "slack", outboundTarget: "#ops" })),
}));

const { default: tool } = await import("./room-send-message.tool.js");
const { runInRoomCycle, LOST_ROOM_CYCLE } = await import("../../room/room-cycle-scope.js");
const { asInstanceUuid } = await import("../../instances/identifiers.js");

const run = () => tool.execute({ message: "hello" } as never, { instanceId: "room-slug" } as never);

describe("send_message_to_human", () => {
  beforeEach(() => {
    adapterCalls.length = 0;
    mockSendOutbound.mockReset();
    leaseHeld.mockReset().mockResolvedValue(true);
  });

  it("sends no chunk once the database gave the Room to another cycle, though the local signal is still live", async () => {
    mockSendOutbound.mockImplementation(
      async (_slug: string, _ch: string, _to: string, text: string, opts?: { beforeSend?: () => Promise<void>; attempt?: (c: unknown) => Promise<void> }) => {
        await opts?.beforeSend?.();
        await opts?.attempt?.({ index: 0 });
        adapterCalls.push(`${text}#1`);
        leaseHeld.mockResolvedValue(false); // taken in Postgres; the renewal has not noticed yet
        await opts?.attempt?.({ index: 1 });
        adapterCalls.push(`${text}#2`);
      },
    );

    const result = await runInRoomCycle(
      { instanceId: asInstanceUuid("inst-1"), owner: "o", signal: new AbortController().signal },
      run,
    );

    expect(result).toEqual({ error: LOST_ROOM_CYCLE });
    expect(adapterCalls).toEqual(["hello#1"]);
  });

  it("does not reach the adapter when the lease is lost during the opt-out check", async () => {
    const lease = new AbortController();
    mockSendOutbound.mockImplementation(
      async (_slug: string, _ch: string, _to: string, text: string, opts?: { beforeSend?: () => Promise<void> }) => {
        lease.abort(new Error("lease lost")); // while the channel manager looks the contact up
        await opts?.beforeSend?.();
        adapterCalls.push(text);
      },
    );

    const result = await runInRoomCycle({ instanceId: asInstanceUuid("inst-1"), owner: "o", signal: lease.signal }, run);

    expect(result).toEqual({ error: LOST_ROOM_CYCLE });
    expect(adapterCalls).toEqual([]);
  });

  it("sends no chunk after the lease is lost mid-message", async () => {
    const lease = new AbortController();
    mockSendOutbound.mockImplementation(
      async (_slug: string, _ch: string, _to: string, text: string, opts?: { beforeSend?: () => Promise<void>; attempt?: (c: unknown) => Promise<void> }) => {
        await opts?.beforeSend?.();
        await opts?.attempt?.({ index: 0 });
        adapterCalls.push(`${text}#1`);
        lease.abort(new Error("lease lost"));
        await opts?.attempt?.({ index: 1 });
        adapterCalls.push(`${text}#2`);
      },
    );

    const result = await runInRoomCycle({ instanceId: asInstanceUuid("inst-1"), owner: "o", signal: lease.signal }, run);

    expect(result).toEqual({ error: LOST_ROOM_CYCLE });
    expect(adapterCalls).toEqual(["hello#1"]);
  });

  it("sends while the lease is held", async () => {
    mockSendOutbound.mockImplementation(
      async (_slug: string, _ch: string, _to: string, text: string, opts?: { beforeSend?: () => Promise<void> }) => {
        await opts?.beforeSend?.();
        adapterCalls.push(text);
      },
    );

    const result = await runInRoomCycle(
      { instanceId: asInstanceUuid("inst-1"), owner: "o", signal: new AbortController().signal },
      run,
    );

    expect(result).toMatchObject({ success: true });
    expect(adapterCalls).toEqual(["hello"]);
  });
});
