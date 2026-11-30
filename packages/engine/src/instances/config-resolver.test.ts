// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unit tests for packages/engine/src/instances/config-resolver.ts
 *
 * Tests: resolveInstanceConfig (cache miss, cache hit, cache expired,
 * instance not found, instance found), invalidateInstanceConfigCache,
 * invalidateAllInstanceConfigCache.
 *
 * Uses vi.useFakeTimers() to control TTL behaviour.
 */

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const { mockFindInstanceBySlug, mockGetAllSecretsById } = vi.hoisted(() => ({
  mockFindInstanceBySlug: vi.fn(),
  mockGetAllSecretsById: vi.fn(),
}));

vi.mock("./store.js", () => ({
  findInstanceBySlug: mockFindInstanceBySlug,
}));

vi.mock("./secrets.store.js", () => ({
  getAllSecretsById: mockGetAllSecretsById,
  SECRET_KEYS: {
    OPENAI_API_KEY: "openai_api_key",
    ANTHROPIC_API_KEY: "anthropic_api_key",
    AWS_PROVIDER_ACCESS_KEY_ID: "aws_provider_access_key_id",
    AWS_PROVIDER_SECRET_ACCESS_KEY: "aws_provider_secret_access_key",
    AWS_PROVIDER_REGION: "aws_provider_region",
    LANGSMITH_API_KEY: "langsmith_api_key",
    AUTH_API_KEY: "auth_api_key",
    TAVILY_API_KEY: "tavily_api_key",
    DEEPGRAM_API_KEY: "deepgram_api_key",
  },
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------
import {
  resolveInstanceConfig,
  invalidateInstanceConfigCache,
  invalidateAllInstanceConfigCache,
} from "./config-resolver.js";
import { asInstanceSlug } from "./identifiers.js";
import { resolveInstanceMeta } from "./instance-meta.js";
import {
  DEFAULT_DATETIME_LOCALE,
  DEFAULT_DATETIME_TIMEZONE,
  DEFAULT_DEDUP_SIMILARITY_THRESHOLD,
  DEFAULT_MESSAGE_TIMINGS,
} from "./agent-settings.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const fakeInstance = {
  id: "uuid-1",
  slug: "default",
  name: "Default Assistant",
  description: "A default assistant",
  status: "active",
  provider: "openai",
  model: "gpt-4o",
  memoryEnabled: true,
  knowledgeEnabled: false,
  langsmithEnabled: true,
  langsmithProject: "my-project",
  authEnabled: true,
  thinkingEnabled: false,
  stateInPromptEnabled: false,
  webContextFieldMapping: { phone: "caller.phone" },
  cacheEnabled: true,
  cacheTtl: "1h",
  // Not the column default: proves the row's value reaches cacheConfig.userTurn.
  cacheUserTurn: true,
  a2aEnabled: true,
  toolResultsInHistoryEnabled: false,
  toolHistoryReplay: "compact",
  debugEnabled: false,
  attachmentStorageEnabled: true,
  icon: null,
  sttProvider: "openai",
  optoutEnabled: false,
  optoutStopKeywords: ["STOP"],
  optoutResumeKeywords: ["START"],
  optoutClosingMessage: null,
  optoutResumeMessage: null,
  optoutInjectPromptHint: true,
  createdAt: new Date("2025-01-01"),
  updatedAt: new Date("2025-01-01"),
};

const fakeSecrets: Record<string, string> = {
  openai_api_key: "sk-openai-test",
  anthropic_api_key: "sk-anthropic-test",
  langsmith_api_key: "ls-key-test",
  auth_api_key: "auth-key-test",
  tavily_api_key: "tvly-key-test",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("instances/config-resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    // Clear internal cache between tests
    invalidateAllInstanceConfigCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -----------------------------------------------------------------------
  // Instance not found
  // -----------------------------------------------------------------------
  describe("when instance is not found", () => {
    it("returns a minimal config with safe defaults", async () => {
      mockFindInstanceBySlug.mockResolvedValue(undefined);

      const config = await resolveInstanceConfig(asInstanceSlug("nonexistent"));

      expect(config).toEqual({
        provider: undefined,
        model: undefined,
        apiKeys: {},
        secrets: {},
        langsmith: { enabled: false, project: null },
        authEnabled: false,
        memoryEnabled: false,
        knowledgeEnabled: false,
        thinkingEnabled: false,
        thinkingLevel: "medium",
        temperature: null,
        fastMode: false,
        stateInPromptEnabled: false,
        webContextFieldMapping: {},
        datetimeInjectionEnabled: true,
        // The six behaviours that moved off the environment. Resolved, so the
        // config carries values rather than nulls; the row declares none here, so
        // each is the shipped default — asserted against the exported constants
        // rather than a literal, because the datetime defaults come from the
        // runtime's zone and locale.
        datetime: { timezone: DEFAULT_DATETIME_TIMEZONE, locale: DEFAULT_DATETIME_LOCALE },
        dedupSimilarityThreshold: DEFAULT_DEDUP_SIMILARITY_THRESHOLD,
        messageTimings: DEFAULT_MESSAGE_TIMINGS,
        cacheConfig: { enabled: true, ttl: "1h", userTurn: false },
        intermediateText: null,
        a2aEnabled: false,
        toolResultsInHistoryEnabled: false,
        toolHistoryReplay: "compact",
        debugEnabled: false,
        attachmentStorageEnabled: false,
        optout: {
          enabled: false,
          stopKeywords: ["STOP"],
          resumeKeywords: ["START"],
          closingMessage: null,
          resumeMessage: null,
          injectPromptHint: true,
        },
        stt: { provider: "disabled", credentials: {} },
      });
      expect(mockFindInstanceBySlug).toHaveBeenCalledWith("nonexistent");
      expect(mockGetAllSecretsById).not.toHaveBeenCalled();
    });
  });

  // -----------------------------------------------------------------------
  // Instance found — full config assembly
  // -----------------------------------------------------------------------
  describe("when instance is found", () => {
    it("assembles the full config from instance + secrets", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(config).toEqual({
        provider: "openai",
        model: "gpt-4o",
        apiKeys: {
          openai: "sk-openai-test",
          anthropic: "sk-anthropic-test",
          // bedrock secrets are absent from fakeSecrets → resolver returns undefined for each
          bedrock_access_key_id: undefined,
          bedrock_secret_access_key: undefined,
          bedrock_region: undefined,
          nebius: undefined,
        },
        secrets: fakeSecrets,
        langsmith: {
          enabled: true,
          project: "my-project",
          apiKey: "ls-key-test",
        },
        instanceId: fakeInstance.id,
        authEnabled: true,
        authApiKey: "auth-key-test",
        memoryEnabled: true,
        knowledgeEnabled: false,
        // gpt-4o is not thinking-capable, so the gate keeps thinking off even
        // if the persisted preference were true. The fixture has it false.
        thinkingEnabled: false,
        thinkingLevel: "medium",
        // fakeInstance has no temperature field → clampTemperature(undefined) = null,
        // but gpt-4o supports temperature so the gate passes; null means "use provider default".
        temperature: null,
        stateInPromptEnabled: false,
        webContextFieldMapping: { phone: "caller.phone" },
        // Same three as above: the fixture row declares none of the six, so each
        // resolves to the deployment default.
        datetimeInjectionEnabled: undefined,
        datetime: { timezone: DEFAULT_DATETIME_TIMEZONE, locale: DEFAULT_DATETIME_LOCALE },
        dedupSimilarityThreshold: DEFAULT_DEDUP_SIMILARITY_THRESHOLD,
        messageTimings: DEFAULT_MESSAGE_TIMINGS,
        cacheConfig: { enabled: true, ttl: "1h", userTurn: true },
        intermediateText: null,
        a2aEnabled: true,
        toolResultsInHistoryEnabled: false,
        toolHistoryReplay: "compact",
        debugEnabled: false,
        attachmentStorageEnabled: true,
        optout: {
          enabled: false,
          stopKeywords: ["STOP"],
          resumeKeywords: ["START"],
          closingMessage: null,
          resumeMessage: null,
          injectPromptHint: true,
        },
        stt: {
          provider: "openai",
          credentials: { openai: { apiKey: "sk-openai-test" } },
        },
      });
      expect(mockFindInstanceBySlug).toHaveBeenCalledWith("default");
      expect(mockGetAllSecretsById).toHaveBeenCalledWith("uuid-1");
    });

    it("preserves an explicit disabled sttProvider without falling back to openai", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        sttProvider: "disabled",
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(config.stt).toEqual({ provider: "disabled", credentials: {} });
    });

    it("reads an unknown sttProvider as disabled, so a typo never turns on paid transcription", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        sttProvider: "openia",
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(config.stt).toEqual({ provider: "disabled", credentials: {} });
    });

    it("handles null provider and model gracefully", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        provider: null,
        model: null,
      });
      mockGetAllSecretsById.mockResolvedValue({});

      const config = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(config.provider).toBeUndefined();
      expect(config.model).toBeUndefined();
      expect(config.apiKeys).toEqual({
        openai: undefined,
        anthropic: undefined,
      });
    });
  });

  // -----------------------------------------------------------------------
  // a2aEnabled passthrough
  // -----------------------------------------------------------------------
  describe("a2aEnabled", () => {
    it("should_surface_a2aEnabled_from_the_instance_row", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(cfg.a2aEnabled).toBe(true);
    });

    it("surfaces the agent's intermediateText policy", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fakeInstance, intermediateText: "discard" });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(cfg.intermediateText).toBe("discard");
    });

    it("treats an unknown stored intermediateText as unset rather than passing it on", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fakeInstance, intermediateText: "hide" });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(cfg.intermediateText).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // Cache miss → DB call
  // -----------------------------------------------------------------------
  describe("cache miss", () => {
    it("queries the database on first call", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      await resolveInstanceConfig(asInstanceSlug("default"));

      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(1);
      expect(mockGetAllSecretsById).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // Cache hit (within TTL) → no DB call
  // -----------------------------------------------------------------------
  describe("cache hit (within TTL)", () => {
    it("returns cached config without hitting the database", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const first = await resolveInstanceConfig(asInstanceSlug("default"));

      // Advance time, but stay within the 30s TTL
      vi.advanceTimersByTime(15_000);

      const second = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(first).toEqual(second);
      // DB should only be called once (the first call)
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(1);
      expect(mockGetAllSecretsById).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // Cache expired (after TTL) → re-queries DB
  // -----------------------------------------------------------------------
  describe("cache expired (after TTL)", () => {
    it("re-queries the database after 30 seconds", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      await resolveInstanceConfig(asInstanceSlug("default"));

      // Advance time past the 30s TTL
      vi.advanceTimersByTime(31_000);

      // Update mock to return different data
      const updatedSecrets = { ...fakeSecrets, openai_api_key: "sk-new-key" };
      mockGetAllSecretsById.mockResolvedValue(updatedSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("default"));

      expect(config.apiKeys.openai).toBe("sk-new-key");
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(2);
      expect(mockGetAllSecretsById).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // invalidateInstanceConfigCache
  // -----------------------------------------------------------------------
  describe("invalidateInstanceConfigCache", () => {
    it("forces a re-query for the invalidated slug", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      await resolveInstanceConfig(asInstanceSlug("default"));
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(1);

      invalidateInstanceConfigCache(asInstanceSlug("default"));

      await resolveInstanceConfig(asInstanceSlug("default"));
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(2);
    });

    it("does not affect other cached slugs", async () => {
      const otherInstance = { ...fakeInstance, id: "uuid-2", slug: "creative" };
      mockFindInstanceBySlug
        .mockResolvedValueOnce(fakeInstance)
        .mockResolvedValueOnce(otherInstance)
        .mockResolvedValueOnce(fakeInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      await resolveInstanceConfig(asInstanceSlug("default"));
      await resolveInstanceConfig(asInstanceSlug("creative"));

      invalidateInstanceConfigCache(asInstanceSlug("default"));

      // "creative" should still be cached
      await resolveInstanceConfig(asInstanceSlug("creative"));
      // "default" should re-query
      await resolveInstanceConfig(asInstanceSlug("default"));

      // findInstanceBySlug: 1 (default) + 1 (creative) + 1 (default re-query) = 3
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(3);
    });

    it("also drops the agent's meta, so a rename shows at once", async () => {
      mockFindInstanceBySlug
        .mockResolvedValueOnce({ ...fakeInstance, name: "Old name" })
        .mockResolvedValueOnce({ ...fakeInstance, name: "New name" });

      expect((await resolveInstanceMeta("default"))?.name).toBe("Old name");
      invalidateInstanceConfigCache(asInstanceSlug("default"));

      expect((await resolveInstanceMeta("default"))?.name).toBe("New name");
    });
  });

  // -----------------------------------------------------------------------
  // invalidateAllInstanceConfigCache
  // -----------------------------------------------------------------------
  describe("invalidateAllInstanceConfigCache", () => {
    it("forces re-queries for all slugs", async () => {
      const otherInstance = { ...fakeInstance, id: "uuid-2", slug: "creative" };
      mockFindInstanceBySlug
        .mockResolvedValueOnce(fakeInstance)
        .mockResolvedValueOnce(otherInstance)
        .mockResolvedValueOnce(fakeInstance)
        .mockResolvedValueOnce(otherInstance);
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      await resolveInstanceConfig(asInstanceSlug("default"));
      await resolveInstanceConfig(asInstanceSlug("creative"));

      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(2);

      invalidateAllInstanceConfigCache();

      await resolveInstanceConfig(asInstanceSlug("default"));
      await resolveInstanceConfig(asInstanceSlug("creative"));

      // Both should re-query: 2 (initial) + 2 (after clear) = 4
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(4);
    });
  });

  // -----------------------------------------------------------------------
  // Thinking gate (capability-gated runtime flag)
  // -----------------------------------------------------------------------
  describe("thinkingEnabled gate", () => {
    it("yields true when persisted preference and the model is capable", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "thinking-on",
        provider: "anthropic",
        model: "claude-sonnet-4-5-20250929",
        thinkingEnabled: true,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("thinking-on"));
      expect(config.thinkingEnabled).toBe(true);
    });

    it("yields false when persisted preference is true but model is not capable", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "thinking-stale",
        provider: "openai",
        model: "gpt-4o", // not thinking-capable
        thinkingEnabled: true,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("thinking-stale"));
      expect(config.thinkingEnabled).toBe(false);
    });

    it("yields false when persisted preference is false even on capable model", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "thinking-off",
        provider: "openai",
        model: "o3",
        thinkingEnabled: false,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("thinking-off"));
      expect(config.thinkingEnabled).toBe(false);
    });

    it("falls back to the standard tier when model is null and gates by that", async () => {
      // Anthropic standard tier is claude-sonnet-4-5-20250929 → thinking-capable.
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "thinking-default-anthropic",
        provider: "anthropic",
        model: null,
        thinkingEnabled: true,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("thinking-default-anthropic"));
      expect(config.thinkingEnabled).toBe(true);
    });

    it("yields false when both provider and model are null", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "thinking-no-model",
        provider: null,
        model: null,
        thinkingEnabled: true,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const config = await resolveInstanceConfig(asInstanceSlug("thinking-no-model"));
      expect(config.thinkingEnabled).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Temperature gate (capability-gated, null when unsupported)
  // -----------------------------------------------------------------------
  describe("temperature gate", () => {
    it("resolves a clamped temperature for a standard model", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "temp-standard",
        provider: "openai",
        model: "gpt-4o",
        thinkingEnabled: false,
        temperature: 0.3,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("temp-standard"));
      expect(cfg.temperature).toBe(0.3);
    });

    it("nulls temperature when the model is a reasoning model", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "temp-reasoning",
        provider: "openai",
        model: "o3",
        thinkingEnabled: false,
        temperature: 0.3,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("temp-reasoning"));
      expect(cfg.temperature).toBeNull();
    });

    it("nulls temperature when thinking is enabled", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fakeInstance,
        slug: "temp-thinking",
        provider: "anthropic",
        model: "claude-sonnet-4-5-20250929",
        thinkingEnabled: true,
        temperature: 0.3,
      });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const cfg = await resolveInstanceConfig(asInstanceSlug("temp-thinking"));
      expect(cfg.temperature).toBeNull();
    });
  });

  // -----------------------------------------------------------------------
  // A read an invalidation overtook
  // -----------------------------------------------------------------------
  describe("a read in flight when the agent's config is invalidated", () => {
    it("returns what it read but does not cache it, so the next read sees the write", async () => {
      let finishOldRead!: (row: typeof fakeInstance) => void;
      mockFindInstanceBySlug
        .mockReturnValueOnce(new Promise((resolve) => (finishOldRead = resolve)))
        .mockResolvedValueOnce({ ...fakeInstance, slug: "racy", model: "gpt-after-write" });
      mockGetAllSecretsById.mockResolvedValue(fakeSecrets);

      const inFlight = resolveInstanceConfig(asInstanceSlug("racy"));
      invalidateInstanceConfigCache(asInstanceSlug("racy"));
      finishOldRead({ ...fakeInstance, slug: "racy", model: "gpt-before-write" });

      expect((await inFlight).model).toBe("gpt-before-write");
      expect((await resolveInstanceConfig(asInstanceSlug("racy"))).model).toBe("gpt-after-write");
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(2);
    });
  });
});
