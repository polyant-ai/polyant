// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Every entry point outside the turn asks the configuration source which ref
 * serves the agent's external traffic, reads its own configuration under it,
 * and starts its turn on that same ref.
 *
 * A fake source serves a version ref the table source would refuse, so an
 * entry point that read around it, or started its turn on another ref, would
 * fail or be seen here. The turn itself reading everything under the ref it
 * was handed is config-source.turn.integration.test.ts; the direct turns (Room,
 * webhook) stop at `runDirectTurn`, which records the ref it was given.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const directTurns = vi.hoisted(() => [] as unknown[]);
vi.mock("../../agents/direct-turn.js", () => ({
  runDirectTurn: vi.fn(async (input: { configRef?: unknown }) => {
    directTurns.push(input.configRef);
    return undefined;
  }),
  persistDirectReply: vi.fn(),
  postProcessDirectTurn: vi.fn(),
  recordDirectTurnTrace: vi.fn(),
}));
// The matcher asks a model; here the first served definition matches.
vi.mock("../../webhooks/webhook-matcher.js", () => ({
  matchEvent: async (_payload: unknown, definitions: unknown[]) => definitions[0] ?? null,
}));

import { NotFoundException } from "@nestjs/common";
import { defaultServerCallContextBuilder } from "@a2a-js/sdk/server";
import { Role, type Part } from "@a2a-js/sdk";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { drainBackgroundTurns } from "../../channels/background-turns.js";
import { ChannelManager } from "../../channels/channel-manager.js";
import { ANSWERED, type IncomingMessage, type OutgoingMessage, type TurnResult } from "../../channels/types.js";
import { requireLiveAdapter } from "../../server/channels/live-adapter.js";
import { WebhookController } from "../../server/webhooks/webhook.controller.js";
import { createDefinition, createEventSource, type EventDefinition } from "../../webhooks/webhook-sources.store.js";
import { roomScheduler } from "../../room/room-scheduler.js";
import { insertEvent } from "../../webhooks/webhook-backlog.store.js";
import { schedulerService as scheduler } from "../../scheduled-tasks/scheduler.service.js";
import * as tasks from "../../scheduled-tasks/store.js";
import { A2aHandlerRegistry } from "../../server/a2a/a2a-handler.registry.js";
import { A2aController } from "../../server/a2a/a2a.controller.js";
import { buildMcpTools, startMcpConnections } from "../../agents/tools/mcp/mcp-tools.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../identifiers.js";
import { createInstanceWithDefaults } from "../store.js";
import { setAgentConfigSource, LIVE_CONFIG, type AgentConfigSource, type ConfigRef } from "./config-source.js";
import { tableConfigSource } from "./table-config-source.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-entry-points";
const AGENT = asInstanceSlug(`${MARKER}-agent`);
const VERSION: ConfigRef = { kind: "version", id: "v-serving" };

const calls: Array<{ method: string; ref: ConfigRef }> = [];
let agentId: InstanceUuid;
let sourceId: string;
let definition: EventDefinition;
/** What the fake serves for the agent's event source and channel: the draft-only case answers null. */
let serves = { eventSource: true, channel: true };

const record = (method: string, ref: ConfigRef) => calls.push({ method, ref });

/** Serves `VERSION` for external traffic and answers every entry-point read from fixed data. */
const fakeSource: AgentConfigSource = {
  ...tableConfigSource,
  async servingRef() {
    record("servingRef", VERSION);
    return VERSION;
  },
  async turnRef(_agent, requested) {
    record("turnRef", requested);
    return requested;
  },
  async config(agent, ref) {
    record("config", ref);
    return { ...(await tableConfigSource.config(agent, LIVE_CONFIG)), a2aEnabled: true, authEnabled: true };
  },
  async channel(_agent, type, ref) {
    record("channel", ref);
    return serves.channel ? { channelType: type, enabled: true, config: {} } : null;
  },
  async enabledChannels(_agent, ref) {
    record("enabledChannels", ref);
    return [];
  },
  async mcpServers(_agent, ref) {
    record("mcpServers", ref);
    return [];
  },
  async eventSource(_agent, _sourceId, ref) {
    record("eventSource", ref);
    return serves.eventSource ? { name: "served", sourceType: "generic", enabled: true, definitions: [definition] } : null;
  },
  async eventDefinitions(_agent, ids, ref) {
    record("eventDefinitions", ref);
    return ids.map((id) => ({ id, name: "served", interpretationPrompt: "Interpret it.", sourceType: "generic" }));
  },
  async room(_agent, ref) {
    record("room", ref);
    return { enabled: true, prompt: "SERVED-ROOM", outboundChannel: null, outboundTarget: null };
  },
  async scheduledTask(_agent, claimed, ref) {
    record("scheduledTask", ref);
    return { name: claimed.name, prompt: "SERVED-TASK-PROMPT", keepHistory: false, outboundChannel: null, outboundTarget: null };
  },
};

