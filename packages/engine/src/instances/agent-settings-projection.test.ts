// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What an agent's stored settings look like in its two readings: the exported
 * bundle and the API answer. Catches a setting that one of them drops or
 * renames, and a legacy stored value answered differently from before.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { instances } from "./schema.js";
import { instanceSettingsSchema } from "./instance-settings.schema.js";
import type { Instance } from "./store.js";

const ICON = "data:image/png;base64,iVBORw0KGgo=";
const { findInstanceBySlug } = vi.hoisted(() => ({ findInstanceBySlug: vi.fn() }));

vi.mock("./store.js", async (original) => ({
  ...(await original<typeof import("./store.js")>()),
  findInstanceBySlug,
  findInstanceIcon: async () => ICON,
}));
// The other sections of the bundle: this agent has none.
vi.mock("../database/client.js", async (original) => {
  const none = Object.assign(Promise.resolve([]), { from: () => none, innerJoin: () => none, where: () => none });
  return { ...(await original<typeof import("../database/client.js")>()), db: { select: () => none } };
});
vi.mock("./prompts.store.js", async (original) => ({ ...(await original<object>()), getPrompts: async () => [] }));
vi.mock("./instance-skills.store.js", async (original) => ({ ...(await original<object>()), getInstanceSkills: async () => [] }));
vi.mock("./mcp-servers.store.js", async (original) => ({ ...(await original<object>()), listMcpServers: async () => [] }));
vi.mock("../room/room.store.js", async (original) => ({ ...(await original<object>()), getRoomByInstanceId: async () => null }));
vi.mock("../webhooks/webhook-sources.store.js", async (original) => ({
  ...(await original<object>()),
  listEventSourcesWithDefinitions: async () => [],
}));
vi.mock("../scheduled-tasks/store.js", async (original) => ({ ...(await original<object>()), listByInstance: async () => [] }));
vi.mock("../hooks/hooks.store.js", async (original) => ({ ...(await original<object>()), listHooks: async () => [] }));
vi.mock("../server/memories/memory-status.js", () => ({
  computeMemoryStatusFromInstance: async () => "memory status",
  computeEmbedderStatus: async () => "embedder status",
}));

const { exportInstance } = await import("./export.service.js");
const { InstancesController } = await import("../server/instances/instances.controller.js");

/** Every setting at a value that is not the column's default. */
const SETTINGS = {
  name: "Support",
  description: "Answers customers",
  status: "inactive",
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  memoryEnabled: true,
  knowledgeEnabled: true,
  langsmithEnabled: true,
  langsmithProject: "support",
  langsmithRegion: "eu",
  langsmithWorkspaceId: "7f1c2d3e-0000-4000-8000-000000000001",
  authEnabled: false,
  thinkingEnabled: true,
  thinkingLevel: "high",
  temperature: 0.4,
  fastMode: true,
  stateInPromptEnabled: true,
  datetimeInjectionEnabled: false,
  datetimeTimezone: "Europe/Rome",
  datetimeLocale: "it-IT",
  dedupSimilarityThreshold: 0.8,
  messageSoftDebounceMs: 0,
  messageTypingDelayMs: 100,
  messageMaxRestarts: 5,
  cacheEnabled: false,
  cacheTtl: "5m",
  cacheUserTurn: true,
  intermediateText: "reply",
  a2aEnabled: true,
  toolResultsInHistoryEnabled: true,
  toolHistoryReplay: "exact",
  debugEnabled: true,
  attachmentStorageEnabled: true,
  sttProvider: "deepgram",
  embeddingProvider: "bedrock",
  embeddingDim: 1024,
  optoutEnabled: true,
  optoutStopKeywords: ["BASTA"],
  optoutResumeKeywords: ["RIPRENDI"],
  optoutClosingMessage: "Bye",
  optoutResumeMessage: "Welcome back",
  optoutInjectPromptHint: false,
  webContextFieldMapping: { plan: "account.plan" },
};

const CREATED = new Date("2026-01-01T00:00:00Z");
const UPDATED = new Date("2026-04-20T12:00:00Z");

const row = {
  ...SETTINGS,
  id: "11111111-1111-4111-8111-111111111111",
  slug: "support",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  hasIcon: true,
  createdAt: CREATED,
  updatedAt: UPDATED,
} as unknown as Instance;

const exported = async () => (await exportInstance("support")).instance;
const answered = async () => (await new InstancesController().getBySlug("support")).instance;

const expectedExport = {
  ...SETTINGS,
  slug: "support",
  icon: ICON,
  prompts: [],
  skills: [],
  manualTools: [],
  secrets: [],
  channels: [{ channelType: "web", enabled: false, config: {} }],
  skillEnv: [],
  hooks: [],
  room: null,
  eventSources: [],
  scheduledTasks: [],
  mcpServers: [],
};

const expectedAnswer = {
  ...SETTINGS,
  id: "11111111-1111-4111-8111-111111111111",
  slug: "support",
  effectiveProvider: "anthropic",
  effectiveModel: "claude-sonnet-5-5",
  effectiveFastMode: false,
  icon: `/api/instances/support/icon?v=${UPDATED.getTime()}`,
  createdAt: CREATED,
  updatedAt: UPDATED,
  memory: "memory status",
  embedder: "embedder status",
};

describe("an agent's settings in its export and in the API answer", () => {
  beforeEach(() => {
    findInstanceBySlug.mockResolvedValue(row);
  });

  it("should_start_from_a_row_with_no_setting_left_at_its_default", () => {
    const columns = getTableColumns(instances);
    const atDefault = (Object.keys(instanceSettingsSchema.shape) as (keyof typeof SETTINGS)[]).filter(
      (key) => JSON.stringify(SETTINGS[key] ?? null) === JSON.stringify(columns[key].default ?? null),
    );
    expect(atDefault).toEqual([]);
  });

  it("should_carry_every_setting_as_stored", async () => {
    expect(await exported()).toStrictEqual(expectedExport);
    expect(await answered()).toStrictEqual(expectedAnswer);
  });

  it("should_read_the_values_an_older_release_could_store_as_the_runtime_does", async () => {
    // The other two closed vocabularies have a CHECK constraint: these are all their column can hold.
    const legacy = { cacheTtl: "2h", sttProvider: "openia", intermediateText: null, toolHistoryReplay: "compact" };
    findInstanceBySlug.mockResolvedValue({ ...row, ...legacy });

    expect(await exported()).toStrictEqual({ ...expectedExport, ...legacy, cacheTtl: "1h", sttProvider: "disabled" });
    // The API answers the transcription provider as stored; the export as it runs.
    expect(await answered()).toStrictEqual({ ...expectedAnswer, ...legacy, cacheTtl: "1h" });
  });
});
