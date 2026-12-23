// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The runtime reads an agent's behaviour configuration only through the
 * registered configuration source (`config-source.ts`). A module that reads the
 * configuration tables itself bypasses a source that answers from a saved
 * version, and a turn would then mix two configurations without anyone seeing it.
 *
 * Three ways in are watched, over every engine source file:
 *
 *   1. Importing an in-scope table (`instance_prompts`, `instance_skills`,
 *      `instance_tools`, `instance_hooks`, `instance_skill_env`, and the
 *      entry-point ones: `instance_channels`, `instance_mcp_servers`,
 *      `event_sources`, `event_definitions`, `instance_room`, `scheduled_tasks`)
 *      or naming one in raw SQL.
 *   2. Importing a store function that reads those tables, or the settings
 *      reader behind `resolveInstanceConfig`.
 *   3. Reading a settings column `resolveInstanceConfig` resolves, either as a
 *      Drizzle column (`instances.debugEnabled`) or off an agent row.
 *
 * Every module that does is listed with its reason: the table source itself,
 * and the writers (stores, import, section apply, panel routes). A new reader
 * fails here and either goes through the source or is argued for in a diff. A
 * listed module that no longer reads fails too, so the lists stay true.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ENGINE_SRC = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** In-scope tables and the store reads over them, by the module that exports them. */
const READ_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  "prompts.schema": ["instancePrompts"],
  "instance-skills.schema": ["instanceSkills"],
  "instance-tools.schema": ["instanceTools"],
  "hooks.schema": ["instanceHooks"],
  "skill-env.schema": ["instanceSkillEnv"],
  "prompts.store": ["getPrompts", "getPromptSection"],
  "instance-skills.store": ["getInstanceSkills", "getPinnedSkillMetadata", "getAgentSkillContent", "filterServedSkillSlugs"],
  "instance-tools.store": ["getEnabledToolNames", "listInstanceToolRows"],
  "skill-env.store": ["getSkillEnv", "getSkillEnvEntries", "hasAllRequiredEnv", "hasAllRequiredEnvBatch"],
  "hooks.store": ["listHooks", "getEnabledHooks"],
  "config-resolver": ["readInstanceConfigFromTables"],
  // Entry-point configuration: channels, MCP servers, event sources, the Room, scheduled tasks.
  "channels.schema": ["instanceChannels"],
  "channels.store": ["getChannelConfig", "listChannelConfigs", "listEnabledChannelConfigs", "isWebChannelEnabled"],
  "mcp-servers.schema": ["instanceMcpServers"],
  "mcp-servers.store": ["getMcpServer", "listMcpServers", "listEnabledMcpServers"],
  "webhooks.schema": ["eventSources", "eventDefinitions"],
  "webhook-sources.store": [
    "findByWebhookToken", "getEventSourceConfig", "getDefinitionsWithSourceType", "listEventSources", "listDefinitions",
  ],
  "room.schema": ["instanceRoom"],
  "room.store": ["getRoomBySlug", "getCachedRoomBySlug", "getRoomByInstanceId", "listEnabledRooms"],
  schema: ["scheduledTasks"],
};

const RAW_SQL_TABLE =
  /\b(?:from|join|into|update)\s+"?(?:instance_(?:prompts|skills|tools|hooks|skill_env|channels|mcp_servers|room)|event_sources|event_definitions|scheduled_tasks)\b/i;

/** The `instances` columns `resolveInstanceConfig` turns into an agent's configuration. */
const SETTINGS_COLUMNS = [
  "provider", "model", "memoryEnabled", "knowledgeEnabled", "langsmithEnabled", "langsmithProject",
  "authEnabled", "thinkingEnabled", "thinkingLevel", "temperature", "fastMode", "stateInPromptEnabled",
  "datetimeInjectionEnabled", "datetimeTimezone", "datetimeLocale", "dedupSimilarityThreshold",
  "messageSoftDebounceMs", "messageTypingDelayMs", "messageMaxRestarts", "cacheEnabled", "cacheTtl",
  "cacheUserTurn", "intermediateText", "a2aEnabled", "toolResultsInHistoryEnabled", "toolHistoryReplay",
  "debugEnabled", "attachmentStorageEnabled", "optoutEnabled", "optoutStopKeywords", "optoutResumeKeywords",
  "optoutClosingMessage", "optoutResumeMessage", "optoutInjectPromptHint", "sttProvider", "webContextFieldMapping",
] as const;

