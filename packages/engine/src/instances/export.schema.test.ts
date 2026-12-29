// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { exportInstanceDataSchema, exportScheduledTaskSchema, instanceBundleSchema, INSTANCE_BUNDLE_VERSION } from "./export.schema.js";
import { instanceSettingsSchema } from "./instance-settings.schema.js";

// A minimal legacy 1.0 bundle: only the fields the original format carried.
// New fields are absent — the schema must default them so old exports still
// import cleanly.
function legacyV1Bundle() {
  return {
    version: "1.0",
    exportedAt: "2026-05-01T00:00:00.000Z",
    type: "instance",
    instance: {
      slug: "acme",
      name: "Acme",
      description: null,
      status: "active",
      provider: "openai",
      model: "gpt-4o",
      memoryEnabled: true,
      knowledgeEnabled: false,
      langsmithEnabled: false,
      authEnabled: false,
      prompts: [],
      skills: [],
      manualTools: [],
      secrets: [],
      channels: [{ channelType: "telegram", enabled: true }],
      skillEnv: [],
      room: null,
      eventSources: [
        {
          name: "src",
          sourceType: "generic",
          enabled: true,
          definitions: [
            {
              name: "def",
              matchingPrompt: "m",
              interpretationPrompt: "i",
              enabled: true,
            },
          ],
        },
      ],
    },
  };
}

it("imports model ids up to 200 characters", () => {
  const bundle = legacyV1Bundle();
  bundle.instance.model = "m".repeat(200);
  expect(instanceBundleSchema.parse(bundle).instance.model).toBe(bundle.instance.model);
  bundle.instance.model += "m";
  expect(instanceBundleSchema.safeParse(bundle).success).toBe(false);
});

describe("instanceBundleSchema agent settings", () => {
  it.each<[string, unknown]>([
    ["name", ""],
    ["name", "   "],
    ["name", "n".repeat(256)],
    ["cacheTtl", "2h"],
    ["icon", "https://example.test/icon.png"],
    ["icon", `data:image/png;base64,${"QUJD".repeat(10)}`],
    ["status", ""],
    ["status", "s".repeat(21)],
    ["thinkingLevel", "extreme"],
    ["datetimeTimezone", "Mars/Olympus"],
    ["datetimeTimezone", ""],
    ["datetimeLocale", "not a locale"],
    ["datetimeLocale", ""],
    ["embeddingProvider", ""],
    ["embeddingDim", 1536.5],
    ["embeddingDim", 0],
    ["optoutStopKeywords", []],
    ["optoutStopKeywords", ["  "]],
    ["optoutResumeKeywords", [""]],
    ["webContextFieldMapping", { phone: "customer..phone" }],
  ])("refuses %s = %j and names the field", (field, value) => {
    const bundle = legacyV1Bundle() as { instance: Record<string, unknown> };
    bundle.instance[field] = value;

    const parsed = instanceBundleSchema.safeParse(bundle);

    expect(new Set(parsed.error?.issues.map((issue) => issue.path.join(".")))).toEqual(new Set([`instance.${field}`]));
  });

  it("takes every setting from the definition the settings page uses", () => {
    // A rule written a second time here would drift from the PATCH one unnoticed.
    const ownRule: string[] = [];
    for (const [key, setting] of Object.entries(instanceSettingsSchema.shape)) {
      let field = (exportInstanceDataSchema.shape as Record<string, z.ZodType>)[key];
      while (field !== setting && (field instanceof z.ZodDefault || field instanceof z.ZodOptional || field instanceof z.ZodCatch)) {
        field = field.unwrap() as z.ZodType;
      }
      if (field !== setting) ownRule.push(key);
    }
    expect(ownRule).toEqual([]);
  });
});

