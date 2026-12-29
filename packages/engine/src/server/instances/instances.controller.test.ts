// SPDX-License-Identifier: AGPL-3.0-or-later

// Unit tests for InstancesController — covers the post-review guarantees:
//   #85: toInstanceDto whitelist (no leak of future schema fields)
//   #93: TOCTOU-free create (DB unique constraint, not pre-select)
//   #83: validateSlug applied to every :slug endpoint + length bound
//
// Dependencies are stubbed at the module boundary so we run pure controller
// logic without touching the DB.

const {
  mockFindInstanceBySlug,
  mockCreateInstance,
  mockUpdateInstance,
  mockDeleteInstance,
  mockListAllInstances,
  mockResolvePrincipalOrgId,
  mockSeedPrompts,
  mockSeedTools,
  mockSeedSkills,
  mockInvalidateCache,
  mockResolveEffectiveModelSelection,
  mockProviderConfigs,
  mockResetEmbeddings,
  mockCountMemories,
  mockCountDocuments,
} = vi.hoisted(() => ({
  mockFindInstanceBySlug: vi.fn(),
  mockCreateInstance: vi.fn(),
  mockUpdateInstance: vi.fn(),
  mockDeleteInstance: vi.fn(),
  mockListAllInstances: vi.fn(),
  mockResolvePrincipalOrgId: vi.fn(),
  mockSeedPrompts: vi.fn(),
  mockSeedTools: vi.fn(),
  mockSeedSkills: vi.fn(),
  mockResetEmbeddings: vi.fn(),
  mockCountMemories: vi.fn().mockResolvedValue(0),
  mockCountDocuments: vi.fn().mockResolvedValue(0),
  mockInvalidateCache: vi.fn(),
  mockResolveEffectiveModelSelection: vi.fn(
    (provider: string | null, model: string | null) => ({
      provider: provider ?? "openai",
      model: model ?? (provider === "anthropic" ? "claude-sonnet" : "gpt-4o"),
    }),
  ),
  mockProviderConfigs: {
    openai: {
      tiers: { fast: "gpt-4o-mini", standard: "gpt-4o", heavy: "o3" },
      models: {
        "gpt-4o-mini": { input: 0.15, output: 0.6 },
        "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
        "o3": { input: 2.0, output: 8.0 },
      },
    },
    anthropic: {
      tiers: { fast: "claude-sonnet-5-5", standard: "claude-sonnet-5-5", heavy: "claude-sonnet-5-5" },
      models: { "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 4, cacheWrite5m: 2.5 } },
    },
    bedrock: {
      tiers: { fast: "titan", standard: "titan", heavy: "titan" },
      models: { "openai.gpt-oss-120b-1:0": { input: 0.2, output: 0.79 } },
    },
  },
}));

vi.mock("../../instances/store.js", () => ({
  listAllInstances: mockListAllInstances,
  findInstanceBySlug: mockFindInstanceBySlug,
  createInstanceWithDefaults: mockCreateInstance,
  updateInstance: mockUpdateInstance,
  deleteInstance: mockDeleteInstance,
  resolvePrincipalOrgId: mockResolvePrincipalOrgId,
}));

vi.mock("../../instances/prompts.store.js", () => ({ seedInstancePrompts: mockSeedPrompts }));
vi.mock("../../instances/instance-tools.store.js", () => ({ seedInstanceTools: mockSeedTools }));
vi.mock("../../instances/instance-skills.store.js", () => ({ seedInstanceSkills: mockSeedSkills }));
vi.mock("../../instances/config-resolver.js", () => ({
  invalidateInstanceConfigCache: mockInvalidateCache,
  resolveEffectiveModelSelection: mockResolveEffectiveModelSelection,
}));
vi.mock("../../ai-gateway/config.js", () => ({
  providerConfigs: mockProviderConfigs,
  DEFAULT_PROVIDER: "openai",
  // The catalog prices these two fast; every other model has no fast mode.
  fastSupported: (_provider: string, model: string): boolean => model === "gpt-6.1-terra" || model === "claude-sonnet",
  isThinkingCapable: vi.fn().mockReturnValue(false),
  temperatureSupported: (provider: string, modelId: string, thinking: boolean): boolean => {
    if (provider === "openai" && /^(o[134]|gpt-5)/.test(modelId)) return false;
    // Under thinking, only open-weight reasoners (gpt-oss) keep a custom temperature.
    if (thinking) return /gpt-oss/i.test(modelId);
    return true;
  },
  clampTemperature: (value: number | null | undefined): number | null => {
    if (value == null || !Number.isFinite(value)) return null;
    return Math.min(2, Math.max(0, value));
  },
  cacheSupported: (provider: string, model: string): boolean =>
    provider === "bedrock" ? /anthropic|nova/.test(model) : provider !== "nebius",
  isReasoningAlwaysOn: (modelId: string): boolean => /gpt-oss/i.test(modelId),
  reasoningLevelsFor: (_provider: string, modelId: string): string[] =>
    /^(o[134]|gpt-5|claude|anthropic)/.test(modelId) ? ["low", "medium", "high"] : [],
}));
vi.mock("../../instances/icon-validator.js", () => ({ validateIconDataUri: vi.fn() }));
vi.mock("../../embeddings-gateway/provider-resolver.js", () => ({
  invalidateEmbeddingContext: vi.fn(),
}));
// Only the destructive reset is stubbed: deciding whether the embedding space
// changes, and to which dimension, is pure logic the controller relies on.
vi.mock(import("../../embeddings-gateway/embedding-reset.service.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resetEmbeddingSpace: mockResetEmbeddings,
}));
vi.mock("../../memory/index.js", () => ({ countMemories: mockCountMemories }));
vi.mock("../../knowledge/index.js", () => ({ countDocuments: mockCountDocuments }));
// Stub the memory-status helper so getBySlug/update never touch the DB
// (computeMemoryStatusFromInstance reads instance_secrets).
vi.mock("../memories/memory-status.js", () => ({
  computeMemoryStatusFromInstance: vi
    .fn()
    .mockResolvedValue({ needsOpenAIKey: false, canEnable: true }),
  computeEmbedderStatus: vi.fn().mockResolvedValue({ needsCredentials: false }),
}));

