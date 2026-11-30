// SPDX-License-Identifier: AGPL-3.0-or-later

/** mark_events_completed acts only for the Room cycle that holds the Room's lease. */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockMarkEventsCompleted } = vi.hoisted(() => ({ mockMarkEventsCompleted: vi.fn() }));

vi.mock("../../webhooks/webhook-backlog.store.js", () => ({ markEventsCompleted: mockMarkEventsCompleted }));
vi.mock("../../instances/resolve-instance-id.js", () => ({ resolveInstanceId: vi.fn(async () => "inst-1") }));

const { default: tool } = await import("./room-mark-completed.tool.js");
const { runInRoomCycle, LOST_ROOM_CYCLE } = await import("../../room/room-cycle-scope.js");
const { asInstanceUuid } = await import("../../instances/identifiers.js");

const run = () => tool.execute({ eventIds: ["evt-1"], notes: null } as never, { instanceId: "room-slug" } as never);
const cycle = (signal: AbortSignal) => ({ instanceId: asInstanceUuid("inst-1"), owner: "owner-1", signal });

describe("mark_events_completed", () => {
  beforeEach(() => mockMarkEventsCompleted.mockReset().mockResolvedValue(undefined));

  it("completes the events in the name of the cycle's lease owner", async () => {
    const result = await runInRoomCycle(cycle(new AbortController().signal), run);

    expect(result).toEqual({ success: true, completedCount: 1 });
    expect(mockMarkEventsCompleted).toHaveBeenCalledWith(["evt-1"], undefined, "inst-1", "owner-1");
  });

  it("completes nothing once the cycle's lease was lost", async () => {
    const lost = new AbortController();
    lost.abort();

    const result = await runInRoomCycle(cycle(lost.signal), run);

    expect(result).toEqual({ error: LOST_ROOM_CYCLE });
    expect(mockMarkEventsCompleted).not.toHaveBeenCalled();
  });

  it("completes nothing outside a Room cycle", async () => {
    const result = await run();

    expect(result).toHaveProperty("error");
    expect(mockMarkEventsCompleted).not.toHaveBeenCalled();
  });
});
