// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Integration test for the round trip the coverage guardrail cannot see: a field
 * the bundle schema carries still has to be WRITTEN by both import paths, and
 * each of them lists its columns by hand.
 *
 * Self-skips without a database; CI_REQUIRE_DB makes an absent database a failure there.
 */

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { queryClient } from "../database/client.js";
import { createInstanceWithDefaults, findInstanceBySlug, findInstanceIcon } from "./store.js";
import { asInstanceSlug, asInstanceUuid } from "./identifiers.js";
import { setSecret, getAllSecretsById } from "./secrets.store.js";
import { exportInstance } from "./export.service.js";
import { updateAgentSettings } from "./instance-update.js";
import { UPDATABLE_INSTANCE_KEYS } from "./instance-fields.js";
import { PatchInstanceSchema } from "../server/instances/instance-patch.schema.js";
import { importNewInstance, importOverwriteInstance } from "./import.service.js";
import { setMcpServer, listMcpServers } from "./mcp-servers.store.js";
import { listHooks } from "../hooks/hooks.store.js";
import { _registerHookForTests, _resetHookRegistryForTests } from "../hooks/hook-registry.js";
import { _registerToolForTests, _resetRegistryForTests } from "../agents/tools/registry.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-export-import";

let orgId: string;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM scheduled_tasks WHERE instance_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

async function createAgent(suffix: string) {
  return createInstanceWithDefaults({
    slug: asInstanceSlug(`${MARKER}-${suffix}`),
    name: `Round trip ${suffix}`,
    orgId,
    workspaceSlug: MARKER + "-ws",
  });
}

let copies = 0;

/**
 * Import a bundle as a new agent beside its source. The source's slug is taken,
 * so the copy gets its own, as the panel asks the person to choose one.
 */
async function importCopy(bundle: Parameters<typeof importNewInstance>[0]) {
  const { instance, ...rest } = bundle as { instance: Record<string, unknown> };
  copies += 1;
  return importNewInstance({ ...rest, instance: { ...instance, slug: `${MARKER}-copy-${copies}` } }, orgId);
}