const { mockPrepareAttachmentCleanup, mockRunAttachmentCleanup, mockStopAllForInstance } = vi.hoisted(() => ({
  mockPrepareAttachmentCleanup: vi.fn(),
  mockRunAttachmentCleanup: vi.fn(async () => undefined),
  mockStopAllForInstance: vi.fn(async () => undefined),
}));
vi.mock("../../attachments/attachment-cleanup.js", () => ({ prepareAttachmentCleanup: mockPrepareAttachmentCleanup }));
vi.mock("../../channels/channel-manager.js", () => ({
  channelManager: { stopAllForInstance: mockStopAllForInstance, announceChange: vi.fn() },
}));

import { InstancesController } from "./instances.controller.js";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";

const fullInstance = {
  id: "uuid-1",
  slug: "test-one",
  name: "Test One",
  description: "A test",
  status: "active",
  provider: "openai",
  model: "gpt-4o-mini",
  embeddingProvider: "openai",
  embeddingDim: 1024,
  memoryEnabled: true,
  knowledgeEnabled: false,
  langsmithEnabled: false,
  langsmithProject: null,
  langsmithRegion: "us",
  langsmithWorkspaceId: null,
  authEnabled: true,
  thinkingEnabled: false,
  stateInPromptEnabled: false,
  toolResultsInHistoryEnabled: false,
  toolHistoryReplay: "compact",
  hasIcon: true,
  // Simulated internal field — must NOT leak through the DTO.
  internalSecretFlag: "sensitive",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-04-20T12:00:00Z"),
};