/** The refs each method was asked under, by method. */
function askedUnder(method: string): ConfigRef[] {
  return calls.filter((c) => c.method === method).map((c) => c.ref);
}

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_task_runs WHERE instance_id = ${AGENT}`;
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id = ${AGENT}`;
  await queryClient`DELETE FROM a2a_tasks WHERE instance_slug = ${AGENT}`.catch(() => undefined);
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${"%" + MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("entry points read their configuration under the serving ref (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'entry points', false) RETURNING id`;
    await queryClient`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'entry points', false)`;
    const agent = await createInstanceWithDefaults({
      slug: AGENT, name: "entry points", provider: "openai", model: "gpt-4o-mini", orgId, workspaceSlug: MARKER,
    });
    agentId = asInstanceUuid(agent.id);
    ({ id: sourceId } = await createEventSource(agentId, { name: "table", sourceType: "generic", config: {} }));
    const { id: definitionId } = await createDefinition(sourceId, agentId, {
      name: "table", matchingPrompt: "any", interpretationPrompt: "Interpret it.", action: "conversation", contextPrompt: "Act on it.",
    });
    definition = {
      id: definitionId, eventSourceId: sourceId, name: "served", matchingPrompt: "any", interpretationPrompt: "Interpret it.",
      action: "conversation", contextPrompt: "Act on it.", outboundChannel: null, outboundTarget: null, enabled: true,
    };
    setAgentConfigSource(fakeSource);
  });

  beforeEach(() => {
    calls.length = 0;
    directTurns.length = 0;
    serves = { eventSource: true, channel: true };
  });

  afterAll(async () => {
    setAgentConfigSource(tableConfigSource);
    await drainBackgroundTurns(10_000);
    await teardown();
  });

  it("channel inbound: the adapter start and the webhook gate read the channel under it, and the turn runs on it", async () => {
    const manager = new ChannelManager();
    const handled: IncomingMessage[] = [];
    manager.setMessageHandler(async (msg): Promise<TurnResult> => {
      handled.push(msg);
      return { text: "", outcome: ANSWERED };
    });

    await manager.startAllForInstance(AGENT);
    expect(askedUnder("enabledChannels")).toEqual([VERSION]);

    // The live-adapter gate reads the channel under the serving ref. No adapter
    // runs here, so the gate reloads the enabled channel once, reading it again
    // under the same ref, before it refuses.
    await expect(requireLiveAdapter(AGENT, "slack", { message: "unavailable" })).rejects.toThrow(NotFoundException);
    expect(askedUnder("channel")).toEqual([VERSION, VERSION]);

    const ingress = (manager as unknown as { wrapHandler(): (msg: IncomingMessage) => Promise<OutgoingMessage> }).wrapHandler();
    await ingress({ channelType: "slack", channelId: `${MARKER}-user`, instanceId: AGENT, text: "hi", metadata: {} });
    expect(handled).toHaveLength(1);
    expect(handled[0]!.configRef).toEqual(VERSION);
  });

  it("channel inbound: a channel the serving configuration lacks answers 404, as a disabled one", async () => {
    serves.channel = false;
    const reasons: string[] = [];
    await expect(
      requireLiveAdapter(AGENT, "telegram", { message: "unavailable", log: (reason) => reasons.push(reason) }),
    ).rejects.toThrow(NotFoundException);
    expect(reasons).toEqual(["channel not configured or disabled"]);
  });

  it("webhook: the source and its definitions are read under it, and the triggered turn runs on it", async () => {
    const token = (await queryClient<{ webhook_token: string }[]>`SELECT webhook_token FROM event_sources WHERE id = ${sourceId}`)[0]!.webhook_token;
    expect(await new WebhookController().receiveEvent(token, { type: "lead" })).toEqual({ ok: true });
    await drainBackgroundTurns(10_000);

    expect(askedUnder("servingRef")).toHaveLength(1);
    expect(askedUnder("eventSource")).toEqual([VERSION]);
    expect(askedUnder("turnRef")).toEqual([VERSION]);
    expect(directTurns).toEqual([VERSION]);
  });

  it("webhook: a source the serving configuration lacks is dropped as a disabled one", async () => {
    serves.eventSource = false;
    const token = (await queryClient<{ webhook_token: string }[]>`SELECT webhook_token FROM event_sources WHERE id = ${sourceId}`)[0]!.webhook_token;
    expect(await new WebhookController().receiveEvent(token, { type: "lead" })).toEqual({ ok: true });
    await drainBackgroundTurns(10_000);

    expect(askedUnder("eventSource")).toEqual([VERSION]);
    expect(askedUnder("turnRef")).toEqual([]);
    expect(directTurns).toEqual([]);
  });

  it("room: the tick reads the Room and the event definitions under it, and the cycle's turn runs on it", async () => {
    expect(await insertEvent(agentId, definition.id, { type: "lead" })).toBeTruthy();
    await (roomScheduler as unknown as { processRoom(room: { instanceId: InstanceUuid }): Promise<void> }).processRoom({ instanceId: agentId });

    expect(askedUnder("room")).toEqual([VERSION]);
    expect(askedUnder("eventDefinitions")).toEqual([VERSION]);
    expect(askedUnder("turnRef")).toEqual([VERSION]);
    expect(directTurns).toEqual([VERSION]);
  });

  it("scheduled task: claimed from the table, run as the serving configuration has it, on that ref", async () => {
    const task = await tasks.create({
      instanceId: AGENT, name: `${MARKER}-task`, prompt: "table prompt", schedule: { type: "interval", everyMs: 3_600_000 },
    });
    const handled: IncomingMessage[] = [];
    scheduler.initialize(async (msg) => {
      handled.push(msg);
      return { text: "", outcome: ANSWERED };
    });

    expect(await scheduler.runNow(task)).toBe("started");
    await drainBackgroundTurns(10_000);

    expect(askedUnder("scheduledTask")).toEqual([VERSION]);
    expect(handled).toHaveLength(1);
    expect(handled[0]!.text).toBe("SERVED-TASK-PROMPT");
    expect(handled[0]!.configRef).toEqual(VERSION);
  });

  it("A2A: the gate and the card read the settings under it, and the task's turn runs on it", async () => {
    const { configRef } = await (new A2aController(new A2aHandlerRegistry()) as unknown as {
      assertEnabled(slug: string): Promise<{ configRef: ConfigRef }>;
    }).assertEnabled(AGENT);
    expect(configRef).toEqual(VERSION);

    const handled: IncomingMessage[] = [];
    const registry = new A2aHandlerRegistry();
    registry.setStreamMessageHandler((async (msg: IncomingMessage) => {
      handled.push(msg);
      return {
        textStream: (async function* () {})(),
        fullStream: (async function* () {})(),
        completed: Promise.resolve({ text: "done" }),
      };
    }) as never);
    const handler = await registry.getHandler(AGENT, configRef);
    // The card advertises the key because the served settings have auth on.
    expect(Object.keys((await handler.getAgentCard()).securitySchemes)).toEqual(["bearer"]);

    const context = defaultServerCallContextBuilder({ extensions: undefined, user: undefined, headers: {} });
    const textPart: Part = { content: { $case: "text", value: "hi" }, metadata: undefined, filename: "", mediaType: "text/plain" };
    const events = handler.sendMessageStream(
      {
        tenant: "",
        message: { messageId: "m1", contextId: "", taskId: "", role: Role.ROLE_USER, parts: [textPart], metadata: undefined, extensions: [], referenceTaskIds: [] },
        configuration: undefined,
        metadata: undefined,
      },
      context,
    );
    // Run the task to its end.
    let next = await events.next();
    while (!next.done) next = await events.next();

    expect(askedUnder("config").every((ref) => ref === VERSION)).toBe(true);
    expect(handled).toHaveLength(1);
    expect(handled[0]!.configRef).toEqual(VERSION);
  });

  it("MCP: a turn lists its servers under its own ref", async () => {
    expect(await startMcpConnections({ instanceSlug: AGENT, allowOAuth: true, configRef: VERSION })).toEqual([]);
    await buildMcpTools({ instanceSlug: AGENT, instanceUuid: agentId, allowOAuth: false, configRef: VERSION });
    expect(askedUnder("mcpServers")).toEqual([VERSION, VERSION]);
  });
});
