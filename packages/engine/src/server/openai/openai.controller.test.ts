// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NotFoundException, UnauthorizedException } from "@nestjs/common";

/**
 * Unit tests for the validateAuth() method on OpenAIController.
 *
 * Covers:
 * - #38: fail-secure when authEnabled=true but no API key configured
 * - Bearer token validation with timing-safe comparison
 * - Auth-disabled pass-through
 */

// ---------------------------------------------------------------------------
// Mock resolveInstanceConfig + findInstanceBySlug
// ---------------------------------------------------------------------------

const { mockResolveInstanceConfig, mockFindInstanceBySlug, mockIsWebChannelEnabled, mockResolveAgentActive } = vi.hoisted(() => ({
  mockResolveAgentActive: vi.fn(),
  mockResolveInstanceConfig: vi.fn(),
  mockFindInstanceBySlug: vi.fn(),
  mockIsWebChannelEnabled: vi.fn(),
}));

vi.mock("../../instances/channels.store.js", () => ({
  isWebChannelEnabled: mockIsWebChannelEnabled,
}));

vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: mockResolveInstanceConfig,
}));

vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: mockFindInstanceBySlug,
}));

// The agent's status, read through its cached row.
vi.mock(import("../../instances/instance-meta.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveAgentActive: mockResolveAgentActive,
}));

// Mock OpenAIService to avoid its dependencies
vi.mock("./openai.service.js", () => ({
  OpenAIService: vi.fn().mockImplementation(() => ({
    listInstances: vi.fn().mockResolvedValue([]),
  })),
}));

// ---------------------------------------------------------------------------
// Import and access private method
// ---------------------------------------------------------------------------

import { OpenAIController } from "./openai.controller.js";
import { validateInstanceApiKey } from "./instance-api-key-auth.js";

beforeEach(() => {
  mockIsWebChannelEnabled.mockResolvedValue(true);
  mockResolveAgentActive.mockResolvedValue(true);
});

function callValidateAuth(
  controller: OpenAIController,
  instanceSlug: string,
  authHeader?: string,
): Promise<void> {
  return (controller as any).validateAuth(instanceSlug, authHeader);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OpenAIController.validateAuth — auth bypass protection (#38)", () => {
  let controller: OpenAIController;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsWebChannelEnabled.mockResolvedValue(true);
    mockResolveAgentActive.mockResolvedValue(true);
    // Return a valid instance so validateAuth proceeds to config checks
    mockFindInstanceBySlug.mockResolvedValue({ id: "test-id", slug: "my-bot", status: "active" });
    controller = new (OpenAIController as any)({});
  });

  it("passes when auth is not enabled", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: false,
      authApiKey: undefined,
    });

    await expect(callValidateAuth(controller, "my-bot")).resolves.toBeUndefined();
  });

  it("throws UnauthorizedException when authEnabled but no API key configured (#38)", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: undefined,
    });

    await expect(callValidateAuth(controller, "my-bot")).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(callValidateAuth(controller, "my-bot")).rejects.toThrow(
      "Auth enabled but no API key configured",
    );
  });

  it("throws UnauthorizedException when authEnabled but authApiKey is empty string", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "",
    });

    await expect(callValidateAuth(controller, "my-bot")).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("throws UnauthorizedException when Bearer header is missing", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "secret-key-123",
    });

    await expect(callValidateAuth(controller, "my-bot")).rejects.toThrow(
      "Missing Bearer token",
    );
  });

  it("throws UnauthorizedException when Bearer header is malformed", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "secret-key-123",
    });

    await expect(
      callValidateAuth(controller, "my-bot", "Basic abc123"),
    ).rejects.toThrow("Missing Bearer token");
  });

  it("throws UnauthorizedException when API key does not match", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "correct-key",
    });

    await expect(
      callValidateAuth(controller, "my-bot", "Bearer wrong-key"),
    ).rejects.toThrow("Invalid API key");
  });

  it("passes when API key matches", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "secret-key-123",
    });

    await expect(
      callValidateAuth(controller, "my-bot", "Bearer secret-key-123"),
    ).resolves.toBeUndefined();
  });

  it("rejects keys of different length (timing-safe)", async () => {
    mockResolveInstanceConfig.mockResolvedValue({
      authEnabled: true,
      authApiKey: "short",
    });

    await expect(
      callValidateAuth(controller, "my-bot", "Bearer a-much-longer-key-that-differs"),
    ).rejects.toThrow("Invalid API key");
  });
});