describe("InstancesController", () => {
  let controller: InstancesController;

  beforeEach(() => {
    // Reset, not clear: a test that stubs a wipe-worthy embedding switch or
    // queues a `…Once` must not decide what the next test sees.
    vi.resetAllMocks();
    mockCountMemories.mockResolvedValue(0);
    mockCountDocuments.mockResolvedValue(0);
    controller = new InstancesController();
  });

  // -------------------------------------------------------------------------
  // Org scoping — the aggregate list has no `:slug` for the guard to scope on,
  // so an unfiltered listAllInstances() enumerated every tenant's agents.
  // -------------------------------------------------------------------------
  describe("list — organization scoping", () => {
    const agentA = { ...fullInstance, slug: "agent-a" };
    const agentB = { ...fullInstance, slug: "agent-b" };

    beforeEach(() => {
      mockResolvePrincipalOrgId.mockImplementation(async (orgId?: string) => orgId ?? null);
      mockListAllInstances.mockImplementation(async (orgId?: string) =>
        orgId === "org-a" ? [agentA] : [agentA, agentB],
      );
    });

    it("should_not_expose_org_b_agents_when_an_org_a_caller_lists", async () => {
      const { instances } = await controller.list({
        userId: "u1",
        email: "a@example.com",
        principalType: "user",
        orgId: "org-a",
      });

      // Second argument is the addressed workspace; absent here, so undefined.
      expect(mockListAllInstances).toHaveBeenCalledWith("org-a", undefined);
      expect(instances.map((i) => i.slug)).toEqual(["agent-a"]);
    });

    it("should_return_no_agents_when_the_caller_organization_cannot_be_resolved", async () => {
      mockResolvePrincipalOrgId.mockResolvedValue(null);

      const { instances } = await controller.list(undefined);

      expect(instances).toEqual([]);
      // Fail closed: never fall through to the unscoped listing.
      expect(mockListAllInstances).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // #85 — DTO whitelist
  // -------------------------------------------------------------------------
  describe("toInstanceDto (#85)", () => {
    it("returns only whitelisted fields — future internal columns must not leak", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);

      const { instance } = await controller.getBySlug("test-one");

      // Every setting of `instanceSettingsSchema` is answered: before a new key is
      // added here, check that anyone who can read the agent may see it.
      const allowed = [
        "id", "slug", "name", "description", "status", "provider", "model", "effectiveProvider", "effectiveModel", "effectiveFastMode",
        "memoryEnabled", "knowledgeEnabled", "langsmithEnabled", "langsmithProject", "langsmithRegion", "langsmithWorkspaceId",
        "authEnabled", "thinkingEnabled", "thinkingLevel", "temperature", "fastMode", "stateInPromptEnabled", "datetimeInjectionEnabled",
        // The six that moved off the environment. On the allow-list because the
        // panel has to render what is set, and null has to stay visible as null.
        "datetimeTimezone", "datetimeLocale", "dedupSimilarityThreshold",
        "messageSoftDebounceMs", "messageTypingDelayMs", "messageMaxRestarts",
        "cacheEnabled", "cacheTtl", "cacheUserTurn", "intermediateText", "a2aEnabled", "toolResultsInHistoryEnabled", "toolHistoryReplay", "debugEnabled", "attachmentStorageEnabled", "sttProvider", "embeddingDim", "embeddingProvider", "icon", "createdAt", "updatedAt",
        "optoutEnabled", "optoutStopKeywords", "optoutResumeKeywords", "optoutClosingMessage", "optoutResumeMessage", "optoutInjectPromptHint", "webContextFieldMapping",
        // Derived status blocks, not columns: `memory` is gated on the memory
        // flag, `embedder` is not — which is why the Knowledge tab needs it.
        "memory", "embedder",
      ];

      expect(Object.keys(instance).sort()).toEqual(allowed.sort());
      // The leak canary must be excluded.
      expect("internalSecretFlag" in instance).toBe(false);
    });

    it("reports a stored cache lifetime the runtime does not know as the hour it runs with, so a client can send it back", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, cacheTtl: "2h" });

      expect((await controller.getBySlug("test-one")).instance.cacheTtl).toBe("1h");
    });

    it("reports the provider and model used by the runtime when overrides are empty", async () => {
      mockFindInstanceBySlug.mockResolvedValue({
        ...fullInstance,
        provider: null,
        model: null,
      });

      const { instance } = await controller.getBySlug("test-one");

      expect(instance).toMatchObject({
        provider: null,
        model: null,
        effectiveProvider: "openai",
        effectiveModel: "gpt-4o",
      });
    });

    it("should_report_fast_mode_as_off_when_the_effective_model_has_no_fast_mode", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, provider: "openai", model: "gpt-4o", fastMode: true });

      const { instance } = await controller.getBySlug("test-one");

      // The stored choice stays visible; what runs is told apart.
      expect(instance).toMatchObject({ fastMode: true, effectiveFastMode: false });
    });

    it("should_report_fast_mode_as_on_when_the_effective_model_runs_fast", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, provider: "openai", model: "gpt-6.1-terra", fastMode: true });

      const { instance } = await controller.getBySlug("test-one");

      expect(instance).toMatchObject({ fastMode: true, effectiveFastMode: true });
    });

    it("should_report_fast_mode_from_the_standard_tier_model_when_the_agent_has_no_model", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, provider: "anthropic", model: null, fastMode: true });

      const { instance } = await controller.getBySlug("test-one");

      expect(instance).toMatchObject({ model: null, effectiveModel: "claude-sonnet", effectiveFastMode: true });
    });

    it("emits icon as a URL + cache-busting query, never as the raw data URI", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);

      const { instance } = await controller.getBySlug("test-one");

      expect(instance.icon).toBe(
        `/api/instances/test-one/icon?v=${fullInstance.updatedAt.getTime()}`,
      );
      expect(instance.icon).not.toMatch(/^data:/);
    });

    it("icon is null when the instance has no icon stored", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, hasIcon: false });

      const { instance } = await controller.getBySlug("test-one");

      expect(instance.icon).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // #93 — TOCTOU-free create (DB unique constraint)
  // -------------------------------------------------------------------------
  describe("create (#93)", () => {
    // Creating an agent needs an owning organization; these cases are about the
    // duplicate-slug mapping, so give them a resolvable one by default. The
    // unresolvable case has its own test below.
    beforeEach(() => {
      mockResolvePrincipalOrgId.mockResolvedValue("org-a");
    });

    it("should_reject_with_400_when_the_caller_organization_cannot_be_resolved", async () => {
      // A principal with no org claim on a multi-org deployment: a caller-side
      // condition, so a 400 — never a 500, and never the seed workspace.
      mockResolvePrincipalOrgId.mockResolvedValue(null);

      await expect(
        controller.create({ slug: "orphan", name: "Orphan" }),
      ).rejects.toThrow(BadRequestException);
      expect(mockCreateInstance).not.toHaveBeenCalled();
    });

    it("does NOT pre-query for existence — only inserts", async () => {
      mockCreateInstance.mockResolvedValue({ ...fullInstance, slug: "new-one" });
      mockSeedPrompts.mockResolvedValue(undefined);
      mockSeedTools.mockResolvedValue(undefined);
      mockSeedSkills.mockResolvedValue(undefined);

      await controller.create({ slug: "new-one", name: "New" });

      // No read-before-write: findInstanceBySlug must never be called during create.
      expect(mockFindInstanceBySlug).not.toHaveBeenCalled();
      expect(mockCreateInstance).toHaveBeenCalledTimes(1);
    });

    it("maps PostgreSQL 23505 to ConflictException", async () => {
      const uniqueViolation = Object.assign(new Error("duplicate key"), { code: "23505" });
      mockCreateInstance.mockRejectedValue(uniqueViolation);

      await expect(
        controller.create({ slug: "dup", name: "Dup" }),
      ).rejects.toThrow(ConflictException);
    });

    it("answers a slug in a deleted agent's quarantine with its own code and when it frees up", async () => {
      const { AgentSlugQuarantinedError } = await import("../../instances/slug-quarantine.js");
      mockCreateInstance.mockRejectedValue(new AgentSlugQuarantinedError("freed", new Date("2026-12-03T09:15:00.000Z")));

      const refusal = await controller.create({ slug: "freed", name: "Freed" }).catch((err: unknown) => err);

      expect(refusal).toBeInstanceOf(ConflictException);
      expect((refusal as ConflictException).getResponse()).toMatchObject({
        statusCode: 409,
        code: "agent_slug_quarantined",
        reusableAt: "2026-12-03T09:15:00.000Z",
      });
    });

    it("maps Drizzle-wrapped PostgreSQL 23505 (on .cause) to ConflictException", async () => {
      // Drizzle 0.45 / postgres-js shape: top-level Error with .cause set to the
      // driver PostgresError. The SQLSTATE code lives on .cause, not on top.
      const driverError = Object.assign(new Error("duplicate key value violates unique constraint"), {
        code: "23505",
      });
      const wrapped = Object.assign(new Error("Failed query: insert into instances ..."), {
        cause: driverError,
      });
      mockCreateInstance.mockRejectedValue(wrapped);

      await expect(
        controller.create({ slug: "dup-wrapped", name: "Dup" }),
      ).rejects.toThrow(ConflictException);
    });

    it("should_create_the_agent_in_the_caller_organization_when_a_principal_is_present", async () => {
      mockCreateInstance.mockResolvedValue({ ...fullInstance, slug: "new-one" });
      mockResolvePrincipalOrgId.mockImplementation(async (orgId?: string) => orgId ?? null);

      await controller.create(
        // A hostile body cannot pick the target organization: the value from the
        // principal is applied last.
        { slug: "new-one", name: "New", orgId: "org-victim" } as never,
        { userId: "u1", email: "b@example.com", principalType: "user", orgId: "org-b" },
      );

      expect(mockCreateInstance).toHaveBeenCalledWith(
        expect.objectContaining({ slug: "new-one", orgId: "org-b" }),
      );
    });

    it("propagates non-unique-violation errors unchanged", async () => {
      mockCreateInstance.mockRejectedValue(new Error("some other db failure"));

      await expect(
        controller.create({ slug: "ok-slug", name: "Ok" }),
      ).rejects.toThrow("some other db failure");
    });
  });

  // -------------------------------------------------------------------------
  // #83 — validateSlug on every :slug endpoint + length bound
  // -------------------------------------------------------------------------
  describe("validateSlug (#83)", () => {
    const invalidSlugs: [string, string][] = [
      ["Has-Uppercase", "uppercase rejected"],
      ["-leading-hyphen", "leading hyphen rejected"],
      ["trailing-hyphen-", "trailing hyphen rejected"],
      ["has spaces", "spaces rejected"],
      ["has.dots", "dots rejected"],
      ["", "empty string rejected"],
      ["a".repeat(101), "over 100 chars rejected"],
    ];

    it.each(invalidSlugs)("getBySlug rejects %s (%s)", async (slug) => {
      await expect(controller.getBySlug(slug)).rejects.toThrow(BadRequestException);
      expect(mockFindInstanceBySlug).not.toHaveBeenCalled();
    });

    it.each(invalidSlugs)("update rejects %s (%s)", async (slug) => {
      await expect(controller.update(slug, {})).rejects.toThrow(BadRequestException);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it.each(invalidSlugs)("remove rejects %s (%s)", async (slug) => {
      await expect(controller.remove(slug)).rejects.toThrow(BadRequestException);
      expect(mockDeleteInstance).not.toHaveBeenCalled();
    });

    it("accepts valid slugs (single char, up to 100 chars)", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      await controller.getBySlug("a");
      await controller.getBySlug("a".repeat(100));
      await controller.getBySlug("valid-slug_1");
      expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(3);
    });

    it("rejects a valid-format slug that does not exist with 404 (not 400)", async () => {
      mockFindInstanceBySlug.mockResolvedValue(undefined);
      await expect(controller.getBySlug("nonexistent")).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // Embedding-provider switch — destructive wipe guard
  // -------------------------------------------------------------------------
  describe("update — embedding wipe guard", () => {
    it("rejects an embedding-provider switch with data and no confirmWipe (400)", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockCountMemories.mockResolvedValue(3);

      await expect(controller.update("test-one", { embeddingProvider: "bedrock" })).rejects.toThrow(
        BadRequestException,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
      expect(mockResetEmbeddings).not.toHaveBeenCalled();
    });

    it("allows the switch and wipes when confirmWipe is set", async () => {
      mockFindInstanceBySlug
        .mockResolvedValueOnce(fullInstance)
        .mockResolvedValueOnce({ ...fullInstance, embeddingProvider: "bedrock", embeddingDim: 1024 });
      mockUpdateInstance.mockResolvedValue({ ...fullInstance, embeddingProvider: "bedrock" });
      mockResetEmbeddings.mockResolvedValue({
        instanceId: "uuid-1",
        memoriesDeleted: 3,
        knowledgeDocumentsDeleted: 1,
        knowledgeChunksDeleted: 5,
        newEmbeddingDim: 1024,
      });

      const res = await controller.update("test-one", { embeddingProvider: "bedrock", confirmWipe: true });

      // Reset is called with (slug, uuid, the new provider's default dimension).
      expect(mockResetEmbeddings).toHaveBeenCalledWith("test-one", "uuid-1", 1024);
      expect(res.wiped?.memoriesDeleted).toBe(3);
      // No data lookup needed when the caller already confirmed.
      expect(mockCountMemories).not.toHaveBeenCalled();
    });

    it("proceeds without confirmWipe when the switch leaves no data to lose", async () => {
      mockFindInstanceBySlug
        .mockResolvedValueOnce(fullInstance)
        .mockResolvedValueOnce({ ...fullInstance, embeddingProvider: "bedrock" });
      mockUpdateInstance.mockResolvedValue({ ...fullInstance, embeddingProvider: "bedrock" });
      mockCountMemories.mockResolvedValue(0);
      mockCountDocuments.mockResolvedValue(0);
      mockResetEmbeddings.mockResolvedValue({
        instanceId: "uuid-1",
        memoriesDeleted: 0,
        knowledgeDocumentsDeleted: 0,
        knowledgeChunksDeleted: 0,
        newEmbeddingDim: 1024,
      });

      const res = await controller.update("test-one", { embeddingProvider: "bedrock" });

      expect(mockResetEmbeddings).toHaveBeenCalled();
      expect(res.wiped?.memoriesDeleted).toBe(0);
    });

    it("does not wipe when the embedding provider is unchanged", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);

      const res = await controller.update("test-one", { model: "gpt-4o" });

      expect(mockResetEmbeddings).not.toHaveBeenCalled();
      expect(res.wiped).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Embedding dimension — chosen with the embedder, checked against what it
  // can emit, and applied through the same wipe as a provider switch.
  // -------------------------------------------------------------------------
  describe("update — embedding dimension", () => {
    const wipeResult = (dim: number) => ({
      instanceId: "uuid-1",
      memoriesDeleted: 0,
      knowledgeDocumentsDeleted: 0,
      knowledgeChunksDeleted: 0,
      newEmbeddingDim: dim,
    });

    it("rejects a dimension the stored embedder cannot emit (400) before writing anything", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, embeddingProvider: "bedrock" });

      await expect(controller.update("test-one", { embeddingDim: 1536, confirmWipe: true })).rejects.toThrow(
        /does not support 1536-dim/,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
      expect(mockResetEmbeddings).not.toHaveBeenCalled();
    });

    it("rejects a dimension the NEW embedder cannot emit when both change together", async () => {
      mockFindInstanceBySlug.mockResolvedValue({ ...fullInstance, embeddingDim: 1536 });

      await expect(
        controller.update("test-one", { embeddingProvider: "bedrock", embeddingDim: 1536, confirmWipe: true }),
      ).rejects.toThrow(BadRequestException);
      expect(mockResetEmbeddings).not.toHaveBeenCalled();
    });

    it("rejects an intermediateText value outside the three policies, writing nothing", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);

      await expect(controller.update("test-one", { intermediateText: "hide" as never })).rejects.toThrow(
        BadRequestException,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("accepts null for intermediateText, clearing the policy", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue({ ...fullInstance, intermediateText: null });

      await controller.update("test-one", { intermediateText: null });
      expect(mockUpdateInstance).toHaveBeenCalledWith("test-one", expect.objectContaining({ intermediateText: null }));
    });

    it("rejects a dimension that is not one of the supported values", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);

      await expect(controller.update("test-one", { embeddingDim: 768, confirmWipe: true })).rejects.toThrow(
        BadRequestException,
      );
    });

    it("requires confirmWipe for a dimension-only change when there is data to lose", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockCountDocuments.mockResolvedValue(2);

      await expect(controller.update("test-one", { embeddingDim: 1536 })).rejects.toThrow(/confirmWipe/);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
      expect(mockResetEmbeddings).not.toHaveBeenCalled();
    });

    it("wipes and sets the chosen dimension on a dimension-only change", async () => {
      mockFindInstanceBySlug
        .mockResolvedValueOnce(fullInstance)
        .mockResolvedValueOnce({ ...fullInstance, embeddingDim: 1536 });
      mockUpdateInstance.mockResolvedValue(fullInstance);
      mockResetEmbeddings.mockResolvedValue(wipeResult(1536));

      const res = await controller.update("test-one", { embeddingDim: 1536, confirmWipe: true });

      expect(mockResetEmbeddings).toHaveBeenCalledWith("test-one", "uuid-1", 1536);
      expect(res.instance.embeddingDim).toBe(1536);
      expect(res.wiped?.newEmbeddingDim).toBe(1536);
    });

    it("uses the dimension sent with a provider switch instead of the provider default", async () => {
      mockFindInstanceBySlug
        .mockResolvedValueOnce({ ...fullInstance, embeddingProvider: "bedrock" })
        .mockResolvedValueOnce({ ...fullInstance, embeddingDim: 1536 });
      mockUpdateInstance.mockResolvedValue(fullInstance);
      mockResetEmbeddings.mockResolvedValue(wipeResult(1536));

      await controller.update("test-one", { embeddingProvider: "openai", embeddingDim: 1536, confirmWipe: true });

      expect(mockResetEmbeddings).toHaveBeenCalledWith("test-one", "uuid-1", 1536);
    });

    it("does not wipe when the dimension sent is the stored one", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);

      const res = await controller.update("test-one", { embeddingProvider: "openai", embeddingDim: 1024 });

      expect(mockResetEmbeddings).not.toHaveBeenCalled();
      expect(res.wiped).toBeNull();
    });
  });
  // -------------------------------------------------------------------------
  // Model validation — a PATCH that changes only the model carries no provider,
  // and the agent's stored one is the one the gateway will run it on. Checking
  // the body alone read "openai" for every agent.
  // -------------------------------------------------------------------------
  describe("update — model is validated against the agent's provider", () => {
    const bedrockInstance = { ...fullInstance, provider: "bedrock", model: "openai.gpt-oss-120b-1:0" };

    it("rejects oversized model ids before looking up the model on create and update", async () => {
      const model = "m".repeat(201);
      await expect(controller.create({ slug: "test-one", name: "Test", model })).rejects.toThrow(/model.*200/i);
      await expect(controller.update("test-one", { model })).rejects.toThrow(/model.*200/i);
      expect(mockCreateInstance).not.toHaveBeenCalled();
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("accepts a model of the stored provider when the body omits it", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);
      mockUpdateInstance.mockResolvedValue(bedrockInstance);

      await expect(
        controller.update("test-one", { model: "openai.gpt-oss-120b-1:0" }),
      ).resolves.toBeDefined();
      expect(mockUpdateInstance).toHaveBeenCalled();
    });

    it("refuses a model of another provider, naming the agent's own", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);

      await expect(controller.update("test-one", { model: "gpt-4o" })).rejects.toThrow(
        /Invalid model "gpt-4o" for provider "bedrock"/,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("validates against the incoming provider when the body changes both", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);
      mockUpdateInstance.mockResolvedValue({ ...bedrockInstance, provider: "openai", model: "gpt-4o" });

      await expect(
        controller.update("test-one", { provider: "openai", model: "gpt-4o" }),
      ).resolves.toBeDefined();
    });

    it("falls back to the gateway default when the body clears the provider", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);

      await expect(
        controller.update("test-one", { provider: null, model: "openai.gpt-oss-120b-1:0" }),
      ).rejects.toThrow(/for provider "openai"/);
    });

    it("refuses a provider change that leaves the stored model on the old provider", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);

      await expect(controller.update("test-one", { provider: "openai" })).rejects.toThrow(
        /Invalid model "openai.gpt-oss-120b-1:0" for provider "openai"/,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("refuses clearing the provider when the stored model belongs to another one", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);

      await expect(controller.update("test-one", { provider: null })).rejects.toThrow(
        /Invalid model "openai.gpt-oss-120b-1:0" for provider "openai"/,
      );
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("accepts a provider change when the body also clears the model", async () => {
      mockFindInstanceBySlug.mockResolvedValue(bedrockInstance);
      mockUpdateInstance.mockResolvedValue({ ...bedrockInstance, provider: "openai", model: null });

      await expect(controller.update("test-one", { provider: "openai", model: null })).resolves.toBeDefined();
      expect(mockUpdateInstance).toHaveBeenCalled();
    });

    it("leaves a PATCH that touches neither provider nor model alone", async () => {
      // A row that predates this check must still accept unrelated edits.
      const mismatched = { ...fullInstance, provider: "bedrock", model: "gpt-4o" };
      mockFindInstanceBySlug.mockResolvedValue(mismatched);
      mockUpdateInstance.mockResolvedValue({ ...mismatched, name: "Renamed" });

      await expect(controller.update("test-one", { name: "Renamed" })).resolves.toBeDefined();
      expect(mockUpdateInstance).toHaveBeenCalled();
    });

    it("reports a missing agent before judging the model", async () => {
      mockFindInstanceBySlug.mockResolvedValue(null);

      await expect(controller.update("nope", { model: "gpt-4o" })).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // Temperature — clamp on PATCH, expose on GET
  // -------------------------------------------------------------------------
  describe("update — temperature clamping", () => {
    beforeEach(() => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);
    });

    it("clamps temperature before persisting", async () => {
      await controller.update("test-one", { temperature: 5 });
      expect(mockUpdateInstance).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ temperature: 2 }),
      );
    });

    it("preserves temperature: 0 (boundary edge case)", async () => {
      await controller.update("test-one", { temperature: 0 });
      expect(mockUpdateInstance).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ temperature: 0 }),
      );
    });

    it("accepts null temperature (clear)", async () => {
      await controller.update("test-one", { temperature: null });
      expect(mockUpdateInstance).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ temperature: null }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // webContextFieldMapping — normalized at the edge, reserved keys refused
  // -------------------------------------------------------------------------
  describe("update — webContextFieldMapping", () => {
    beforeEach(() => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);
    });

    it("stores the mapping trimmed, without the editor's blank rows", async () => {
      await controller.update("test-one", { webContextFieldMapping: { " phone ": " caller.phone ", "": "" } });
      expect(mockUpdateInstance).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ webContextFieldMapping: { phone: "caller.phone" } }),
      );
    });

    it("rejects a reserved state key or a malformed mapping (400)", async () => {
      for (const webContextFieldMapping of [{ _channel: "x" }, { phone: "" }, ["phone"]]) {
        await expect(
          controller.update("test-one", { webContextFieldMapping: webContextFieldMapping as never }),
        ).rejects.toThrow(BadRequestException);
      }
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // The six per-agent settings — validated at the edge
  // -------------------------------------------------------------------------
  describe("update — the six per-agent settings", () => {
    beforeEach(() => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);
    });

    it("passes accepted values through to the store", async () => {
      await controller.update("test-one", {
        datetimeTimezone: "Europe/Rome",
        datetimeLocale: "it-IT",
        dedupSimilarityThreshold: 0.85,
        messageSoftDebounceMs: 0,
        messageTypingDelayMs: 1500,
        messageMaxRestarts: 2,
      });
      expect(mockUpdateInstance).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          datetimeTimezone: "Europe/Rome",
          datetimeLocale: "it-IT",
          dedupSimilarityThreshold: 0.85,
          messageSoftDebounceMs: 0,
          messageTypingDelayMs: 1500,
          messageMaxRestarts: 2,
        }),
      );
    });

    it("accepts null for each of the six — that is the clear", async () => {
      await controller.update("test-one", {
        datetimeTimezone: null,
        datetimeLocale: null,
        dedupSimilarityThreshold: null,
        messageSoftDebounceMs: null,
        messageTypingDelayMs: null,
        messageMaxRestarts: null,
      });
      expect(mockUpdateInstance).toHaveBeenCalled();
    });

    /*
      The body is JSON and nothing upstream narrows it, so each of these reached
      the column before: a truthiness test skipped `""` entirely, and `"abc"`
      is neither `< 0` nor `> 1`. The panel already sends null for an emptied
      field, so what this closes is the direct API caller.
    */
    it.each([
      ["datetimeTimezone", ""],
      ["datetimeLocale", ""],
      ["datetimeTimezone", "   "],
      ["datetimeTimezone", "Mars/Olympus_Mons"],
      ["datetimeTimezone", 42],
      ["datetimeLocale", 42],
      ["dedupSimilarityThreshold", "abc"],
      ["dedupSimilarityThreshold", Number.NaN],
      ["dedupSimilarityThreshold", 1.5],
      ["dedupSimilarityThreshold", -0.1],
      ["messageSoftDebounceMs", -1],
      ["messageTypingDelayMs", 1.5],
      ["messageMaxRestarts", "abc"],
    ])("rejects %s = %p", async (field, value) => {
      await expect(
        controller.update("test-one", { [field]: value } as never),
      ).rejects.toThrow(BadRequestException);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Body types — a JSON value of the wrong type is a 400, never a coercion
  // -------------------------------------------------------------------------
  describe("update — body types", () => {
    beforeEach(() => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue(fullInstance);
    });

    it("does not take the string \"false\" as the confirmation that deletes memories and knowledge", async () => {
      mockCountMemories.mockResolvedValue(1);
      await expect(
        controller.update("test-one", { embeddingDim: 1536, confirmWipe: "false" } as never),
      ).rejects.toThrow(/confirmWipe/);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
      expect(mockResetEmbeddings).not.toHaveBeenCalled();
    });

    it("refuses a speech-to-text provider the runtime does not know, instead of running it as OpenAI", async () => {
      await expect(controller.update("test-one", { sttProvider: "openia" } as never)).rejects.toThrow(/sttProvider/);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it.each([
      ["memoryEnabled", "false"],
      ["authEnabled", 0],
      ["name", null],
      ["name", ""],
      ["thinkingLevel", "extreme"],
      ["temperature", "0.5"],
      ["optoutStopKeywords", "STOP"],
      ["embeddingDim", "1024"],
    ])("rejects %s = %p, naming the field", async (field, value) => {
      await expect(controller.update("test-one", { [field]: value } as never)).rejects.toThrow(new RegExp(field));
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("accepts every speech-to-text setting the runtime reads", async () => {
      for (const sttProvider of ["openai", "aws", "deepgram", "disabled"]) {
        await controller.update("test-one", { sttProvider } as never);
      }
      expect(mockUpdateInstance).toHaveBeenCalledTimes(4);
    });

    it("drops a key the PATCH does not write, such as the icon that has its own validated route", async () => {
      await controller.update("test-one", { name: "Renamed", icon: "data:image/png;base64,AAA=" } as never);
      const written = mockUpdateInstance.mock.calls[0][1] as Record<string, unknown>;
      expect(written.name).toBe("Renamed");
      expect(written).not.toHaveProperty("icon");
    });
  });

  // -------------------------------------------------------------------------
  // Models endpoint — capability hints
  // -------------------------------------------------------------------------
  describe("getModels", () => {
    it("marks reasoning models as not supporting temperature", async () => {
      const res = controller.getModels();
      const openai = res.providers.openai.models;
      expect(openai.find((m) => m.id === "o3")?.supportsTemperature).toBe(false);
      expect(openai.find((m) => m.id === "gpt-4o")?.supportsTemperature).toBe(true);
    });

    it("exposes supportsTemperatureWithThinking per model (open-weight reasoners keep temperature)", () => {
      const res = controller.getModels();
      const openai = res.providers.openai.models;
      const bedrock = res.providers.bedrock.models;
      // Strict-reasoning API: temperature rejected once thinking is on.
      expect(openai.find((m) => m.id === "o3")?.supportsTemperatureWithThinking).toBe(false);
      // Open-weight reasoner (gpt-oss): temperature survives alongside reasoning.
      expect(bedrock.find((m) => m.id === "openai.gpt-oss-120b-1:0")?.supportsTemperatureWithThinking).toBe(true);
    });

    it("exposes absolute per-model cache costs (with input-rate fallback) and cache support", () => {
      const res = controller.getModels();
      const gpt4o = res.providers.openai.models.find((m) => m.id === "gpt-4o");
      expect(gpt4o?.supportsCache).toBe(true);
      expect(gpt4o?.costCacheRead).toBe(1.25); // absolute catalog rate
      expect(gpt4o?.costCacheWrite).toBe(0); // OpenAI pre-5.6 → no write premium
      // A model with no cache rates falls back to the full input rate.
      const o3 = res.providers.openai.models.find((m) => m.id === "o3");
      expect(o3?.costCacheRead).toBe(2.0);
      expect(o3?.costCacheWrite).toBe(2.0);
    });

    it("publishes the 5m write rate only on models with two write tiers", () => {
      const res = controller.getModels();
      const sonnet = res.providers.anthropic.models.find((m) => m.id === "claude-sonnet-5-5");
      expect(sonnet?.costCacheWrite).toBe(4); // a write with no reported TTL: 1h
      expect(sonnet?.costCacheWrite5m).toBe(2.5);
      const gpt4o = res.providers.openai.models.find((m) => m.id === "gpt-4o");
      expect(gpt4o).not.toHaveProperty("costCacheWrite5m");
    });

  });

  // -------------------------------------------------------------------------
  // Deleting an agent takes the files its users sent along. The keys and the
  // bucket credentials both go with the agent, so they are read before.
  // -------------------------------------------------------------------------
  describe("remove — stored attachments", () => {
    beforeEach(() => {
      mockPrepareAttachmentCleanup.mockResolvedValue(mockRunAttachmentCleanup);
    });

    it("prepares the cleanup before the delete and runs it after", async () => {
      const order: string[] = [];
      mockPrepareAttachmentCleanup.mockImplementation(async () => {
        order.push("prepare");
        return async () => void order.push("cleanup");
      });
      mockDeleteInstance.mockImplementation(async () => {
        order.push("delete");
        return true;
      });

      await controller.remove("test-one");

      expect(mockPrepareAttachmentCleanup).toHaveBeenCalledWith("test-one", { allConversations: true });
      expect(order).toEqual(["prepare", "delete", "cleanup"]);
    });

    it("drops the agent's cached configuration, so its slug stops answering at once", async () => {
      mockDeleteInstance.mockResolvedValue(true);
      await controller.remove("test-one");
      expect(mockInvalidateCache).toHaveBeenCalledWith("test-one");
    });

    it("leaves the files alone when there was no agent to delete", async () => {
      mockDeleteInstance.mockResolvedValue(false);

      await expect(controller.remove("test-one")).rejects.toThrow(NotFoundException);
      expect(mockRunAttachmentCleanup).not.toHaveBeenCalled();
    });
  });

  describe("update — attachmentStorageEnabled", () => {
    it("refuses a value that is not a boolean, before writing anything", async () => {
      await expect(
        controller.update("test-one", { attachmentStorageEnabled: "false" as unknown as boolean }),
      ).rejects.toThrow(BadRequestException);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });
  });

  describe("update — cacheUserTurn", () => {
    // A string "false" would reach the column as true and turn the extra cache write on.
    it("refuses a value that is not a boolean, before writing anything", async () => {
      await expect(
        controller.update("test-one", { cacheUserTurn: "false" as unknown as boolean }),
      ).rejects.toThrow(BadRequestException);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });

    it("writes the setting it is given", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue({ ...fullInstance, cacheUserTurn: true });

      await controller.update("test-one", { cacheUserTurn: true });
      expect(mockUpdateInstance).toHaveBeenCalledWith("test-one", expect.objectContaining({ cacheUserTurn: true }));
    });
  });

  describe("update — toolHistoryReplay", () => {
    it("writes a replay mode the runtime knows", async () => {
      mockFindInstanceBySlug.mockResolvedValue(fullInstance);
      mockUpdateInstance.mockResolvedValue({ ...fullInstance, toolHistoryReplay: "exact" });

      await controller.update("test-one", { toolHistoryReplay: "exact" });
      expect(mockUpdateInstance).toHaveBeenCalledWith("test-one", expect.objectContaining({ toolHistoryReplay: "exact" }));
    });

    it("refuses a mode the runtime does not know, before writing anything", async () => {
      await expect(controller.update("test-one", { toolHistoryReplay: "verbatim" })).rejects.toThrow(BadRequestException);
      expect(mockUpdateInstance).not.toHaveBeenCalled();
    });
  });
});