const COLUMN = SETTINGS_COLUMNS.join("|");
const DRIZZLE_COLUMN = new RegExp(String.raw`\binstances\.(?:${COLUMN})\b`);
/** A module holds an agent row when it imports the row type, a row reader, or the table. */
const HOLDS_ROW = new RegExp(
  String.raw`import[^;]*\b(?:Instance|InstanceRow|findInstanceBySlug|findInstanceById|findInstanceByIdOrSlug|findInstanceOrFail|instances)\b[^;]*from\s+"[^"]*(?:instances/store|instances/schema|instances/resolve-instance-id|instance-helpers|\./store|\./schema|\.\./schema|\./resolve-instance-id)\.js"`,
);
const ROW_COLUMN = new RegExp(String.raw`\b(?:instance|inst|row|agent|before|existing|target)\??\.(?:${COLUMN})\b`);

/** Modules that read the in-scope tables or their store reads, and why each may. */
const TABLE_READERS: Readonly<Record<string, string>> = {
  "instances/config-source/table-config-source.ts": "the table configuration source: the runtime's one reader",
  "instances/prompts.store.ts": "owns instance_prompts: CRUD and the cached read the table source delegates to",
  "instances/instance-skills.store.ts": "owns instance_skills: assignment writes, panel reads, the served-skills read",
  "instances/instance-tools.store.ts": "owns instance_tools: writes, recompute from skills, the tool-name read",
  "instances/skill-env.store.ts": "owns instance_skill_env: writes and the reads the table source delegates to",
  "hooks/hooks.store.ts": "owns instance_hooks: CRUD and the cached enabled-hooks read",
  "instances/prompts.import.ts": "import writer",
  "instances/skill-assignments.import.ts": "import writer",
  "instances/manual-tools.import.ts": "import writer",
  "instances/skill-env.import.ts": "import writer",
  "instances/hooks.import.ts": "import writer",
  "instances/config-sections/prompts.section.ts": "section export and apply",
  "instances/config-sections/skills.section.ts": "section export and apply",
  "instances/config-sections/tools.section.ts": "section export and apply",
  "instances/config-sections/hooks.section.ts": "section export and apply",
  "instances/config-sections/skill-env.section.ts": "section export and apply",
  "agents/tools/tools-sync.ts": "boot sync of the tool catalog: prunes instance_tools rows of retired tools",
  "agents/tools/shared/update-prompt-section.ts": "updateSoul/updateUserProfile: read-modify-write of the live prompt section",
  "instances/agent-prompts.ts": "panel CRUD of prompt sections",
  "instances/agent-skills.ts": "panel CRUD of skill assignments (reports the tool changes an edit causes)",
  "instances/agent-tools.ts": "panel CRUD of the manual tool set",
  "server/hooks/instance-hooks.controller.ts": "panel CRUD route of hooks",
  "server/instances/instance-skills.controller.ts": "panel routes of skills and their variables",
  "server/instances/instance-tools.controller.ts": "panel route listing tools and the hooks that use them",

  // Entry-point configuration. The runtime reads it through the source; what
  // stays on the tables is a writer, a panel route, run state or a credential.
  "instances/channels.store.ts": "owns instance_channels: writes, credentials, and the reads the table source delegates to",
  "instances/mcp-servers.store.ts": "owns instance_mcp_servers: writes, shared OAuth tokens, the enabled-servers read",
  "webhooks/webhook-sources.store.ts": "owns event_sources/event_definitions: writes, the token lookup, the reads the table source delegates to",
  "room/room.store.ts": "owns instance_room: writes, the cached read the table source delegates to, the Room's run state",
  "scheduled-tasks/store.ts": "owns scheduled_tasks: writes, and claiming, which is a table operation by design",
  "scheduled-tasks/run-log.store.ts": "run history: joins the task's name onto its runs for the panel",
  "monitor/sources/scheduled-run.source.ts": "monitor: names a run's task when listing run history",
  "instances/store.ts": "agent delete: removes the agent's scheduled tasks",
  "instances/channels.import.ts": "import writer",
  "instances/mcp-servers.import.ts": "import writer",
  "instances/event-sources.import.ts": "import writer",
  "instances/room.import.ts": "import writer",
  "instances/scheduled-tasks.import.ts": "import writer",
  "instances/config-sections/channels.section.ts": "section export and apply",
  "instances/config-sections/mcp-servers.section.ts": "section export and apply",
  "instances/config-sections/event-sources.section.ts": "section export and apply",
  "instances/config-sections/room.section.ts": "section export and apply",
  "instances/config-sections/scheduled-tasks.section.ts": "section export and apply",
  "server/instances/instance-channels.controller.ts": "panel CRUD of channels",
  "server/instances/mcp-servers.controller.ts": "panel CRUD of MCP servers",
  "server/room/room.controller.ts": "panel CRUD of the Room",
  "server/webhooks/webhook-sources.controller.ts": "panel CRUD of event sources and definitions",
  "server/oauth/mcp-oauth-callback.controller.ts":
    "finishes an OAuth connection the panel started: stores credentials for the server as it is edited",
  "server/webhooks/webhook.controller.ts":
    "webhook ingress: the token names the source and its agent, and holds its auth key (credentials); the source's configuration is then read through the source",
  "room/room-scheduler.ts":
    "Room tick: lists the Rooms switched on in the table to find where events wait; each Room's settings are then read through the source",
  "agents/tools/room-compact-history.tool.ts": "reads the Room's conversation id: run state, not configuration",
};

