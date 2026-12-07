// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Every configuration section against a real Postgres.
 *
 * Round trip: an agent with every section filled is exported, imported as a new
 * agent, and exported again; each section must come back byte for byte in its
 * canonical form. The source is furnished without credentials, because a
 * credential never travels: a part that needs one comes back disabled, which
 * the overwrite test below covers from the other side.
 *
 * Overwrite: applying a bundle over an agent that already has the same entries
 * keeps what is not configuration on them — stored credentials, the webhook
 * token, the connected shared account, task run history — and the rows
 * themselves, while it updates their configuration and deletes what the
 * bundle no longer has.
 *
 * Self-skips without a database; CI_REQUIRE_DB makes an absent database a failure there.
 */

import { lockToolsTable, resolveDatabaseAvailability } from "../../database/test-db.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTool, type HookFunctionDefinition } from "@polyant-ai/plugin-sdk";
import { queryClient } from "../../database/client.js";
import { decrypt, encrypt } from "../../crypto/index.js";
import { createInstanceWithDefaults } from "../store.js";
import { asInstanceSlug, asInstanceUuid } from "../identifiers.js";
import { setSecret, getAllSecretsById } from "../secrets.store.js";
import { exportAgentSections, exportInstance } from "../export.service.js";
import { importNewInstance, importOverwriteInstance } from "../import.service.js";
import { _registerToolForTests, _resetRegistryForTests } from "../../agents/tools/registry.js";
import { _registerHookForTests, _resetHookRegistryForTests } from "../../hooks/hook-registry.js";
import { findSection, registeredSections } from "./registry.js";
import { canonicalJson } from "./canonical-json.js";
import type { SectionEnvelope } from "./section.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-sections";

let orgId: string;
let toolName: string;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM skills WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM tools WHERE name LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

async function createAgent(suffix: string) {
  return createInstanceWithDefaults({
    slug: asInstanceSlug(`${MARKER}-${suffix}`),
    name: `Sections ${suffix}`,
    orgId,
    workspaceSlug: MARKER + "-ws",
  });
}

const sealed = (config: Record<string, unknown>) => encrypt(JSON.stringify(config));

function hookDef(name: string): HookFunctionDefinition {
  return { name, description: "test hook", requiredSecrets: [], handler: () => undefined };
}

/** Every section of `agent` filled, with nothing that needs a credential. */
async function furnish(agent: { id: string; slug: string }): Promise<void> {
  await queryClient`
    UPDATE instances SET
      description = 'furnished', thinking_enabled = true, thinking_level = 'high', temperature = 0.25,
      optout_enabled = true, optout_stop_keywords = '["STOP","BASTA"]'::jsonb,
      web_context_field_mapping = '{"phone":"caller.phone"}'::jsonb, status = 'inactive'
    WHERE id = ${agent.id}`;
  await queryClient`
    INSERT INTO instance_prompts (instance_id, section_key, title, content)
    VALUES (${agent.id}, '90-extra', 'Extra', 'An extra section')`;
  const [skill] = await queryClient<{ id: string }[]>`
    SELECT id FROM skills WHERE slug = ${MARKER + "-skill"}`;
  const [version] = await queryClient<{ id: string }[]>`
    SELECT id FROM skill_versions WHERE skill_id = ${skill.id} AND version = '1.0.0'`;
  await queryClient`
    INSERT INTO instance_skills (instance_id, skill_id, skill_version_id, enabled, auto_load)
    VALUES (${agent.id}, ${skill.id}, ${version.id}, true, true)`;
  await queryClient`
    INSERT INTO instance_tools (instance_id, tool_id, source)
    SELECT ${agent.id}, id, 'manual' FROM tools WHERE name = ${toolName}
    ON CONFLICT DO NOTHING`;
  await queryClient`
    INSERT INTO instance_channels (instance_id, channel_type, enabled, config) VALUES
      (${agent.id}, 'web', true, ''),
      (${agent.id}, 'telegram', false, ${sealed({ allowedUserIds: "42,43" })})`;
  await queryClient`
    INSERT INTO instance_skill_env (instance_id, skill_slug, key, value, encrypted)
    VALUES (${agent.id}, ${MARKER + "-skill"}, 'BASE_URL', 'https://skill.example.test', false)`;
  await queryClient`
    INSERT INTO instance_hooks (instance_id, event, action_type, action_config, enabled, position, timeout_ms) VALUES
      (${agent.id}, 'message_received', 'function', '{"functionName":"itestSecHookA"}'::jsonb, true, 0, 5000),
      (${agent.id}, 'message_received', 'function', '{"functionName":"itestSecHookB"}'::jsonb, false, 1, 7000)`;
  await queryClient`
    INSERT INTO instance_room (instance_id, enabled, prompt, outbound_channel, outbound_target)
    VALUES (${agent.id}, true, 'Watch the queue', 'telegram', '42')`;
  const [source] = await queryClient<{ id: string }[]>`
    INSERT INTO event_sources (instance_id, name, source_type, config, enabled, webhook_token)
    VALUES (${agent.id}, 'crm', 'generic', '', false, ${`${MARKER}-${agent.id}`})
    RETURNING id`;
  await queryClient`
    INSERT INTO event_definitions (event_source_id, name, matching_prompt, interpretation_prompt, action, enabled) VALUES
      (${source.id}, 'lead', 'a new lead', 'summarise it', 'backlog', true),
      (${source.id}, 'churn', 'a cancellation', 'explain it', 'backlog', false)`;
  await queryClient`
    INSERT INTO scheduled_tasks (instance_id, name, description, schedule, prompt, keep_history, max_retries, created_by)
    VALUES (${agent.slug}, 'digest', 'daily', ${JSON.stringify({ type: "cron", expression: "0 9 * * *" })}::jsonb,
            'Send the digest', true, 2, 'admin')`;
  await queryClient`
    INSERT INTO instance_mcp_servers (instance_id, slug, name, url, auth_mode, enabled, config)
    VALUES (${agent.id}, 'docs', 'Docs', 'https://mcp.example.test/mcp', 'none', true, ${sealed({ allowList: ["search"] })})`;
  await setSecret(asInstanceUuid(agent.id), "itest_sec_base_url", "https://crm.example.test");
}