describe("validateInstanceApiKey — the Web channel switch", () => {
  beforeEach(() => {
    mockFindInstanceBySlug.mockResolvedValue({ id: "test-id", slug: "my-bot", status: "active" });
    mockResolveInstanceConfig.mockResolvedValue({ authEnabled: true, authApiKey: "k".repeat(32) });
  });

  it("answers 404 on a web turn when Web is off, even with the right key", async () => {
    mockIsWebChannelEnabled.mockResolvedValue(false);
    await expect(
      validateInstanceApiKey("my-bot", `Bearer ${"k".repeat(32)}`, { carriesContext: false }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("answers the same 404 on a web turn when the agent is inactive, Web on and the right key", async () => {
    mockIsWebChannelEnabled.mockResolvedValue(true);
    mockResolveAgentActive.mockResolvedValue(false);
    const err = await validateInstanceApiKey("my-bot", `Bearer ${"k".repeat(32)}`, { carriesContext: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).message).toBe("Unknown model");
  });

  it("answers the same 404 for an unknown agent on a web turn", async () => {
    mockFindInstanceBySlug.mockResolvedValue(undefined);
    await expect(
      validateInstanceApiKey("nope", undefined, { carriesContext: false }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("lets a web turn through with Web on and the right key", async () => {
    await expect(
      validateInstanceApiKey("my-bot", `Bearer ${"k".repeat(32)}`, { carriesContext: false }),
    ).resolves.toBeUndefined();
  });

  it("does not look at the Web switch for a caller that is not a web turn (A2A)", async () => {
    mockIsWebChannelEnabled.mockResolvedValue(false);
    await expect(
      validateInstanceApiKey("my-bot", `Bearer ${"k".repeat(32)}`),
    ).resolves.toBeUndefined();
  });
});

describe("validateInstanceApiKey — web context on an open agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindInstanceBySlug.mockResolvedValue({ id: "test-id", slug: "my-bot", status: "active" });
  });

  const openAgent = (webContextFieldMapping: Record<string, string>) =>
    mockResolveInstanceConfig.mockResolvedValue({ authEnabled: false, authApiKey: "k", webContextFieldMapping });

  it("requires the key on a later, context-free turn when the agent maps context", async () => {
    // The hole: a keyed request writes the caller's identity into the state of
    // chat_id X; a plain turn on X, with no key, then inherited it and the
    // agent's tools acted on that identity.
    openAgent({ contactId: "customer.id" });
    const { validateInstanceApiKey } = await import("./instance-api-key-auth.js");

    await expect(validateInstanceApiKey("my-bot", undefined, { carriesContext: false })).rejects.toThrow("Missing Bearer token");
    await expect(validateInstanceApiKey("my-bot", "Bearer k", { carriesContext: false })).resolves.toBeUndefined();
  });

  it("leaves an open agent open when it maps no context", async () => {
    openAgent({});
    const { validateInstanceApiKey } = await import("./instance-api-key-auth.js");

    await expect(validateInstanceApiKey("my-bot", undefined, { carriesContext: false })).resolves.toBeUndefined();
  });

  it("leaves routes other than web turns to the agent switch", async () => {
    // A2A turns run on their own conversation ids and never load web state.
    openAgent({ contactId: "customer.id" });
    const { validateInstanceApiKey } = await import("./instance-api-key-auth.js");

    await expect(validateInstanceApiKey("my-bot", undefined)).resolves.toBeUndefined();
  });
});

describe("OpenAIController — streaming request refused by the pipeline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindInstanceBySlug.mockResolvedValue({ id: "test-id", slug: "my-bot", status: "active" });
    mockResolveInstanceConfig.mockResolvedValue({ authEnabled: false });
  });

  it.each([
    [{ kind: "refused", reason: "content_filter" }, '"finish_reason":"content_filter"'],
    [{ kind: "failed", reason: "provider_error" }, '"code":"provider_error"'],
    [undefined, '"code":"turn_error"'],
  ] as const)("does not end a %o stream with stop", async (outcome, expected) => {
    const controller = new OpenAIController({
      chatCompletionStream: async () => ({
        fullStream: [{ type: "text-delta", text: "warning" }],
        completed: outcome ? Promise.resolve({ text: "warning", outcome }) : Promise.reject(new Error("stream failed")),
      }),
    } as never);
    const res = { setHeader: vi.fn(), setTimeout: vi.fn(), write: vi.fn(), end: vi.fn(), on: vi.fn() };
    await controller.chatCompletions(
      { model: "my-bot", stream: true, messages: [{ role: "user", content: "ciao" }] }, res as never,
    );
    const body = res.write.mock.calls.flat().join("");
    expect(body).toContain(expected);
    expect(body).not.toContain('"finish_reason":"stop"');
    expect(body).toContain("[DONE]");
  });

  it("marks each tool call it streams by its outcome", async () => {
    const controller = new OpenAIController({
      chatCompletionStream: async () => ({
        fullStream: [
          { type: "tool-call", toolName: "search" },
          { type: "tool-result", toolName: "search", output: { hits: 1 } },
          { type: "tool-call", toolName: "booking" },
          { type: "tool-result", toolName: "booking", output: { error: "the service is down" } },
          { type: "text-delta", text: "done" },
        ],
        completed: Promise.resolve({ text: "done", outcome: { kind: "answered" } }),
      }),
    } as never);
    const res = { setHeader: vi.fn(), setTimeout: vi.fn(), write: vi.fn(), end: vi.fn(), on: vi.fn() };
    await controller.chatCompletions(
      { model: "my-bot", stream: true, messages: [{ role: "user", content: "ciao" }] }, res as never,
    );
    const body = res.write.mock.calls.flat().join("");
    expect(body).toContain("✓ search");
    expect(body).toContain("✗ booking");
  });

  it("answers an ordinary error, having written nothing of the stream yet", async () => {
    const { BadRequestException } = await import("@nestjs/common");
    const refusal = new BadRequestException("no");
    const controller = new (OpenAIController as any)({
      chatCompletionStream: vi.fn().mockRejectedValue(refusal),
    });
    const res = { setHeader: vi.fn(), write: vi.fn(), end: vi.fn(), json: vi.fn(), on: vi.fn() };

    await expect(
      controller.chatCompletions(
        { model: "my-bot", stream: true, messages: [{ role: "user", content: "ciao" }] },
        res,
      ),
    ).rejects.toBe(refusal);

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
  });
});

describe("OpenAIController — agent without a provider key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindInstanceBySlug.mockResolvedValue({ id: "test-id", slug: "my-bot", status: "active" });
    mockResolveInstanceConfig.mockResolvedValue({ authEnabled: false });
  });

  const refusal = async () => {
    const { MissingProviderKeyException } = await import("./missing-provider-key.exception.js");
    return new MissingProviderKeyException("no key");
  };
  const makeRes = () => ({ setHeader: vi.fn(), write: vi.fn(), end: vi.fn(), json: vi.fn(), on: vi.fn() });

  it("sets x-should-retry: false and rethrows the 503, non-streaming", async () => {
    const err = await refusal();
    const controller = new (OpenAIController as any)({ chatCompletion: vi.fn().mockRejectedValue(err) });
    const res = makeRes();

    await expect(
      controller.chatCompletions({ model: "my-bot", messages: [{ role: "user", content: "ciao" }] }, res),
    ).rejects.toBe(err);

    expect(res.setHeader).toHaveBeenCalledWith("x-should-retry", "false");
    expect(res.json).not.toHaveBeenCalled();
  });

  it("answers before any stream byte or stream header, streaming", async () => {
    const err = await refusal();
    const controller = new (OpenAIController as any)({ chatCompletionStream: vi.fn().mockRejectedValue(err) });
    const res = makeRes();

    await expect(
      controller.chatCompletions({ model: "my-bot", stream: true, messages: [{ role: "user", content: "ciao" }] }, res),
    ).rejects.toBe(err);

    expect(res.setHeader).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith("x-should-retry", "false");
    expect(res.write).not.toHaveBeenCalled();
  });
});