describe.skipIf(!DB_AVAILABLE)("export → import round trip (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'round trip org', false)
      RETURNING id`;
    orgId = org.id;
    await queryClient`
      INSERT INTO workspaces (organization_id, slug, name, is_default)
      VALUES (${orgId}, ${MARKER + "-ws"}, 'round trip ws', false)`;

    _resetRegistryForTests();
    _registerToolForTests(
      defineTool({
        name: "itestCrmLookup",
        description: "declares one parameter and one credential",
        parameters: z.object({}),
        requiredSecrets: [
          { key: "itest_crm_base_url", type: "text", sensitive: false },
          { key: "itest_crm_callback_url", type: "text", sensitive: false },
          { key: "itest_crm_store_url", type: "text", sensitive: false },
          { key: "itest_crm_region", type: "text", sensitive: false },
          "itest_crm_api_key",
        ],
        execute: async () => ({}),
      }),
    );
  });

  afterAll(async () => {
    _resetRegistryForTests();
    await teardown();
  });

  it("should_restore_the_thinking_level_and_the_readable_parameters_and_ask_for_the_credential", async () => {
    const source = await createAgent("source");
    await queryClient`UPDATE instances SET thinking_level = 'high' WHERE id = ${source.id}`;
    await setSecret(source.id, "itest_crm_base_url", "https://crm.example.test");
    await setSecret(source.id, "itest_crm_api_key", "source-credential");

    const bundle = await exportInstance(source.slug);
    expect(bundle.instance.thinkingLevel).toBe("high");
    expect(JSON.stringify(bundle)).not.toContain("source-credential");

    const result = await importCopy(bundle);

    const [row] = await queryClient<{ id: string; thinking_level: string }[]>`
      SELECT id, thinking_level FROM instances WHERE slug = ${result.slug}`;
    expect(row.thinking_level).toBe("high");
    expect(await getAllSecretsById(asInstanceUuid(row.id))).toEqual({ itest_crm_base_url: "https://crm.example.test" });
    expect(result.warnings).toContainEqual({
      type: "secret_required",
      message: 'Secret "itest_crm_api_key" needs to be configured',
    });
  });

  it("should_leave_out_the_credentials_of_an_mcp_url_and_of_a_hook_and_ask_for_the_url_ones_on_import", async () => {
    _registerHookForTests({ name: "itestAudit", description: "test hook", requiredSecrets: [], handler: () => undefined });
    try {
      const source = await createAgent("credentials");
      await setMcpServer(source.id, {
        slug: "search",
        name: "Search",
        url: "https://bob:mcp-password@mcp.example.test/sse?api_key=mcp-url-key&project=demo",
        authMode: "none",
        enabled: true,
        config: {},
      });
      await queryClient`
        INSERT INTO instance_hooks (instance_id, event, action_config)
        VALUES (${source.id}, 'message_received', '{"functionName":"itestAudit","options":{"apiKey":"hook-key"}}'::jsonb)`;

      const bundle = await exportInstance(source.slug);
      expect(JSON.stringify(bundle)).not.toMatch(/mcp-password|mcp-url-key|demo|hook-key/);

      const result = await importCopy(JSON.parse(JSON.stringify(bundle)));

      const copyId = asInstanceUuid(result.instanceId);
      expect(await listMcpServers(copyId)).toEqual([
        expect.objectContaining({ slug: "search", url: "https://mcp.example.test/sse?api_key=••••&project=••••", enabled: false }),
      ]);
      expect((await listHooks(copyId)).map((h) => h.actionConfig)).toEqual([{ functionName: "itestAudit" }]);
      expect(result.warnings).toEqual([
        { type: "mcp_server_credentials", message: expect.stringMatching(/"search".*user name and password, api_key, project/) },
      ]);
    } finally {
      _resetHookRegistryForTests();
    }
  });

  it("should_export_an_unknown_stored_transcription_provider_as_off_and_import_it", async () => {
    // A value written before the setting was validated: the runtime reads it as off.
    const source = await createAgent("stt-typo");
    await queryClient`UPDATE instances SET stt_provider = 'openia' WHERE id = ${source.id}`;

    const bundle = await exportInstance(source.slug);
    expect(bundle.instance.sttProvider).toBe("disabled");

    const result = await importCopy(bundle);
    const [row] = await queryClient<{ stt_provider: string }[]>`
      SELECT stt_provider FROM instances WHERE slug = ${result.slug}`;
    expect(row.stt_provider).toBe("disabled");
  });

  it("should_carry_a_scheduled_task_with_an_interval_shorter_than_new_schedules_may_declare", async () => {
    // A task an earlier release accepted: its API took any interval.
    const source = await createAgent("short-interval");
    await queryClient`
      INSERT INTO scheduled_tasks (instance_id, name, schedule, prompt)
      VALUES (${source.slug}, 'poll', ${JSON.stringify({ type: "interval", everyMs: 30_000 })}::jsonb, 'Check the queue')`;

    const result = await importCopy(await exportInstance(source.slug));

    const rows = await queryClient<{ schedule: unknown; next_run_at: Date | null }[]>`
      SELECT schedule, next_run_at FROM scheduled_tasks WHERE instance_id = ${result.slug}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].schedule).toEqual({ type: "interval", everyMs: 30_000 });
    expect(rows[0].next_run_at).not.toBeNull();
  });

  it("should_read_the_agent_without_its_icon_and_still_carry_the_icon_through_a_round_trip", async () => {
    // The PNG signature, which the icon route checks.
    const icon = `data:image/png;base64,iVBORw0KGgoA${"QUJD".repeat(1000)}`;
    const source = await createAgent("icon");
    await queryClient`UPDATE instances SET icon = ${icon} WHERE id = ${source.id}`;

    const read = await findInstanceBySlug(source.slug);
    expect(read).toMatchObject({ hasIcon: true });
    expect(read).not.toHaveProperty("icon");

    const bundle = await exportInstance(source.slug);
    expect(bundle.instance.icon).toBe(icon);
    const result = await importCopy(bundle);
    expect(await findInstanceIcon(asInstanceSlug(result.slug))).toBe(icon);
  });

  it("should_carry_the_web_channel_state_through_a_round_trip", async () => {
    const webOf = async (slug: string) =>
      (await queryClient<{ enabled: boolean }[]>`
        SELECT c.enabled FROM instance_channels c JOIN instances i ON i.id = c.instance_id
        WHERE i.slug = ${slug} AND c.channel_type = 'web'`)[0]?.enabled;

    // A new agent has no web row, which means off; the bundle says so explicitly.
    const off = await createAgent("web-off");
    expect(await webOf(off.slug)).toBeUndefined();
    const offBundle = await exportInstance(off.slug);
    expect(offBundle.instance.channels).toContainEqual({ channelType: "web", enabled: false, config: {} });
    expect(await webOf((await importCopy(offBundle)).slug)).toBe(false);

    // Switched on, it stays on.
    const on = await createAgent("web-on");
    await queryClient`INSERT INTO instance_channels (instance_id, channel_type, enabled, config)
      VALUES (${on.id}, 'web', true, '')`;
    const onBundle = await exportInstance(on.slug);
    expect(await webOf((await importCopy(onBundle)).slug)).toBe(true);

    // A bundle from before Web was a channel has no row: its endpoint was online.
    const legacy = { ...offBundle, version: "1.2" as const, instance: { ...offBundle.instance, channels: [] } };
    expect(await webOf((await importCopy(legacy)).slug)).toBe(true);
  });

  const skillEnvOf = async (instanceId: string) =>
    Object.fromEntries(
      (await queryClient<{ key: string; value: string }[]>`
        SELECT key, value FROM instance_skill_env WHERE instance_id = ${instanceId}`).map((r) => [r.key, r.value]),
    );

  async function createAgentWithUrls(suffix: string) {
    const source = await createAgent(suffix);
    await setSecret(source.id, "itest_crm_base_url", "https://bob:url-password@crm.example.test/api");
    await setSecret(source.id, "itest_crm_callback_url", "https://crm.example.test/cb?api_key=url-key&project=demo");
    await setSecret(source.id, "itest_crm_store_url", "mongodb://bob:url-password@h1:27017,h2:27017/db");
    await setSecret(source.id, "itest_crm_region", "eu-west");
    await queryClient`
      INSERT INTO instance_skill_env (instance_id, skill_slug, key, value, encrypted) VALUES
        (${source.id}, 'itest-skill', 'HOOK_URL', 'https://bob:url-password@hooks.example.test/x', false),
        (${source.id}, 'itest-skill', 'MODE', 'fast', false)`;
    return source;
  }

  it("should_leave_the_credentials_of_parameter_and_variable_urls_out_and_ask_for_them_on_import", async () => {
    const source = await createAgentWithUrls("urls");

    const bundle = await exportInstance(source.slug);
    expect(JSON.stringify(bundle)).not.toMatch(/url-password|url-key/);

    const result = await importCopy(JSON.parse(JSON.stringify(bundle)));

    const copyId = asInstanceUuid(result.instanceId);
    expect(await getAllSecretsById(copyId)).toEqual({
      itest_crm_base_url: "https://crm.example.test/api",
      itest_crm_callback_url: "https://crm.example.test/cb?project=demo",
      itest_crm_store_url: "mongodb://h1:27017,h2:27017/db",
      itest_crm_region: "eu-west",
    });
    expect(await skillEnvOf(copyId)).toEqual({ HOOK_URL: "https://hooks.example.test/x", MODE: "fast" });
    expect(result.warnings.map((w) => w.message).sort()).toEqual([
      'Secret "itest_crm_base_url" imported — enter again in its URL: user name and password',
      'Secret "itest_crm_callback_url" imported — enter again in its URL: api_key',
      'Secret "itest_crm_store_url" imported — enter again in its URL: user name and password',
      'Skill env "itest-skill.HOOK_URL" imported — enter again in its URL: user name and password',
    ]);
  });

  it("should_keep_the_target_s_own_url_values_on_overwrite_and_not_ask_for_them", async () => {
    const source = await createAgentWithUrls("urls-ow-source");
    const target = await createAgent("urls-ow-target");
    await setSecret(target.id, "itest_crm_base_url", "https://own:own-password@own.example.test/api");
    await queryClient`
      INSERT INTO instance_skill_env (instance_id, skill_slug, key, value, encrypted) VALUES
        (${target.id}, 'itest-skill', 'HOOK_URL', 'https://own:own-password@own.example.test/x', false),
        (${target.id}, 'itest-skill', 'MODE', 'slow', false)`;

    const result = await importOverwriteInstance(target.slug, await exportInstance(source.slug));

    expect(await getAllSecretsById(target.id)).toMatchObject({
      itest_crm_base_url: "https://own:own-password@own.example.test/api",
      itest_crm_callback_url: "https://crm.example.test/cb?project=demo",
    });
    expect(await skillEnvOf(target.id)).toEqual({ HOOK_URL: "https://own:own-password@own.example.test/x", MODE: "fast" });
    expect(result.warnings.map((w) => w.message).sort()).toEqual([
      'Secret "itest_crm_callback_url" imported — enter again in its URL: api_key',
      'Secret "itest_crm_store_url" imported — enter again in its URL: user name and password',
    ]);
  });

  it("should_replace_a_parameter_on_overwrite_and_leave_the_target_credential_alone", async () => {
    const source = await createAgent("ow-source");
    await queryClient`UPDATE instances SET thinking_level = 'max' WHERE id = ${source.id}`;
    await setSecret(source.id, "itest_crm_base_url", "https://new.example.test");

    const target = await createAgent("ow-target");
    await setSecret(target.id, "itest_crm_base_url", "https://old.example.test");
    await setSecret(target.id, "itest_crm_api_key", "target-credential");

    await importOverwriteInstance(target.slug, await exportInstance(source.slug));

    const [row] = await queryClient<{ thinking_level: string }[]>`
      SELECT thinking_level FROM instances WHERE id = ${target.id}`;
    expect(row.thinking_level).toBe("max");
    expect(await getAllSecretsById(target.id)).toEqual({
      itest_crm_base_url: "https://new.example.test",
      itest_crm_api_key: "target-credential",
    });
  });

  it("should_carry_the_attachment_storage_choice_and_keep_the_target_s_own_when_an_older_bundle_has_none", async () => {
    const source = await createAgent("att-source");
    const target = await createAgent("att-target");
    await queryClient`UPDATE instances SET attachment_storage_enabled = true WHERE id IN (${source.id}, ${target.id})`;

    const bundle = await exportInstance(source.slug);
    expect(bundle.instance.attachmentStorageEnabled).toBe(true);
    // A bundle from before the switch existed.
    const legacy = structuredClone(bundle);
    delete (legacy.instance as { attachmentStorageEnabled?: boolean }).attachmentStorageEnabled;

    const stored = async (slug: string) =>
      (await queryClient<{ on: boolean }[]>`SELECT attachment_storage_enabled AS on FROM instances WHERE slug = ${slug}`)[0]?.on;

    await importOverwriteInstance(target.slug, legacy);
    expect(await stored(target.slug)).toBe(true);

    expect(await stored((await importCopy(legacy)).slug)).toBe(false);
    expect(await stored((await importCopy(bundle)).slug)).toBe(true);
  });

  it("should_copy_the_langsmith_region_and_workspace_and_leave_those_of_an_overwritten_agent_s_own_key", async () => {
    const source = await createAgent("lsr-source");
    const target = await createAgent("lsr-target");
    const theirs = "7d3c1f0a-5b1e-4c55-9a53-0c1f6f1e2b3d";
    const own = "05d1d6ad-f36f-4dbc-bd56-6ffb78cebecc";
    await queryClient`UPDATE instances SET langsmith_region = 'eu', langsmith_workspace_id = ${theirs} WHERE id = ${source.id}`;
    await queryClient`UPDATE instances SET langsmith_region = 'apac', langsmith_workspace_id = ${own} WHERE id = ${target.id}`;

    const bundle = await exportInstance(source.slug);
    const legacy = structuredClone(bundle);
    delete legacy.instance.langsmithRegion;
    delete legacy.instance.langsmithWorkspaceId;

    const stored = async (slug: string) =>
      (await queryClient<{ region: string; ws: string | null }[]>`SELECT langsmith_region AS region, langsmith_workspace_id AS ws FROM instances WHERE slug = ${slug}`)[0];

    await importOverwriteInstance(target.slug, bundle);
    expect(await stored(target.slug)).toEqual({ region: "apac", ws: own });

    expect(await stored((await importCopy(legacy)).slug)).toEqual({ region: "us", ws: null });
    expect(await stored((await importCopy(bundle)).slug)).toEqual({ region: "eu", ws: theirs });
  });

  it("should_normalise_the_context_field_mapping_and_refuse_one_the_panel_would_refuse", async () => {
    const source = await createAgent("map-source");
    const target = await createAgent("map-target");
    await queryClient`UPDATE instances SET web_context_field_mapping = '{"phone":"caller.phone"}'::jsonb WHERE id = ${target.id}`;
    const bundle = await exportInstance(source.slug);
    const mapping = async (slug: string) =>
      (await queryClient<{ m: Record<string, string> }[]>`SELECT web_context_field_mapping AS m FROM instances WHERE slug = ${slug}`)[0]?.m;

    // Whitespace and an editor's blank row, as the PATCH normalises them.
    const messy = structuredClone(bundle);
    messy.instance.webContextFieldMapping = { "  phone ": " customer.phone ", "": "ignored" };
    expect(await mapping((await importCopy(messy)).slug)).toEqual({ phone: "customer.phone" });

    // An empty path segment: the PATCH answers 400, so the import fails and writes nothing.
    const invalid = structuredClone(bundle);
    invalid.instance.webContextFieldMapping = { phone: "customer..phone" };
    await expect(importOverwriteInstance(target.slug, invalid)).rejects.toThrow(/webContextFieldMapping/);
    expect(await mapping(target.slug)).toEqual({ phone: "caller.phone" });
    await expect(importCopy(invalid)).rejects.toThrow(/webContextFieldMapping/);
  });

  it("should_import_back_every_setting_the_settings_page_accepts", async () => {
    const settings = {
      name: "n".repeat(255),
      description: "Books visits",
      status: "s".repeat(20),
      provider: "anthropic",
      model: "claude-sonnet-5",
      memoryEnabled: true,
      knowledgeEnabled: true,
      langsmithEnabled: true,
      langsmithProject: "traces",
      langsmithRegion: "eu",
      langsmithWorkspaceId: "7d3c1f0a-5b1e-4c55-9a53-0c1f6f1e2b3d",
      authEnabled: false,
      thinkingEnabled: true,
      thinkingLevel: "xhigh",
      temperature: 0.7,
      fastMode: true,
      stateInPromptEnabled: true,
      datetimeInjectionEnabled: false,
      datetimeTimezone: "Europe/Rome",
      datetimeLocale: "it-IT",
      dedupSimilarityThreshold: 0.75,
      messageSoftDebounceMs: 0,
      messageTypingDelayMs: 250,
      messageMaxRestarts: 1,
      cacheEnabled: false,
      cacheTtl: "5m",
      cacheUserTurn: true,
      intermediateText: "progress",
      a2aEnabled: true,
      toolResultsInHistoryEnabled: true,
      toolHistoryReplay: "exact",
      debugEnabled: true,
      attachmentStorageEnabled: true,
      sttProvider: "deepgram",
      embeddingProvider: "openai",
      optoutEnabled: true,
      optoutStopKeywords: ["Stop", "Basta"],
      optoutResumeKeywords: ["Riprendi"],
      optoutClosingMessage: "Bye",
      optoutResumeMessage: "Hello again",
      optoutInjectPromptHint: false,
      webContextFieldMapping: { phone: "customer.phone" },
    };
    // The icon has its own route, and its own round trip above.
    expect(Object.keys(settings).sort()).toEqual(UPDATABLE_INSTANCE_KEYS.filter((key) => key !== "icon").sort());
    const source = await createAgent("all-settings");
    await updateAgentSettings(source.slug, PatchInstanceSchema.parse(settings));

    const result = await importCopy(JSON.parse(JSON.stringify(await exportInstance(source.slug))));

    expect(await findInstanceBySlug(asInstanceSlug(result.slug))).toMatchObject(settings);
  });

  it("should_refuse_an_invalid_setting_on_both_paths_before_anything_is_written", async () => {
    const target = await createAgent("refused-target");
    const bundle = await exportInstance((await createAgent("refused-source")).slug);
    const invalid = { ...bundle, instance: { ...bundle.instance, description: "changed", datetimeTimezone: "Mars/Olympus" } };

    await expect(importOverwriteInstance(target.slug, invalid)).rejects.toThrow(/datetimeTimezone/);
    expect((await findInstanceBySlug(target.slug))?.description).toBeNull();

    const slug = `${MARKER}-refused-new`;
    await expect(
      importNewInstance({ ...invalid, instance: { ...invalid.instance, slug } }, orgId),
    ).rejects.toThrow(/datetimeTimezone/);
    expect(await findInstanceBySlug(asInstanceSlug(slug))).toBeUndefined();
  });

  it("should_store_the_temperature_and_the_opt_out_words_as_the_settings_page_stores_them", async () => {
    const bundle = await exportInstance((await createAgent("normalised")).slug);
    const result = await importCopy({
      ...bundle,
      instance: { ...bundle.instance, temperature: 9, optoutStopKeywords: [" STOP ", "stop", ""] },
    });

    expect(await findInstanceBySlug(asInstanceSlug(result.slug))).toMatchObject({ temperature: 2, optoutStopKeywords: ["STOP"] });
  });
});
