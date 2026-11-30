// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";

const { mockCreate, mockUpdate, mockGetById, mockRunNow, mockListRuns } = vi.hoisted(() => ({
  mockListRuns: vi.fn(),
  mockCreate: vi.fn(),
  mockUpdate: vi.fn(),
  mockGetById: vi.fn(),
  mockRunNow: vi.fn(),
}));

vi.mock("../../scheduled-tasks/store.js", () => ({ create: mockCreate, update: mockUpdate, getById: mockGetById }));
vi.mock("../../scheduled-tasks/run-log.store.js", () => ({ listRuns: mockListRuns }));
vi.mock("../../scheduled-tasks/scheduler.service.js", () => ({ schedulerService: { runNow: mockRunNow } }));
vi.mock("./instance-helpers.js", () => ({
  findInstanceOrFail: vi.fn().mockResolvedValue({ id: "uuid-1", slug: "acme" }),
}));

import { InstanceScheduledTasksController } from "./instance-scheduled-tasks.controller.js";

const controller = new InstanceScheduledTasksController();
const savedTask = {
  id: "task-1",
  name: "digest",
  instanceId: "acme",
  schedule: { type: "interval", everyMs: 3_600_000 },
  enabled: true,
  keepHistory: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockCreate.mockResolvedValue(savedTask);
  mockUpdate.mockResolvedValue(savedTask);
  mockGetById.mockResolvedValue(savedTask);
});

describe("scheduled task schedules from the API", () => {
  it.each([0, -5, 59_999, 1.5])("refuses to create an interval of %s ms and stores nothing", async (everyMs) => {
    await expect(
      controller.create("acme", { name: "digest", prompt: "go", schedule: { type: "interval", everyMs } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([0, -5])("refuses to change a schedule to an interval of %s ms", async (everyMs) => {
    await expect(
      controller.update("acme", "task-1", { schedule: { type: "interval", everyMs } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("names the field at fault", async () => {
    await expect(
      controller.create("acme", { name: "digest", prompt: "go", schedule: { type: "interval", everyMs: 0 } }),
    ).rejects.toThrow("schedule.everyMs");
  });

  it("stores a valid interval with only the fields of its type", async () => {
    const schedule = { type: "interval", everyMs: 3_600_000, note: "dropped" } as never;
    await controller.create("acme", { name: "digest", prompt: "go", schedule });
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ schedule: { type: "interval", everyMs: 3_600_000 } }),
    );
  });

  it("leaves the schedule alone when an update does not send one", async () => {
    await controller.update("acme", "task-1", { name: "renamed" });
    expect(mockUpdate).toHaveBeenCalledWith("task-1", expect.objectContaining({ name: "renamed", schedule: undefined }));
  });
});

describe("Run Now", () => {
  it("answers once the run is claimed", async () => {
    mockRunNow.mockResolvedValue("started");
    await expect(controller.runNow("acme", "task-1")).resolves.toEqual({ message: 'Task "digest" execution started.' });
  });

  it.each(["running", "inactive", "stopping", "expired"])("answers 409 when the claim is refused (%s)", async (status) => {
    mockRunNow.mockResolvedValue(status);
    await expect(controller.runNow("acme", "task-1")).rejects.toBeInstanceOf(ConflictException);
  });

  it("answers 409 telling to enable a disabled task, which would deliver nothing", async () => {
    mockRunNow.mockResolvedValue("disabled");
    const refusal = await controller.runNow("acme", "task-1").catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as Error).message).toContain("enable the task to run it");
  });

  it("answers 404 when the task is gone by the claim", async () => {
    mockRunNow.mockResolvedValue("not_found");
    await expect(controller.runNow("acme", "task-1")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("the run log", () => {
  it("filters on interrupted runs, and answers each run's note and message outcome", async () => {
    mockListRuns.mockResolvedValue({
      runs: [{
        id: "run-1", taskId: "task-1", taskName: "digest", status: "success", triggerType: "scheduled",
        startedAt: null, completedAt: null, durationMs: 1, output: "hi", error: null, toolCalls: [], tokenUsage: {},
        conversationId: "c", outcomeNote: "finalized from its saved turn", deliveryState: "recorded", deliveryNote: null,
      }],
      total: 1,
    });

    const answer = await controller.listRuns("acme", undefined, "interrupted");

    expect(mockListRuns).toHaveBeenCalledWith("acme", expect.objectContaining({ status: "interrupted" }));
    expect(answer.runs[0]).toMatchObject({ outcomeNote: "finalized from its saved turn", deliveryState: "recorded" });
  });
});
