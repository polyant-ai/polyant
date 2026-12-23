// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * An agent restored from a bundle is the agent that was exported, or someone
 * wrote down which part of it is not.
 *
 * A bundle is the agent's configuration sections (`config-sections/`), and each
 * section's data is written by hand. A column or a per-agent table added without
 * a matching section field produces the worst possible failure: export says OK,
 * import says OK, and the restored agent differs from the original in a way
 * nobody sees until it matters. It happened with `thinking_level`, so a
 * reasoning agent came back thinking at a different depth, and with every
 * readable tool and hook parameter, which came back as a key to fill in.
 *
 * Every list the checks walk is DERIVED from the Drizzle schema and the
 * registered sections' Zod schemas: the per-agent tables, and the columns of
 * each table a section carries. What a human supplies is which section carries
 * a table, and the verdict for what the bundle deliberately leaves behind. The
 * reasons are the interesting part: runtime state, credentials, and consent
 * records are all things a copy must NOT carry.
 *
 * A field that reaches a section's schema still has to be read by its `export`
 * and written by its `apply`; the round-trip integration test covers that.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { getTableConfig } from "drizzle-orm/pg-core";
import { perAgentTables } from "../database/per-agent-tables.js";
import { findSection, registeredSections } from "./config-sections/registry.js";

/**
 * Per-agent tables the bundle deliberately does not carry. Anything that is
 * runtime HISTORY, a CREDENTIAL, or a record made ABOUT a person rather than by
 * the agent's configuration.
 */
const TABLES_NOT_EXPORTED: Record<string, string> = {
  contact_optouts:
    "Consent given by a person to THIS deployment. Copying it would assert a consent nobody gave the copy.",
  knowledge_documents:
    "Content, not configuration, and possibly large — it has its own import route.",
  knowledge_chunks:
    "Derived from the documents above; recomputed by the embedder on the target.",
  memories:
    "What the agent learned from real conversations. A clone starts from the configuration, not the history.",
  conversations: "History.",
  conversation_state: "History.",
  principal_secrets:
    "Per-person OAuth tokens, encrypted and issued to THIS deployment.",
  ai_logs: "Runtime telemetry.",
  pipeline_traces: "Runtime telemetry.",
  analytics_hourly_turns: "Derived telemetry, rebuilt from raw data.",
  analytics_hourly_calls: "Derived telemetry, rebuilt from raw data.",
  analytics_hourly_channels: "Derived telemetry, rebuilt from raw data.",
  analytics_hourly_tools: "Derived telemetry, rebuilt from raw data.",
  tool_call_events: "Derived telemetry, rebuilt from raw data.",
  analytics_late_hours: "Derived telemetry: marks for the rollup sweep, deleted once handled.",
  tool_audit_logs: "Runtime audit.",
  hook_executions: "Runtime audit.",
  model_exchanges: "Raw model exchanges captured under debug, cleared after the debug retention.",
  model_exchange_blobs: "Prompt and tool definitions the debug exchanges above refer to.",
  scheduled_task_runs: "Run history of the tasks the bundle does carry.",
  event_backlog: "Events still queued against the source deployment.",
  webhook_deliveries: "Delivery keys the source deployment saw in the last day.",
  room_activity_log: "Runtime activity.",
  oauth_states: "A single-use nonce with a minutes-long TTL.",
  tool_artifacts: "A one-shot handoff between two tools of a turn, gone within ten minutes.",
  user_favorite_agents: "A person's own shortcut to the agent, not part of the agent.",
};

/**
 * Which section carries which table, and which of the table's columns it
 * deliberately leaves out. `field` is a path into the section's data schema
 * when the table sits below its top level (`definitions` under each event
 * source); without it the table is the section's data itself.
 *
 * The row's own identity — `id`, the agent key, the timestamps — is never
 * carried and is not repeated below; see {@link ROW_IDENTITY}.
 */
