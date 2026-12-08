// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A turn reads its agent's configuration from the registered source, every
 * read of it, under the one ref the turn pinned when it started.
 *
 * A fake source answers a version ref the table source would refuse, so a read
 * that went around it would fail the turn or miss the fake's content. The turn
 * is driven as the channel handler drives it (pin the ref, gate, context, model,
 * post); the model calls `readSkill` twice, once with a skill-variable
 * placeholder, so the reads made inside tool runs are covered too.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ prompts: [] as string[], step: 0 }));

vi.mock("@ai-sdk/openai", async () => {
  const { MockLanguageModelV4 } = await import("ai/test");
  const usage = {
    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 4, text: 4, reasoning: 0 },
  };
  const model = () =>
    new MockLanguageModelV4({
      doGenerate: async (options) => {
        seen.prompts.push(JSON.stringify(options.prompt));
        seen.step += 1;
        if (seen.step === 1) {
          return {
            content: [{ type: "tool-call", toolCallId: "call-1", toolName: "readSkill", input: JSON.stringify({ name: "fake-skill" }) }],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage,
            warnings: [],
          };
        }
        if (seen.step === 2) {
          return {
            content: [
              { type: "tool-call", toolCallId: "call-2", toolName: "readSkill", input: JSON.stringify({ name: "{{skill_env.fake-skill.TOKEN}}" }) },
            ],
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage,
            warnings: [],
          };
        }
        return { content: [{ type: "text", text: "Done." }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      },
    });
  const factory = Object.assign(() => model(), { responses: () => model(), chat: () => model() });
  return { createOpenAI: () => factory };
});
vi.mock("../../utils/title-generator.js", () => ({ generateConversationTitle: async () => undefined }));

import { drainBackgroundTurns } from "../../channels/background-turns.js";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { asInstanceSlug } from "../identifiers.js";
import { createInstanceWithDefaults } from "../store.js";
import { setSecret } from "../secrets.store.js";
import { runOptoutGate } from "../../optout/optout-gate.js";
import { runPipelinePost, runPipelinePre } from "../../pipeline.js";
import { supervise } from "../../agents/supervisor/index.js";
import { _registerToolForTests, _resetRegistryForTests } from "../../agents/tools/registry.js";
import readSkillTool from "../../agents/tools/read-skill.tool.js";
import type { IncomingMessage } from "../../channels/types.js";
import {
  LIVE_CONFIG,
  setAgentConfigSource,
  turnConfigRef,
  type AgentConfigSource,
  type ConfigRef,
} from "./config-source.js";
import { tableConfigSource } from "./table-config-source.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-config-source";
const AGENT = asInstanceSlug(`${MARKER}-agent`);
const VERSION: ConfigRef = { kind: "version", id: "v-fake" };

const calls: Array<{ method: string; ref: ConfigRef }> = [];

/** Answers every read from fixed data and records the ref each was asked under. */
const fakeSource: AgentConfigSource = {
  async turnRef(_agent, requested) {
    calls.push({ method: "turnRef", ref: requested });
    return requested;
  },
  async config(agent, ref) {
    calls.push({ method: "config", ref });
    // The agent's real provider and key, so the turn reaches the mocked model.
    return tableConfigSource.config(agent, LIVE_CONFIG);
  },
  async prompts(_agent, ref) {
    calls.push({ method: "prompts", ref });
    return [
      { sectionKey: "01-identity", title: "Identity", content: "FAKE-IDENTITY-FROM-VERSION" },
      { sectionKey: "05-skills", title: "Skills", content: "{{skillsList}}" },
    ];
  },
  async skills(_agent, ref) {
    calls.push({ method: "skills", ref });
    return [
      {
        slug: "fake-skill",
        name: "Fake",
        description: "FAKE-SKILL-DESCRIPTION",
        content: "FAKE-SKILL-BODY",
        metadata: { requiredEnv: [{ name: "TOKEN" }] },
        autoLoad: false,
      },
    ];
  },
  async pinnedSkill(_agent, skillSlug, ref) {
    calls.push({ method: "pinnedSkill", ref });
    return skillSlug === "fake-skill" ? { content: "FAKE-SKILL-BODY", version: "9.9.9" } : null;
  },
  async servedSkillSlugs(_agent, slugs, ref) {
    calls.push({ method: "servedSkillSlugs", ref });
    return new Set(slugs.filter((s) => s === "fake-skill"));
  },
  async toolNames(_agent, ref) {
    calls.push({ method: "toolNames", ref });
    return new Set(["readSkill"]);
  },
  async hooks(_agent, _event, ref) {
    calls.push({ method: "hooks", ref });
    return [];
  },
  async skillEnvSatisfied(_agent, checks, ref) {
    calls.push({ method: "skillEnvSatisfied", ref });
    return new Map(checks.map((c) => [c.skillSlug, true]));
  },
  async skillEnv(_agent, _skillSlug, ref) {
    calls.push({ method: "skillEnv", ref });
    return [{ key: "TOKEN", value: "resolved-token", sensitive: true }];
  },
  async mcpServers(_agent, ref) {
    calls.push({ method: "mcpServers", ref });
    return [];
  },
  // Entry-point reads this turn does not make (they are covered in
  // config-source.entry-points.integration.test.ts): the live answers.
  servingRef: (agent) => tableConfigSource.servingRef(agent),
  channel: (agent, type) => tableConfigSource.channel(agent, type, LIVE_CONFIG),
  enabledChannels: (agent) => tableConfigSource.enabledChannels(agent, LIVE_CONFIG),
  webChannelEnabled: (agent) => tableConfigSource.webChannelEnabled(agent, LIVE_CONFIG),
  eventSource: (agent, id) => tableConfigSource.eventSource(agent, id, LIVE_CONFIG),
  eventDefinitions: (agent, ids) => tableConfigSource.eventDefinitions(agent, ids, LIVE_CONFIG),
  room: (agent) => tableConfigSource.room(agent, LIVE_CONFIG),
  scheduledTask: (agent, claimed) => tableConfigSource.scheduledTask(agent, claimed, LIVE_CONFIG),
};

/** One buffered web turn as the channel handler runs it: pin the ref, gate, context, model, post. */
async function turn(text: string, configRef: ConfigRef): Promise<string> {
  const asked: IncomingMessage = { channelType: "web", channelId: `${MARKER}-user`, instanceId: AGENT, text, metadata: {}, configRef };
  const msg = { ...asked, configRef: await turnConfigRef(asked.instanceId, asked.configRef) };
  await runOptoutGate(msg);
  const pre = await runPipelinePre(msg);
  const { ctx } = pre;
  const result = await supervise({
    message: pre.messageText,
    conversationHistory: ctx.history,
    instanceId: ctx.instanceId,
    conversationId: ctx.conversationId,
    provider: ctx.instanceConfig.provider,
    model: ctx.instanceConfig.model,
    apiKeys: ctx.instanceConfig.apiKeys,
    secrets: ctx.instanceConfig.secrets,
    memoryEnabled: ctx.instanceConfig.memoryEnabled,
    knowledgeEnabled: ctx.instanceConfig.knowledgeEnabled,
    stateBuffer: ctx.stateBuffer,
    channelIdentity: ctx.channelIdentity,
    allowOAuth: true,
    mcpServers: pre.mcpServers,
    configRef: ctx.configRef,
  });
  const { finalText } = await runPipelinePost({
    ctx,
    contextPrepMs: pre.contextPrepMs,
    messageText: pre.messageText,
    channel: "web",
    resultText: result.text,
    steps: result.steps,
    usage: { promptTokens: 0, completionTokens: 0 },
    model: result.model,
    provider: result.provider,
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
  });
  await drainBackgroundTurns(10_000);
  return finalText;
}

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${"%" + MARKER + "%"}`;
  await queryClient`DELETE FROM conversation_state WHERE scope_key LIKE ${"%" + MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("agent configuration source in a turn (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'config source', false) RETURNING id`;
    await queryClient`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, 'config source', false)`;
    const agent = await createInstanceWithDefaults({
      slug: AGENT, name: "config source", provider: "openai", model: "gpt-4o-mini", orgId, workspaceSlug: MARKER,
    });
    await setSecret(agent.id, "openai_api_key", "sk-test");
    _resetRegistryForTests();
    _registerToolForTests(readSkillTool);
  });

  afterAll(async () => {
    setAgentConfigSource(tableConfigSource);
    _resetRegistryForTests();
    await teardown();
  });

  it("the table source refuses a version ref", async () => {
    await expect(tableConfigSource.prompts(asInstanceSlug("x") as never, VERSION)).rejects.toThrow(/v-fake/);
    await expect(turnConfigRef(AGENT, VERSION)).rejects.toThrow(/only the live agent configuration/);
  });

  it("reads every in-scope part of the configuration from the source, under one ref", async () => {
    setAgentConfigSource(fakeSource);

    expect(await turn("hello", VERSION)).toBe("Done.");

    // Every method of the source was asked, so no in-scope read went around it.
    expect(new Set(calls.map((c) => c.method))).toEqual(
      new Set([
        "turnRef", "config", "prompts", "skills", "skillEnvSatisfied", "toolNames", "hooks", "pinnedSkill", "servedSkillSlugs", "skillEnv",
        "mcpServers",
      ]),
    );
    // One ref for the whole turn: the one the turn pinned, by identity.
    const pinned = calls[0]!.ref;
    expect(pinned).toEqual(VERSION);
    expect(calls.filter((c) => c.ref !== pinned)).toEqual([]);

    // What the model read came from the source: the prompt and skills it served,
    // and the skill body readSkill returned from inside the tool run.
    const lastPrompt = seen.prompts.at(-1)!;
    expect(seen.prompts[0]).toContain("FAKE-IDENTITY-FROM-VERSION");
    expect(seen.prompts[0]).toContain("FAKE-SKILL-DESCRIPTION");
    expect(lastPrompt).toContain("FAKE-SKILL-BODY");
  });
});