describe.skipIf(!DB_AVAILABLE)("agent configuration sections (integration)", () => {
  // Agents are created with their default tools: keep a prune of the catalog
  // (`database/test-db.ts`) from running while they are.
  let releaseToolsLock: () => Promise<void> = async () => {};

  beforeAll(async () => {
    releaseToolsLock = await lockToolsTable("shared");
    await teardown();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'sections org', false) RETURNING id`;
    orgId = org.id;
    await queryClient`
      INSERT INTO workspaces (organization_id, slug, name, is_default)
      VALUES (${orgId}, ${MARKER + "-ws"}, 'sections ws', false)`;

    toolName = `${MARKER}-tool`;
    await queryClient`INSERT INTO tools (name, description) VALUES (${toolName}, 'sections tool')`;
    const [skill] = await queryClient<{ id: string }[]>`
      INSERT INTO skills (slug, name) VALUES (${MARKER + "-skill"}, 'Sections skill') RETURNING id`;
    const [version] = await queryClient<{ id: string }[]>`
      INSERT INTO skill_versions (skill_id, version, content, metadata)
      VALUES (${skill.id}, '1.0.0', 'Do the thing', '{}'::jsonb) RETURNING id`;
    await queryClient`UPDATE skills SET current_version_id = ${version.id} WHERE id = ${skill.id}`;

    _resetRegistryForTests();
    _registerToolForTests(
      defineTool({
        name: "itestSecTool",
        description: "declares one parameter and one credential",
        parameters: z.object({}),
        requiredSecrets: [{ key: "itest_sec_base_url", type: "text", sensitive: false }, "itest_sec_api_key"],
        execute: async () => ({}),
      }),
    );
    _registerHookForTests(hookDef("itestSecHookA"));
    _registerHookForTests(hookDef("itestSecHookB"));
  });

  afterAll(async () => {
    _resetRegistryForTests();
    _resetHookRegistryForTests();
    await teardown();
    await releaseToolsLock();
  });

  describe("round trip into a new agent", () => {
    let before: Record<string, SectionEnvelope>;
    let after: Record<string, SectionEnvelope>;

    beforeAll(async () => {
      const source = await createAgent("source");
      await furnish(source);
      const bundle = await exportInstance(source.slug);
      before = bundle.sections;
      const copy = await importNewInstance(
        { ...bundle, instance: { slug: `${MARKER}-copy`, name: "Sections copy" } },
        orgId,
      );
      after = await exportAgentSections({ id: asInstanceUuid(copy.instanceId), slug: asInstanceSlug(copy.slug) });
    });

    it.each(registeredSections().map((s) => s.name))("should_export_the_%s_section_identically_after_import", (name) => {
      const data = before[name]?.data;
      // Non-vacuity: the source really has something in this section.
      expect(data).toBeTruthy();
      if (Array.isArray(data)) expect(data.length).toBeGreaterThan(0);

      expect(canonicalJson(after[name]?.data)).toBe(canonicalJson(data));
      expect(after[name]?.version).toBe(before[name]?.version);
      expect(findSection(name)!.diff(data, after[name]?.data)).toEqual([]);
    });
  });

  it("should_keep_credentials_tokens_connected_accounts_and_run_history_when_applied_over_an_agent", async () => {
    const target = await createAgent("keep");
    await furnish(target);
    const id = target.id;

    // What is not configuration, on rows the bundle will name again.
    await setSecret(id, "itest_sec_api_key", "target-credential");
    await queryClient`
      UPDATE instance_channels SET enabled = true,
        config = ${sealed({ botToken: "123:target-bot-token", webhookSecret: "target-webhook-secret", allowedUserIds: "42,43" })}
      WHERE instance_id = ${id} AND channel_type = 'telegram'`;
    await queryClient`
      UPDATE event_sources SET config = ${sealed({ apiKey: "target-source-key" })}, enabled = true
      WHERE instance_id = ${id}`;
    await queryClient`
      INSERT INTO instance_mcp_servers (instance_id, slug, name, url, auth_mode, enabled, config,
                                        shared_tokens, shared_connected_at)
      VALUES (${id}, 'crm', 'CRM', 'https://mcp.crm.example.test/mcp', 'oauth', true,
              ${sealed({ account: "shared", scopes: ["read"] })}, ${encrypt('{"access_token":"target-oauth"}')}, now()),
             (${id}, 'billing', 'Billing', 'https://mcp.billing.example.test/mcp', 'static', true,
              ${sealed({ auth: { type: "bearer", token: "target-static-token" } })}, null, null)`;
    await queryClient`
      INSERT INTO instance_skill_env (instance_id, skill_slug, key, value, encrypted)
      VALUES (${id}, ${MARKER + "-skill"}, 'API_KEY', ${encrypt("target-skill-secret")}, true)`;
    const [task] = await queryClient<{ id: string }[]>`
      UPDATE scheduled_tasks SET total_runs = 5, last_run_status = 'success', last_run_at = now()
      WHERE instance_id = ${target.slug} RETURNING id`;
    await queryClient`
      INSERT INTO scheduled_task_runs (task_id, instance_id, status, trigger_type)
      VALUES (${task.id}, ${target.slug}, 'success', 'scheduled')`;
    const ids = async () => ({
      eventSource: (await queryClient<{ id: string; webhook_token: string }[]>`
        SELECT id, webhook_token FROM event_sources WHERE instance_id = ${id}`)[0],
      task: (await queryClient<{ id: string }[]>`SELECT id FROM scheduled_tasks WHERE instance_id = ${target.slug}`)[0]?.id,
      mcp: (await queryClient<{ id: string }[]>`SELECT id FROM instance_mcp_servers WHERE instance_id = ${id} AND slug = 'crm'`)[0]?.id,
    });
    const rowsBefore = await ids();

    // The agent's own export, its configuration edited and one definition dropped.
    const bundle = await exportInstance(target.slug);
    const sections = bundle.sections as Record<string, { version: number; data: unknown }>;
    const channels = sections.channels.data as { channelType: string; config: Record<string, unknown> }[];
    channels.find((c) => c.channelType === "telegram")!.config.allowedUserIds = "42";
    const sources = sections.eventSources.data as { definitions: { name: string; matchingPrompt: string }[] }[];
    sources[0].definitions = sources[0].definitions.filter((d) => d.name !== "churn");
    sources[0].definitions[0].matchingPrompt = "a qualified lead";
    (sections.scheduledTasks.data as { prompt: string }[])[0].prompt = "Send the short digest";
    (sections.mcpServers.data as { slug: string; name: string }[]).find((s) => s.slug === "crm")!.name = "CRM (renamed)";

    const original = (await exportInstance(target.slug)).sections;
    expect(findSection("eventSources")!.diff(original.eventSources.data, sections.eventSources.data)).toEqual([
      { op: "removed", path: ["crm", "definitions", "churn"], before: expect.objectContaining({ name: "churn" }) },
      { op: "changed", path: ["crm", "definitions", "lead", "matchingPrompt"], before: "a new lead", after: "a qualified lead" },
    ]);

    const result = await importOverwriteInstance(target.slug, bundle);

    // Configuration changed.
    const [telegram] = await queryClient<{ enabled: boolean; config: string }[]>`
      SELECT enabled, config FROM instance_channels WHERE instance_id = ${id} AND channel_type = 'telegram'`;
    expect(JSON.parse(decrypt(telegram.config))).toEqual({
      botToken: "123:target-bot-token",
      webhookSecret: "target-webhook-secret",
      allowedUserIds: "42",
    });
    expect(telegram.enabled).toBe(true);
    const definitions = await queryClient<{ name: string; matching_prompt: string }[]>`
      SELECT d.name, d.matching_prompt FROM event_definitions d JOIN event_sources s ON s.id = d.event_source_id
      WHERE s.instance_id = ${id}`;
    expect(definitions).toEqual([{ name: "lead", matching_prompt: "a qualified lead" }]);

    // Credentials and tokens kept, on the same rows.
    expect(await getAllSecretsById(id)).toMatchObject({ itest_sec_api_key: "target-credential" });
    const rowsAfter = await ids();
    expect(rowsAfter).toEqual(rowsBefore);
    const [source] = await queryClient<{ config: string; enabled: boolean }[]>`
      SELECT config, enabled FROM event_sources WHERE instance_id = ${id}`;
    expect(JSON.parse(decrypt(source.config))).toEqual({ apiKey: "target-source-key" });
    expect(source.enabled).toBe(true);

    // The connected shared account and the static token kept.
    const servers = await queryClient<{ slug: string; name: string; enabled: boolean; config: string; shared_tokens: string | null }[]>`
      SELECT slug, name, enabled, config, shared_tokens FROM instance_mcp_servers WHERE instance_id = ${id} ORDER BY slug`;
    const crm = servers.find((s) => s.slug === "crm")!;
    expect(crm.name).toBe("CRM (renamed)");
    expect(decrypt(crm.shared_tokens!)).toBe('{"access_token":"target-oauth"}');
    const billing = servers.find((s) => s.slug === "billing")!;
    expect(JSON.parse(decrypt(billing.config))).toMatchObject({ auth: { token: "target-static-token" } });
    expect(billing.enabled).toBe(true);

    // Encrypted skill variable kept, and nothing asked for what the target already has.
    const [skillSecret] = await queryClient<{ value: string }[]>`
      SELECT value FROM instance_skill_env WHERE instance_id = ${id} AND key = 'API_KEY'`;
    expect(decrypt(skillSecret.value)).toBe("target-skill-secret");
    expect(result.warnings.map((w) => w.type)).not.toContain("secret_required");
    expect(result.warnings.map((w) => w.type)).not.toContain("skill_env_required");

    // Run history kept, configuration updated.
    const [taskAfter] = await queryClient<{ total_runs: number; last_run_status: string; prompt: string }[]>`
      SELECT total_runs, last_run_status, prompt FROM scheduled_tasks WHERE id = ${task.id}`;
    expect(taskAfter).toEqual({ total_runs: 5, last_run_status: "success", prompt: "Send the short digest" });
    const [{ n }] = await queryClient<{ n: number }[]>`SELECT count(*)::int AS n FROM scheduled_task_runs WHERE task_id = ${task.id}`;
    expect(n).toBe(1);
  });

  it("should_delete_what_the_bundle_no_longer_has_and_skip_a_section_this_deployment_does_not_know", async () => {
    const target = await createAgent("prune");
    await furnish(target);

    const bundle = await exportInstance(target.slug);
    const sections = bundle.sections as Record<string, { version: number; data: unknown }>;
    sections.hooks.data = (sections.hooks.data as { actionConfig: { functionName: string } }[]).filter(
      (h) => h.actionConfig.functionName === "itestSecHookA",
    );
    sections.prompts.data = (sections.prompts.data as { sectionKey: string }[]).filter((p) => p.sectionKey !== "90-extra");
    sections.mcpServers.data = [];
    sections["another-edition"] = { version: 1, data: { anything: true } };

    const result = await importOverwriteInstance(target.slug, bundle);

    const hooks = await queryClient<{ fn: string }[]>`
      SELECT action_config->>'functionName' AS fn FROM instance_hooks WHERE instance_id = ${target.id}`;
    expect(hooks).toEqual([{ fn: "itestSecHookA" }]);
    const [{ extra }] = await queryClient<{ extra: number }[]>`
      SELECT count(*)::int AS extra FROM instance_prompts WHERE instance_id = ${target.id} AND section_key = '90-extra'`;
    expect(extra).toBe(0);
    const [{ servers }] = await queryClient<{ servers: number }[]>`
      SELECT count(*)::int AS servers FROM instance_mcp_servers WHERE instance_id = ${target.id}`;
    expect(servers).toBe(0);
    expect(result.warnings).toContainEqual({
      type: "section_unknown",
      message: 'Section "another-edition" is not known to this deployment — skipped',
    });
  });

  it("should_leave_a_section_the_bundle_does_not_carry_as_it_is", async () => {
    const target = await createAgent("partial");
    await furnish(target);
    const bundle = await exportInstance(target.slug);
    const sections = { ...bundle.sections };
    delete sections.scheduledTasks;

    await importOverwriteInstance(target.slug, { ...bundle, sections });

    const tasks = await queryClient<{ name: string }[]>`SELECT name FROM scheduled_tasks WHERE instance_id = ${target.slug}`;
    expect(tasks).toEqual([{ name: "digest" }]);
  });
});