const SECTION_TABLES: Record<string, { section: string; field?: string; notCarried?: Record<string, string> }> = {
  instances: {
    section: "settings",
    notCarried: {
      slug: "Identity, in the bundle header. A new agent takes the slug the person confirms; an overwrite keeps its own.",
      name: "Identity, in the bundle header beside the slug.",
      workspace_id:
        "Tenancy. The import files the agent in the workspace the REQUEST is acting in, never the source's.",
    },
  },
  instance_prompts: { section: "prompts" },
  instance_skills: {
    section: "skills",
    notCarried: {
      skill_id:
        "A uuid of THIS deployment's catalog. Carried as `skillSlug` and resolved against the target's catalog.",
      skill_version_id: "As above, carried as `pinnedVersion`.",
    },
  },
  instance_tools: {
    section: "tools",
    notCarried: {
      tool_id: "A uuid of THIS deployment's catalog. Carried as the tool's name.",
      source: "Only the hand-picked (`manual`) rows are carried; the rows a skill brings are recomputed on import.",
      enabled_at: "When the source got the tool; the target's own row records its own.",
    },
  },
  instance_skill_env: { section: "skillEnv" },
  instance_secrets: {
    section: "secrets",
    notCarried: {
      value:
        "Carried only for a key a tool or hook declares `sensitive: false`, as the optional `value`. A credential travels as its key, and the import asks for it.",
      lookup_digest:
        "Derived from the value with this deployment's encryption key; the import computes its own when it writes the value.",
    },
  },
  instance_channels: { section: "channels" },
  instance_hooks: { section: "hooks" },
  instance_room: {
    section: "room",
    notCarried: {
      conversation_id: "The Room's running conversation on the source. The target opens its own.",
    },
  },
  instance_mcp_servers: {
    section: "mcpServers",
    notCarried: {
      shared_tokens:
        "OAuth tokens for the source's server, issued to the source deployment's redirect URI. " +
        "The target's admin connects the account again.",
      shared_connected_at: "When the source's account was connected; the target has none until it connects one.",
      shared_connected_by: "A user of the source deployment.",
    },
  },
  event_sources: {
    section: "eventSources",
    notCarried: {
      config: "The source's credentials. The import leaves it empty and the source disabled until configured.",
      webhook_token:
        "A bearer credential in the source's webhook URL, unique across the deployment. The target mints its own.",
    },
  },
  event_definitions: {
    section: "eventSources",
    field: "definitions",
    notCarried: {
      event_source_id: "The parent row, which the nesting already expresses.",
    },
  },
  scheduled_tasks: {
    section: "scheduledTasks",
    notCarried: {
      next_run_at: "Recomputed from `schedule` on the target's clock.",
      last_run_at: "Run history.",
      last_run_status: "Run history.",
      last_error: "Run history.",
      last_conversation_id: "Run history, naming a conversation of the source.",
      consecutive_errors: "Run history.",
      total_runs: "Run history.",
      lease_expires_at: "Run state: the lease of a run in progress in the source's process.",
    },
  },
};

/** Columns that identify a row rather than configure it, in every table. */
const ROW_IDENTITY = new Set(["id", "instance_id", "assistant_id", "created_at", "updated_at"]);

/**
 * The schema a table maps onto: the section's data, or the path below it. A
 * section whose data is a plain list of keys (the tools' names) has no object
 * here, and every column of its table must then be explained.
 */
function schemaAt(sectionName: string, path: string | undefined): { found: boolean; object?: z.ZodObject } {
  const section = findSection(sectionName);
  if (!section) return { found: false };
  let schema = section.schema as z.ZodTypeAny;
  for (const key of path ? path.split(".") : []) {
    const object = unwrap(schema);
    if (!object || !(key in object.shape)) return { found: false };
    schema = object.shape[key] as z.ZodTypeAny;
  }
  return { found: true, object: unwrap(schema) };
}

