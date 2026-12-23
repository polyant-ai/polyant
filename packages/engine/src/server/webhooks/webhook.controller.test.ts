// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

/* ── hoisted mocks ─────────────────────────────────────────────── */

const {
  mockFindByWebhookToken,
  mockListEnabledDefinitions,
  mockGetRoomByInstanceId,
  mockMatchEvent,
  mockInsertEvent,
  mockTriggerConversation,
  mockResolveInstanceSlug,
  mockWebhookLog,
  mockClaimWebhookDelivery,
  mockReleaseWebhookDelivery,
  mockResolveAgentActive,
} = vi.hoisted(() => ({
  mockResolveAgentActive: vi.fn(),
  mockClaimWebhookDelivery: vi.fn(),
  mockReleaseWebhookDelivery: vi.fn(),
  mockFindByWebhookToken: vi.fn(),
  mockListEnabledDefinitions: vi.fn(),
  mockGetRoomByInstanceId: vi.fn(),
  mockMatchEvent: vi.fn(),
  mockInsertEvent: vi.fn(),
  mockTriggerConversation: vi.fn(),
  mockResolveInstanceSlug: vi.fn(),
  mockWebhookLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../webhooks/webhook-sources.store.js", () => ({
  findByWebhookToken: mockFindByWebhookToken,
  listEnabledDefinitions: mockListEnabledDefinitions,
}));
vi.mock("../../room/room.store.js", () => ({ getRoomByInstanceId: mockGetRoomByInstanceId }));
// The controller reads the source's configuration and the Room through the
// configuration source. Its answers here are composed from the store mocks
// above, as the table source composes them from the tables: the source the
// token named last, its enabled definitions, the agent's Room.
vi.mock(import("../../instances/config-source/config-source.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  servingConfigRef: async () => ({ kind: "live" as const }),
  agentConfigSource: () =>
    ({
      eventSource: async () => {
        const found = await mockFindByWebhookToken.mock.results.at(-1)?.value;
        if (!found) return null;
        const { name, sourceType, enabled } = found.source;
        return { name, sourceType, enabled, definitions: enabled ? await mockListEnabledDefinitions(found.source.id) : [] };
      },
      room: async () => mockGetRoomByInstanceId("inst-1"),
    }) as never,
}));
vi.mock("../../webhooks/webhook-matcher.js", () => ({ matchEvent: mockMatchEvent }));
vi.mock("../../webhooks/webhook-backlog.store.js", () => ({
  insertEvent: mockInsertEvent,
}));
vi.mock("../../webhooks/webhook-deliveries.store.js", () => ({
  claimWebhookDelivery: mockClaimWebhookDelivery,
  releaseWebhookDelivery: mockReleaseWebhookDelivery,
}));
vi.mock("../../webhooks/webhook-engine.js", () => ({
  triggerConversation: mockTriggerConversation,
}));
vi.mock("../../instances/resolve-instance-id.js", () => ({
  resolveInstanceSlug: mockResolveInstanceSlug,
}));
vi.mock(import("../../instances/instance-meta.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveAgentActive: mockResolveAgentActive,
}));
vi.mock("../../utils/create-logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/create-logger.js")>()),
  createLogger: () => mockWebhookLog,
}));

/* ── import under test ─────────────────────────────────────────── */

import { WebhookController } from "./webhook.controller.js";

/* ── setup ──────────────────────────────────────────────────────── */

let controller: WebhookController;

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveAgentActive.mockResolvedValue(true);
  controller = new WebhookController();
});

/* ── tests ──────────────────────────────────────────────────────── */