describe("instanceBundleSchema sttProvider", () => {
  it("reads a transcription provider the runtime does not know as off, as the runtime does", () => {
    // An older release stored any value it was sent; such an agent ran with transcription off.
    const bundle = legacyV1Bundle() as { instance: Record<string, unknown> };
    bundle.instance.sttProvider = "openia";

    expect(instanceBundleSchema.parse(bundle).instance.sttProvider).toBe("disabled");
  });

  it("accepts every setting the runtime reads", () => {
    for (const sttProvider of ["openai", "aws", "deepgram", "disabled"]) {
      const bundle = legacyV1Bundle() as { instance: Record<string, unknown> };
      bundle.instance.sttProvider = sttProvider;

      expect(instanceBundleSchema.parse(bundle).instance.sttProvider).toBe(sttProvider);
    }
  });
});

describe("instanceBundleSchema back-compat", () => {
  it("accepts parameters and variables with and without the removed URL credentials", () => {
    const bundle = legacyV1Bundle();
    const instance = {
      ...bundle.instance,
      secrets: [
        { key: "a", configured: true, value: "x" },
        { key: "b", configured: true, value: "x", removedUrlCredentials: ["api_key"] },
      ],
      skillEnv: [
        { skillSlug: "s", key: "A", encrypted: false, value: "x" },
        { skillSlug: "s", key: "B", encrypted: false, value: "x", removedUrlCredentials: ["api_key"] },
      ],
    };

    const parsed = instanceBundleSchema.parse({ ...bundle, instance }).instance;

    expect(parsed.secrets).toEqual(instance.secrets);
    expect(parsed.skillEnv).toEqual(instance.skillEnv);
  });

  it("should_parse_a_legacy_1.0_bundle_and_default_the_new_fields", () => {
    const parsed = instanceBundleSchema.parse(legacyV1Bundle());
    const inst = parsed.instance;

    // New behaviour flags default to the column defaults.
    expect(inst.thinkingEnabled).toBe(false);
    expect(inst.stateInPromptEnabled).toBe(false);
    expect(inst.toolResultsInHistoryEnabled).toBe(false);
    expect(inst.debugEnabled).toBe(false);
    expect(inst.sttProvider).toBe("openai");
    expect(inst.embeddingProvider).toBe("openai");
    // No default here: the import takes the embedder's own.
    expect(inst.embeddingDim).toBeUndefined();
    expect(inst.langsmithProject).toBeNull();
    expect(inst.langsmithRegion).toBeUndefined();

    // Opt-out config defaults.
    expect(inst.optoutEnabled).toBe(false);
    expect(inst.optoutStopKeywords).toEqual(["STOP"]);
    expect(inst.optoutResumeKeywords).toEqual(["START"]);
    expect(inst.optoutInjectPromptHint).toBe(true);

    // New collections default to empty.
    expect(inst.hooks).toEqual([]);

    // Legacy channel without config defaults to an empty config object.
    expect(inst.channels[0]?.config).toEqual({});

    // Legacy event definition gets the routing defaults.
    const def = inst.eventSources[0]?.definitions[0];
    expect(def?.action).toBe("backlog");
    expect(def?.contextPrompt).toBeNull();
    expect(def?.outboundChannel).toBeNull();
    expect(def?.outboundTarget).toBeNull();
  });

  it("defaults temperature to null for legacy bundles", () => {
    const parsed = instanceBundleSchema.parse({ ...legacyV1Bundle() });
    expect(parsed.instance.temperature).toBeNull();
  });
  it("preserves temperature when present", () => {
    const bundle = legacyV1Bundle();
    (bundle.instance as Record<string, unknown>).temperature = 0.4;
    const parsed = instanceBundleSchema.parse(bundle);
    expect(parsed.instance.temperature).toBe(0.4);
  });

  it("should_accept_the_current_1.1_version_literal", () => {
    const bundle = legacyV1Bundle();
    bundle.version = INSTANCE_BUNDLE_VERSION;
    expect(() => instanceBundleSchema.parse(bundle)).not.toThrow();
  });

  it("should_reject_an_unknown_version", () => {
    const bundle = legacyV1Bundle();
    (bundle as { version: string }).version = "2.0";
    expect(() => instanceBundleSchema.parse(bundle)).toThrow();
  });

  it("should_accept_the_1.2_version_literal", () => {
    const bundle = legacyV1Bundle();
    (bundle as { version: string }).version = "1.2";
    expect(() => instanceBundleSchema.parse(bundle)).not.toThrow();
  });

  it("should_default_mcpServers_to_empty_for_legacy_bundles", () => {
    const parsed = instanceBundleSchema.parse(legacyV1Bundle());
    expect(parsed.instance.mcpServers).toEqual([]);
  });

  it("should_round_trip_an_mcp_server_entry_on_a_1.2_bundle", () => {
    const bundle = legacyV1Bundle();
    (bundle as { version: string }).version = "1.2";
    (bundle.instance as Record<string, unknown>).mcpServers = [
      {
        slug: "github",
        name: "GitHub",
        url: "https://mcp.example.com",
        authMode: "static",
        enabled: false,
        config: { auth: { type: "bearer" } },
      },
    ];

    const parsed = instanceBundleSchema.parse(bundle);
    expect(parsed.instance.mcpServers[0]).toMatchObject({
      slug: "github",
      name: "GitHub",
      url: "https://mcp.example.com",
      authMode: "static",
      enabled: false,
    });
  });

  it("should_round_trip_hooks_and_channel_config_on_a_1.1_bundle", () => {
    const bundle = legacyV1Bundle();
    bundle.version = INSTANCE_BUNDLE_VERSION;
    (bundle.instance as Record<string, unknown>).hooks = [
      {
        event: "message_received",
        actionType: "tool",
        actionConfig: { toolName: "slackPostMessage", args: { channel: "#ops" } },
        enabled: true,
        position: 0,
        timeoutMs: 10_000,
      },
    ];
    bundle.instance.channels = [{ channelType: "agent", enabled: true, config: {} } as never];

    const parsed = instanceBundleSchema.parse(bundle);
    expect(parsed.instance.hooks[0]?.actionConfig).toMatchObject({
      toolName: "slackPostMessage",
    });
    expect(parsed.instance.channels[0]?.channelType).toBe("agent");
  });
});