function unwrap(schema: z.ZodTypeAny): z.ZodObject | undefined {
  let current: z.ZodTypeAny = schema;
  for (;;) {
    if (current instanceof z.ZodObject) return current;
    if (current instanceof z.ZodArray) current = current.element as z.ZodTypeAny;
    else if (
      current instanceof z.ZodDefault ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodOptional
    ) {
      current = current.unwrap() as z.ZodTypeAny;
    } else return undefined;
  }
}

/** `thinking_level` → `thinkingLevel`. */
function camel(snake: string): string {
  return snake.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
}

describe("agent configuration section coverage guardrail", () => {
  it("should_carry_or_explain_every_per_agent_table", async () => {
    const tables = [...(await perAgentTables()).keys()];

    // Non-vacuity first: an import shape that stops yielding tables would make
    // the check below pass over nothing.
    expect(tables.length).toBeGreaterThan(20);
    expect(tables).toContain("instances");
    expect(tables).toContain("instance_prompts");
    expect(tables).toContain("event_definitions");

    const unexplained = tables
      .filter((name) => TABLES_NOT_EXPORTED[name] === undefined)
      .filter((name) => SECTION_TABLES[name] === undefined)
      .sort();

    // A table reaching here is per-agent state no section carries. Carry it in
    // a section (a new one registers in `config-sections/registry.ts`), or
    // record in `TABLES_NOT_EXPORTED` why a copy must not.
    expect(unexplained).toEqual([]);
  });

  it("should_carry_or_explain_every_column_of_every_carried_table", async () => {
    const tables = await perAgentTables();
    const missing: string[] = [];

    for (const [name, mapping] of Object.entries(SECTION_TABLES)) {
      const table = tables.get(name);
      const { found, object } = schemaAt(mapping.section, mapping.field);
      if (!table || !found) continue; // reported by the checks below
      const fields = new Set(object ? Object.keys(object.shape) : []);
      for (const column of getTableConfig(table).columns) {
        if (ROW_IDENTITY.has(column.name)) continue;
        if (mapping.notCarried?.[column.name] !== undefined) continue;
        if (!fields.has(camel(column.name))) missing.push(`${name}.${column.name}`);
      }
    }

    // A column reaching here is configuration the section drops: the row comes
    // back, without it. This is how a hook would return without the function it
    // runs. Carry it in the section's schema, its export and its apply, or
    // record in `notCarried` why a copy must not.
    expect(missing.sort()).toEqual([]);
  });

  it("should_not_explain_away_a_table_or_column_that_no_longer_exists", async () => {
    const tables = await perAgentTables();
    const stale = Object.keys(TABLES_NOT_EXPORTED).filter((name) => !tables.has(name));

    for (const [name, mapping] of Object.entries(SECTION_TABLES)) {
      const table = tables.get(name);
      if (!table) {
        stale.push(name);
        continue;
      }
      const columns = new Set(getTableConfig(table).columns.map((c) => c.name));
      stale.push(...Object.keys(mapping.notCarried ?? {}).filter((c) => !columns.has(c)).map((c) => `${name}.${c}`));
    }

    expect(stale.sort()).toEqual([]);
  });

  it("should_map_every_carried_table_onto_a_registered_section", () => {
    // The map above is the hand-written half of this file. If a section name or
    // a field drifts, the checks above start vouching for a table with nothing
    // carrying it.
    const dangling = Object.entries(SECTION_TABLES)
      .filter(([, mapping]) => !schemaAt(mapping.section, mapping.field).found)
      .map(([table, mapping]) => `${table} → ${mapping.section}${mapping.field ? `.${mapping.field}` : ""}`);

    expect(dangling).toEqual([]);
  });

  it("should_give_every_registered_section_a_table", () => {
    const sections = registeredSections().map((s) => s.name);
    expect(sections.length).toBeGreaterThan(10);

    // A section no table maps onto has columns nobody checks.
    const claimed = new Set(Object.values(SECTION_TABLES).map((m) => m.section));
    expect(sections.filter((name) => !claimed.has(name))).toEqual([]);
  });
});