/** Modules that read the settings columns, and why each may. */
const SETTINGS_READERS: Readonly<Record<string, string>> = {
  "instances/config-resolver.ts": "readInstanceConfigFromTables, which only the table source calls",
  "instances/agent-settings.ts": "the fallbacks resolveInstanceConfig applies to the columns it hands over; reads no row itself",
  "instances/store.ts": "owns the instances row: writes (the Knowledge off-to-on transition reads it in the update)",
  "instances/instance-update.ts": "PATCH writer: compares the model before and after",
  "instances/config-sections/settings.section.ts": "section export and apply",
  "server/instances/instances.controller.ts": "panel: serializes the agent's settings",
  "server/instances/instance-knowledge.controller.ts": "panel: refuses a knowledge upload while Knowledge is off",
  "knowledge/agent-documents.ts": "knowledge upload: refuses a document while Knowledge is off",
  "server/memories/memory-status.ts": "panel: memory status of the agent",
};

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** The source without comments: a docblock that names a table is not a read. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"([^"]+)"/g;

function tableReads(source: string): string[] {
  const found: string[] = [];
  for (const [, names, from] of source.matchAll(IMPORT)) {
    const exported = READ_EXPORTS[from.split("/").at(-1)!.replace(/\.js$/, "")];
    if (!exported) continue;
    for (const name of names.split(",").map((n) => n.replace(/^\s*type\s+/, "").split(" as ")[0].trim())) {
      if (exported.includes(name)) found.push(name);
    }
  }
  if (RAW_SQL_TABLE.test(source)) found.push("raw SQL");
  return found;
}

function settingsReads(source: string): boolean {
  return DRIZZLE_COLUMN.test(source) || (HOLDS_ROW.test(source) && ROW_COLUMN.test(source));
}

const FILES = collectSourceFiles(ENGINE_SRC).map((file) => ({
  path: relative(ENGINE_SRC, file).split(sep).join("/"),
  source: code(readFileSync(file, "utf8")),
}));

describe("agent configuration reads go through the configuration source", () => {
  it("scans the engine", () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES.some((f) => f.path === "pipeline.ts")).toBe(true);
  });

  it("no module outside the listed ones reads the in-scope tables or their store reads", () => {
    const readers = FILES.flatMap((f) => {
      const reads = tableReads(f.source);
      return reads.length > 0 ? [{ path: f.path, reads }] : [];
    });
    const unlisted = readers.filter((r) => !(r.path in TABLE_READERS)).map((r) => `${r.path}: ${r.reads.join(", ")}`);
    expect(unlisted, "read through agentConfigSource(), or list the module with its reason").toEqual([]);
    const stale = Object.keys(TABLE_READERS).filter((path) => !readers.some((r) => r.path === path));
    expect(stale, "listed but no longer reading: remove from TABLE_READERS").toEqual([]);
  });

  it("no module outside the listed ones reads the settings columns resolveInstanceConfig resolves", () => {
    const readers = FILES.filter((f) => settingsReads(f.source)).map((f) => f.path);
    expect(readers.filter((path) => !(path in SETTINGS_READERS)), "read through resolveInstanceConfig, or list the module").toEqual([]);
    expect(Object.keys(SETTINGS_READERS).filter((path) => !readers.includes(path)), "listed but no longer reading").toEqual([]);
  });

  it("catches a reader it is meant to catch", () => {
    expect(tableReads(`import { instanceHooks } from "../hooks/hooks.schema.js";`)).toEqual(["instanceHooks"]);
    expect(tableReads(`import { getPrompts as read } from "./prompts.store.js";`)).toEqual(["getPrompts"]);
    expect(tableReads("await sql`SELECT * FROM instance_skill_env WHERE x`")).toEqual(["raw SQL"]);
    expect(tableReads(`import { getCachedRoomBySlug } from "../room/room.store.js";`)).toEqual(["getCachedRoomBySlug"]);
    expect(tableReads("await sql`select * from event_definitions where x`")).toEqual(["raw SQL"]);
    expect(tableReads("await sql`select * from scheduled_task_runs`")).toEqual([]);
    expect(settingsReads("db.select({ d: instances.debugEnabled })")).toBe(true);
    expect(settingsReads(`import type { Instance } from "../instances/store.js";\nif (instance.memoryEnabled) {}`)).toBe(true);
    expect(settingsReads("if (cfg.memoryEnabled) {}")).toBe(false);
  });
});