it("preserves a custom scheduled-task deadline and defaults older bundles to null", () => {
  const legacyTask = {
    name: "digest",
    description: null,
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    prompt: "Summarize",
    outboundChannel: null,
    outboundTarget: null,
    keepHistory: false,
    deleteAfterRun: false,
    maxRetries: 3,
    createdBy: null,
  };

  expect(exportScheduledTaskSchema.parse(legacyTask).maxRunMs).toBeNull();
  expect(exportScheduledTaskSchema.parse({ ...legacyTask, maxRunMs: 45_000 }).maxRunMs).toBe(45_000);
});

// stripSensitiveKeys now has its own module + test file: see
// channel-config-sanitize.ts / channel-config-sanitize.test.ts.

describe("scheduled task schedule in a bundle", () => {
  const task = (schedule: unknown) => ({
    name: "poll",
    description: null,
    enabled: true,
    schedule,
    prompt: "Check",
    outboundChannel: null,
    outboundTarget: null,
    keepHistory: false,
    deleteAfterRun: false,
    maxRetries: 3,
    createdBy: null,
  });

  it("accepts an interval shorter than new schedules may declare, as one already stored", () => {
    // Earlier releases accepted any interval: an agent exported from one must import again.
    expect(exportScheduledTaskSchema.parse(task({ type: "interval", everyMs: 30_000 })).schedule)
      .toEqual({ type: "interval", everyMs: 30_000 });
  });

  it("refuses an interval that never advances", () => {
    for (const everyMs of [0, -1_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(exportScheduledTaskSchema.safeParse(task({ type: "interval", everyMs })).success).toBe(false);
    }
  });
});
