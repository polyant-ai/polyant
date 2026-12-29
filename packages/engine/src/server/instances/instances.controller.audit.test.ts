// SPDX-License-Identifier: AGPL-3.0-or-later

// RBAC Stream 7: destructive agent mutations must leave a management-audit row
// carrying actor + target + action.

const {
  mockCreateInstance,
  mockDeleteInstance,
  mockSeedPrompts,
  mockSeedTools,
  mockSeedSkills,
  mockInvalidateCache,
  mockProviderConfigs,
  mockStopAll,
  mockAuditLog,
} = vi.hoisted(() => ({
  mockCreateInstance: vi.fn(),
  mockDeleteInstance: vi.fn(),
  mockSeedPrompts: vi.fn(),
  mockSeedTools: vi.fn(),
  mockSeedSkills: vi.fn(),
  mockInvalidateCache: vi.fn(),
  mockProviderConfigs: {
    openai: {
      tiers: { fast: "gpt-4o-mini", standard: "gpt-4o", heavy: "o1" },
      models: { "gpt-4o-mini": { input: 0.15, output: 0.6 } },
    },
  },
  mockStopAll: vi.fn(),
  mockAuditLog: vi.fn(),
}));

vi.mock("../../instances/store.js", () => ({
  listAllInstances: vi.fn(),
  findInstanceBySlug: vi.fn(),
  createInstanceWithDefaults: mockCreateInstance,
  updateInstance: vi.fn(),
  deleteInstance: mockDeleteInstance,
  // The create path resolves the owning organization before inserting; the
  // resolution rule itself is covered in instances/store.test.ts.
  resolvePrincipalOrgId: vi.fn(async (orgId?: string) => orgId ?? "org-default"),
}));
vi.mock("../../instances/prompts.store.js", () => ({ seedInstancePrompts: mockSeedPrompts }));
vi.mock("../../instances/instance-tools.store.js", () => ({ seedInstanceTools: mockSeedTools }));
vi.mock("../../instances/instance-skills.store.js", () => ({ seedInstanceSkills: mockSeedSkills }));
vi.mock("../../instances/config-resolver.js", () => ({
  invalidateInstanceConfigCache: mockInvalidateCache,
  resolveEffectiveModelSelection: (provider?: string, model?: string) => ({
    provider: provider ?? "openai",
    model: model ?? "gpt-4o",
  }),
}));
vi.mock("../../ai-gateway/config.js", () => ({ providerConfigs: mockProviderConfigs }));
vi.mock("../../channels/channel-manager.js", () => ({
  channelManager: { stopAllForInstance: mockStopAll, announceChange: vi.fn() },
}));
vi.mock("../../management-audit/management-audit-logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../management-audit/management-audit-logger.js")>();
  return {
    ...actual,
    createManagementAuditLogger: () => ({ log: mockAuditLog }),
  };
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { InstancesController } from "./instances.controller.js";
import { activityBus } from "../../activity-stream/activity-bus.js";
import { ManagementAuditAction } from "../../management-audit/management-audit-logger.js";

const actor = { userId: "u-1", email: "admin@example.com", principalType: "user" as const };
// The audit logger deliberately projects the principal to { userId, email } only.
const expectedActor = { userId: "u-1", email: "admin@example.com" };

describe("InstancesController management audit", () => {
  let controller: InstancesController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new InstancesController();
    mockCreateInstance.mockResolvedValue({ id: "uuid-1", slug: "new-one", name: "New", updatedAt: new Date() });
    mockDeleteInstance.mockResolvedValue(true);
    mockStopAll.mockResolvedValue(undefined);
  });

  it("audits agent.create with actor + target", async () => {
    await controller.create({ slug: "new-one", name: "New" }, actor);

    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ManagementAuditAction.AgentCreate,
        actor: expectedActor,
        targetType: "agent",
        targetId: "new-one",
      }),
    );
  });

  it("audits agent.delete with actor + target", async () => {
    await controller.remove("doomed", actor);

    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ManagementAuditAction.AgentDelete,
        actor: expectedActor,
        targetType: "agent",
        targetId: "doomed",
      }),
    );
  });

  it("drops the deleted agent's events from the activity replay", async () => {
    const event = (id: string, slug: string) =>
      ({ id, ts: "", persona: "agent" as const, text: id, instance: { id, slug, name: slug, icon: null } });
    activityBus.__clearBuffer();
    activityBus.emitEvent(event("gone", "doomed"));
    activityBus.emitEvent(event("kept", "other"));

    await controller.remove("doomed", actor);

    const replayed: string[] = [];
    activityBus.subscribe((e) => replayed.push(e.id))();
    expect(replayed).toEqual(["kept"]);
  });

  it("does not audit a delete that hits nothing (404)", async () => {
    mockDeleteInstance.mockResolvedValue(false);
    await expect(controller.remove("ghost", actor)).rejects.toThrow();
    expect(mockAuditLog).not.toHaveBeenCalled();
  });
});