describe("WebhookController", () => {
  describe("redelivered events", () => {
    const openSource = {
      source: { id: "src-1", name: "Open", enabled: true, config: {} },
      instanceId: "inst-1",
    };

    beforeEach(() => {
      mockFindByWebhookToken.mockResolvedValue(openSource);
      mockListEnabledDefinitions.mockResolvedValue([{ id: "def-1" }]);
      mockResolveInstanceSlug.mockResolvedValue("acme");
      mockMatchEvent.mockResolvedValue({ id: "def-1", name: "Lead", action: "conversation" });
      mockTriggerConversation.mockResolvedValue(undefined);
      const seen = new Set<string>();
      mockClaimWebhookDelivery.mockImplementation(async (sourceId: string, key: string) => {
        const id = `${sourceId}:${key}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      mockReleaseWebhookDelivery.mockImplementation(async (sourceId: string, key: string) => {
        seen.delete(`${sourceId}:${key}`);
      });
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("processes an event redelivered with the same Idempotency-Key once", async () => {
      expect(await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-42")).toEqual({ ok: true });
      expect(await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-42")).toEqual({ ok: true });
      await settle();

      expect(mockMatchEvent).toHaveBeenCalledTimes(1);
    });

    it("processes again a redelivered event that no definition matched the first time", async () => {
      // The operator fixes the definition and resends the same event from the sender.
      mockMatchEvent.mockResolvedValueOnce(null);
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-7");
      await settle();
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-7");
      await settle();

      expect(mockMatchEvent).toHaveBeenCalledTimes(2);
      expect(mockTriggerConversation).toHaveBeenCalledTimes(1);
    });

    it("processes again a redelivered event its source dropped while disabled", async () => {
      mockFindByWebhookToken.mockResolvedValueOnce({ ...openSource, source: { ...openSource.source, enabled: false } });
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-8");
      await settle();
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-8");
      await settle();

      expect(mockTriggerConversation).toHaveBeenCalledTimes(1);
    });

    it("drops the event of an inactive agent unprocessed, and processes its resend once the agent is active", async () => {
      mockResolveAgentActive.mockResolvedValueOnce(false);
      expect(await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-10")).toEqual({ ok: true });
      await settle();
      expect(mockTriggerConversation).not.toHaveBeenCalled();
      expect(mockInsertEvent).not.toHaveBeenCalled();

      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-10");
      await settle();

      expect(mockTriggerConversation).toHaveBeenCalledTimes(1);
    });

    it("processes two events with different keys", async () => {
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-1");
      await controller.receiveEvent("tok", { type: "lead" }, undefined, "evt-2");
      await settle();

      expect(mockMatchEvent).toHaveBeenCalledTimes(2);
    });

    it("processes every event that carries no key, as before", async () => {
      await controller.receiveEvent("tok", { type: "lead" });
      await controller.receiveEvent("tok", { type: "lead" });
      await settle();

      expect(mockMatchEvent).toHaveBeenCalledTimes(2);
      expect(mockClaimWebhookDelivery).not.toHaveBeenCalled();
    });

    it("does not spend the key of a request it refused", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Secured", enabled: true, config: { authKey: "k" } },
        instanceId: "inst-1",
      });

      await expect(controller.receiveEvent("tok", {}, "Bearer wrong", "evt-9")).rejects.toThrow();

      expect(mockClaimWebhookDelivery).not.toHaveBeenCalled();
    });
  });

  describe("receiveEvent", () => {
    it("should return { ok: true } for an unknown token without processing", async () => {
      mockFindByWebhookToken.mockResolvedValue(null);
      const result = await controller.receiveEvent("unknown-token", { type: "test" });
      expect(result).toEqual({ ok: true });
      expect(mockWebhookLog.warn).toHaveBeenCalledWith("Webhook", expect.stringContaining("unknown token"));
    });

    it("should reject payload exceeding max size", async () => {
      const bigPayload = { data: "x".repeat(70_000) };
      const result = await controller.receiveEvent("token", bigPayload);
      expect(result).toEqual({ ok: false, error: "payload too large" });
    });

    it("should process without an Authorization header when the source has no authKey", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Open", enabled: true, config: {} },
        instanceId: "inst-1",
      });
      mockListEnabledDefinitions.mockResolvedValue([]);
      const result = await controller.receiveEvent("valid-token", { type: "test" });
      expect(result).toEqual({ ok: true });
    });

    it("should accept a matching Bearer token when the source has an authKey", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Secured", enabled: true, config: { authKey: "s3cret-value" } },
        instanceId: "inst-1",
      });
      mockListEnabledDefinitions.mockResolvedValue([]);
      const result = await controller.receiveEvent("valid-token", { type: "test" }, "Bearer s3cret-value");
      expect(result).toEqual({ ok: true });
    });

    it("should reject a wrong Bearer token when the source has an authKey", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Secured", enabled: true, config: { authKey: "s3cret-value" } },
        instanceId: "inst-1",
      });
      await expect(
        controller.receiveEvent("valid-token", { type: "test" }, "Bearer wrong-value"),
      ).rejects.toThrow("Invalid webhook credentials");
    });

    it("should reject a missing Bearer token when the source has an authKey", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Secured", enabled: true, config: { authKey: "s3cret-value" } },
        instanceId: "inst-1",
      });
      await expect(
        controller.receiveEvent("valid-token", { type: "test" }),
      ).rejects.toThrow("Invalid webhook credentials");
    });

    it("should accept a case-insensitive 'bearer' scheme (RFC 7235)", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Secured", enabled: true, config: { authKey: "s3cret-value" } },
        instanceId: "inst-1",
      });
      mockListEnabledDefinitions.mockResolvedValue([]);
      const result = await controller.receiveEvent("valid-token", { type: "test" }, "bearer s3cret-value");
      expect(result).toEqual({ ok: true });
    });

    it("should fail closed (drop without processing) when the source config is unreadable", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "Broken", enabled: true, config: {} },
        instanceId: "inst-1",
        configReadable: false,
      });
      const result = await controller.receiveEvent("valid-token", { type: "test" }, "Bearer anything");
      expect(result).toEqual({ ok: true });
      expect(mockListEnabledDefinitions).not.toHaveBeenCalled();
    });
  });

  describe("processEvent pipeline", () => {
    // processEvent now receives the already-resolved source (the handler does
    // the token lookup + auth gate), so drive it with the mocked result.
    async function processEvent(_token: string, payload: Record<string, unknown>) {
      const result = await mockFindByWebhookToken();
      return (controller as any).processEvent(result, payload);
    }

    it("should drop event when source is disabled", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { name: "HubSpot", enabled: false },
        instanceId: "inst-1",
      });
      mockResolveInstanceSlug.mockResolvedValue("test-slug");
      await processEvent("valid-token", { type: "test" });
      expect(mockWebhookLog.info).toHaveBeenCalledWith("Webhook", expect.stringContaining("disabled"));
    });

    it("should drop event when no definitions are enabled", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "HubSpot", enabled: true },
        instanceId: "inst-1",
      });
      mockListEnabledDefinitions.mockResolvedValue([]);
      // The source is read under the agent's serving configuration, found by its slug.
      mockResolveInstanceSlug.mockResolvedValue("test-slug");
      await processEvent("valid-token", { type: "test" });
      expect(mockWebhookLog.info).toHaveBeenCalledWith("Webhook", expect.stringContaining("no definitions"));
    });

    it("should drop event when no definition matches", async () => {
      mockFindByWebhookToken.mockResolvedValue({
        source: { id: "src-1", name: "HubSpot", enabled: true },
        instanceId: "inst-1",
      });
      mockListEnabledDefinitions.mockResolvedValue([{ id: "def-1" }]);
      mockResolveInstanceSlug.mockResolvedValue("test-slug");
      mockMatchEvent.mockResolvedValue(null);

      await processEvent("valid-token", { type: "test" });
      expect(mockWebhookLog.info).toHaveBeenCalledWith("Webhook", expect.stringContaining("no match"));
    });

    describe("action: backlog (default)", () => {
      it("should insert event into backlog when Room is enabled", async () => {
        const matchedDef = { id: "def-1", name: "Order Created", action: "backlog" };
        const payload = { type: "order.created", orderId: 42 };

        mockFindByWebhookToken.mockResolvedValue({
          source: { id: "src-1", name: "HubSpot", enabled: true },
          instanceId: "inst-1",
        });
        mockListEnabledDefinitions.mockResolvedValue([matchedDef]);
        mockResolveInstanceSlug.mockResolvedValue("test-slug");
        mockMatchEvent.mockResolvedValue(matchedDef);
        mockGetRoomByInstanceId.mockResolvedValue({ enabled: true });
        mockInsertEvent.mockResolvedValue("evt-new");

        await processEvent("valid-token", payload);

        expect(mockInsertEvent).toHaveBeenCalledWith("inst-1", "def-1", payload);
        expect(mockTriggerConversation).not.toHaveBeenCalled();
      });

      it("should drop backlog event when Room is disabled", async () => {
        const matchedDef = { id: "def-1", name: "Order Created", action: "backlog" };
        mockFindByWebhookToken.mockResolvedValue({
          source: { id: "src-1", name: "HubSpot", enabled: true },
          instanceId: "inst-1",
        });
        mockListEnabledDefinitions.mockResolvedValue([matchedDef]);
        mockResolveInstanceSlug.mockResolvedValue("test-slug");
        mockMatchEvent.mockResolvedValue(matchedDef);
        mockGetRoomByInstanceId.mockResolvedValue(null);

        await processEvent("valid-token", { type: "test" });

        expect(mockInsertEvent).not.toHaveBeenCalled();
        expect(mockWebhookLog.info).toHaveBeenCalledWith("Webhook", expect.stringContaining("room disabled"));
      });
    });

    describe("action: conversation", () => {
      it("should trigger conversation when definition has action: conversation", async () => {
        const matchedDef = {
          id: "def-1",
          name: "New Deal",
          action: "conversation",
          contextPrompt: "Deal: {{payload}}",
          outboundChannel: "whatsapp",
          outboundTarget: "{{payload.phone}}",
        };
        const payload = { phone: "+39111111111", dealId: "123" };

        mockFindByWebhookToken.mockResolvedValue({
          source: { id: "src-1", name: "External System", enabled: true },
          instanceId: "inst-1",
        });
        mockListEnabledDefinitions.mockResolvedValue([matchedDef]);
        mockResolveInstanceSlug.mockResolvedValue("test-slug");
        mockMatchEvent.mockResolvedValue(matchedDef);
        mockTriggerConversation.mockResolvedValue(undefined);

        await processEvent("valid-token", payload);

        // The turn runs on the ref the source was read under.
        expect(mockTriggerConversation).toHaveBeenCalledWith("inst-1", "test-slug", matchedDef, payload, { kind: "live" });
        expect(mockInsertEvent).not.toHaveBeenCalled();
        expect(mockGetRoomByInstanceId).not.toHaveBeenCalled();
      });

      it("should trigger conversation in internal mode (no outboundChannel)", async () => {
        const matchedDef = {
          id: "def-internal",
          name: "Internal Action",
          action: "conversation",
          contextPrompt: "Run the internal task with payload {{payload}}",
          outboundChannel: null,
          outboundTarget: null,
        };
        const payload = { foo: "bar" };

        mockFindByWebhookToken.mockResolvedValue({
          source: { id: "src-1", name: "External System", enabled: true },
          instanceId: "inst-1",
        });
        mockListEnabledDefinitions.mockResolvedValue([matchedDef]);
        mockResolveInstanceSlug.mockResolvedValue("test-slug");
        mockMatchEvent.mockResolvedValue(matchedDef);
        mockTriggerConversation.mockResolvedValue(undefined);

        await processEvent("valid-token", payload);

        // The turn runs on the ref the source was read under.
        expect(mockTriggerConversation).toHaveBeenCalledWith("inst-1", "test-slug", matchedDef, payload, { kind: "live" });
        expect(mockInsertEvent).not.toHaveBeenCalled();
        expect(mockGetRoomByInstanceId).not.toHaveBeenCalled();
      });

      it("should not require Room to be enabled for conversation action", async () => {
        const matchedDef = {
          id: "def-1",
          name: "New Deal",
          action: "conversation",
          contextPrompt: "Deal context",
          outboundChannel: "whatsapp",
          outboundTarget: "+39111111111",
        };

        mockFindByWebhookToken.mockResolvedValue({
          source: { id: "src-1", name: "External System", enabled: true },
          instanceId: "inst-1",
        });
        mockListEnabledDefinitions.mockResolvedValue([matchedDef]);
        mockResolveInstanceSlug.mockResolvedValue("test-slug");
        mockMatchEvent.mockResolvedValue(matchedDef);
        mockTriggerConversation.mockResolvedValue(undefined);

        await processEvent("valid-token", { data: "test" });

        // Room should NOT be queried for conversation actions
        expect(mockGetRoomByInstanceId).not.toHaveBeenCalled();
        expect(mockTriggerConversation).toHaveBeenCalled();
      });
    });
  });
});
