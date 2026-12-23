// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  buildHookPayload,
  hasResponseMutatingHook,
  runResponseGeneratedHooks,
  runPipelinePost,
  missingKeyOutgoing,
  missingKeyStream,
  MISSING_KEY_RESPONSE,
  type PipelineContext,
} from "./pipeline.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import { getEnabledHooks } from "./hooks/hooks.store.js";
import { getHookRegistry } from "./hooks/hook-registry.js";
import { runHooks, firstReplaceResponse, firstRegenerate } from "./hooks/hook-runner.js";
import type { HookExecutionSummary, HookFunctionDefinition } from "./hooks/hook-types.js";
import { conversationStore } from "./conversations/index.js";
import { traceStore } from "./analytics/trace.store.js";
import { generateConversationTitle } from "./utils/title-generator.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";

vi.mock("./hooks/hooks.store.js", () => ({ getEnabledHooks: vi.fn() }));
vi.mock("./hooks/hook-registry.js", () => ({ getHookRegistry: vi.fn() }));
vi.mock("./analytics/trace.store.js", () => ({ traceStore: { record: vi.fn() } }));
vi.mock("./conversations/index.js", () => {
  const saved: Array<{ id?: string; role: string; content: string }> = [];
  return {
    conversationStore: {
      // Runs the writes that share the turn's transaction, as the real store does.
      appendMessages: vi.fn(async (_id: string, rows: typeof saved, options?: { inTransaction?: (tx: unknown) => Promise<void> }) => {
        await options?.inTransaction?.({});
        saved.push(...rows);
      }),
      updateTitle: vi.fn(async () => undefined),
      getConversation: vi.fn(async () => null),
      getTitle: vi.fn(async () => "t"),
      getRowId: vi.fn(async () => "row-1"),
      getMessagesById: vi.fn(async (_id: string, ids: string[]) =>
        ids.flatMap((id) => {
          const row = [...saved].reverse().find((r) => r.id === id);
          return row ? [{ ...row, id, metadata: null, attachments: null }] : [];
        }),
      ),
      clearContextPrompt: vi.fn(async () => undefined),
    },
  };
});
vi.mock("./instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ langsmith: { enabled: false } })),
}));
vi.mock("./memory/index.js", () => ({ extractMemories: vi.fn(async () => undefined) }));
vi.mock("./utils/title-generator.js", () => ({ generateConversationTitle: vi.fn(async () => undefined) }));
vi.mock("./hooks/hook-runner.js", () => ({
  runHooks: vi.fn(),
  firstHalt: vi.fn(),
  firstReplaceResponse: vi.fn(),
  firstRegenerate: vi.fn(),
  collectInjectContext: vi.fn(() => []),
  hookProvenance: vi.fn(() => undefined),
}));

function ctxWith(overrides: Partial<PipelineContext>): PipelineContext {
  return {
    pipelineStart: 0,
    messageId: "00000000-0000-4000-8000-000000000001",
    instanceId: asInstanceSlug("demo"),
    conversationId: "demo:whatsapp:+39",
    conversationSummary: undefined,
    contextPrompt: undefined,
    channelIdentity: { channel: "whatsapp", channelId: "+39", userName: "Paolo" },
    stateBuffer: undefined,
    history: undefined,
    isFirstTurn: true,
    instanceConfig: { langsmith: { enabled: false } } as PipelineContext["instanceConfig"],
    langsmith: undefined,
    userAttachments: undefined,
    isAutoTaskTurn: false,
    inboundMetadata: undefined,
    ...overrides,
  };
}

describe("buildHookPayload", () => {
  it("should_build_payload_from_channel_identity", () => {
    const payload = buildHookPayload(ctxWith({}), "ciao");
    expect(payload).toEqual({
      instance: { slug: "demo" },
      conversation: { id: "demo:whatsapp:+39" },
      channel: { type: "whatsapp", id: "+39" },
      user: { name: "Paolo" },
      message: { text: "ciao" },
    });
  });

  it("should_include_response_when_text_given", () => {
    const payload = buildHookPayload(ctxWith({}), "ciao", "risposta");
    expect(payload?.response).toEqual({ text: "risposta", regenerationCount: 0 });
  });

  it("should_propagate_a_non_zero_regenerationCount", () => {
    const payload = buildHookPayload(ctxWith({}), "ciao", "risposta", 2);
    expect(payload?.response).toEqual({ text: "risposta", regenerationCount: 2 });
  });

  it("should_return_undefined_for_auto_task_turns", () => {
    expect(buildHookPayload(ctxWith({ isAutoTaskTurn: true }), "### Task: x")).toBeUndefined();
  });

  it("should_return_undefined_without_channel_identity", () => {
    expect(buildHookPayload(ctxWith({ channelIdentity: undefined }), "x")).toBeUndefined();
  });

  it("should_build_payload_for_synthetic_channels", () => {
    // Synthetic channels are no longer suppressed — halt-and-respond needs hooks
    // to run on scheduled/agent turns too. Only auto-tasks stay excluded.
    for (const channel of ["agent", "scheduled", "room"]) {
      const ctx = ctxWith({ channelIdentity: { channel, channelId: "x" } });
      expect(buildHookPayload(ctx, "x")?.channel.type).toBe(channel);
    }
  });

  it("should_default_user_name_to_empty_string", () => {
    const ctx = ctxWith({ channelIdentity: { channel: "telegram", channelId: "42" } });
    expect(buildHookPayload(ctx, "x")?.user).toEqual({ name: "" });
  });
});

describe("hasResponseMutatingHook", () => {
  const slug = asInstanceSlug("demo");

  // Minimal hook row — only `actionConfig.functionName` is read by the helper.
  const hookRow = (functionName: string) =>
    ({ actionConfig: { functionName } }) as never;

  // Minimal registry — only `mutatesResponse` is read.
  const registryOf = (entries: Record<string, boolean>) => {
    const map = new Map<string, HookFunctionDefinition>();
    for (const [name, mutatesResponse] of Object.entries(entries)) {
      map.set(name, { name, mutatesResponse } as HookFunctionDefinition);
    }
    return map;
  };

  beforeEach(() => {
    vi.mocked(getHookRegistry).mockReturnValue(new Map());
    vi.mocked(getEnabledHooks).mockResolvedValue([]);
  });

  it("should_return_true_when_enabled_hook_declares_mutatesResponse", async () => {
    vi.mocked(getEnabledHooks).mockResolvedValue([hookRow("mutator")]);
    vi.mocked(getHookRegistry).mockReturnValue(registryOf({ mutator: true }));
    expect(await hasResponseMutatingHook(slug)).toBe(true);
  });

  it("should_return_false_when_no_hook_declares_mutatesResponse", async () => {
    vi.mocked(getEnabledHooks).mockResolvedValue([hookRow("observer")]);
    vi.mocked(getHookRegistry).mockReturnValue(registryOf({ observer: false }));
    expect(await hasResponseMutatingHook(slug)).toBe(false);
  });

  it("should_return_false_on_registry_miss", async () => {
    // Hook references a function name absent from the registry (loader/config skew).
    vi.mocked(getEnabledHooks).mockResolvedValue([hookRow("ghost")]);
    vi.mocked(getHookRegistry).mockReturnValue(registryOf({ other: true }));
    expect(await hasResponseMutatingHook(slug)).toBe(false);
  });

  it("should_return_false_when_no_hooks", async () => {
    vi.mocked(getEnabledHooks).mockResolvedValue([]);
    expect(await hasResponseMutatingHook(slug)).toBe(false);
  });

  it("should_return_true_when_any_of_several_hooks_mutates", async () => {
    vi.mocked(getEnabledHooks).mockResolvedValue([hookRow("a"), hookRow("b")]);
    vi.mocked(getHookRegistry).mockReturnValue(registryOf({ a: false, b: true }));
    expect(await hasResponseMutatingHook(slug)).toBe(true);
  });

  it("should_return_false_when_getEnabledHooks_rejects", async () => {
    vi.mocked(getEnabledHooks).mockRejectedValue(new Error("db down"));
    expect(await hasResponseMutatingHook(slug)).toBe(false);
  });
});

describe("runResponseGeneratedHooks", () => {
  beforeEach(() => {
    vi.mocked(runHooks).mockReset();
    vi.mocked(firstReplaceResponse).mockReset();
    vi.mocked(firstRegenerate).mockReset();
  });

  it("builds the payload with the passed regenerationCount and maps replace/regenerate onto the outcome", async () => {
    const summaries: HookExecutionSummary[] = [
      { hookId: "h1", event: "response_generated", actionType: "function", toolName: "t", success: true, durationMs: 1 },
    ];
    vi.mocked(runHooks).mockResolvedValue(summaries);
    vi.mocked(firstReplaceResponse).mockReturnValue({ message: "replaced" });
    vi.mocked(firstRegenerate).mockReturnValue({ reason: "dirty" });

    const outcome = await runResponseGeneratedHooks(ctxWith({}), "hi", "out", 2);

    expect(runHooks).toHaveBeenCalledWith(
      "response_generated",
      expect.objectContaining({ response: { text: "out", regenerationCount: 2 } }),
      expect.anything(),
    );
    expect(outcome).toEqual({
      summaries,
      replace: { message: "replaced" },
      regenerate: { reason: "dirty" },
    });
  });

  it("returns empty summaries and never calls runHooks when hooks must not fire", async () => {
    const outcome = await runResponseGeneratedHooks(
      ctxWith({ channelIdentity: undefined }),
      "hi",
      "out",
      0,
    );
    expect(outcome).toEqual({ summaries: [] });
    expect(runHooks).not.toHaveBeenCalled();
  });

  it("skips hooks entirely on an aborted signal (abort-safe: no side effects on a discarded turn)", async () => {
    const ac = new AbortController();
    ac.abort();
    const outcome = await runResponseGeneratedHooks(ctxWith({}), "hi", "out", 0, ac.signal);
    expect(outcome).toEqual({ summaries: [] });
    expect(runHooks).not.toHaveBeenCalled();
  });
});

describe("runPipelinePost persistence gate", () => {
  const flush = vi.fn(async () => undefined);

  const postOptions = (ctx: PipelineContext) => ({
    ctx,
    contextPrepMs: 1,
    messageText: "RESET",
    channel: "whatsapp",
    resultText: "RESET → #12345",
    usage: { promptTokens: 0, completionTokens: 0 },
    durationMs: 0,
    toolBuildingMs: 0,
    isStreaming: false,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(runHooks).mockResolvedValue([]);
    vi.mocked(firstReplaceResponse).mockReturnValue(undefined);
  });

  it("skips trace, state flush and message persistence when persist is false", async () => {
    const ctx = ctxWith({ stateBuffer: { flush, api: () => ({}) } as never, contextPrompt: "one-shot" });

    const { finalText } = await runPipelinePost({ ...postOptions(ctx), persist: false });

    expect(finalText).toBe("RESET → #12345");
    expect(traceStore.record).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
    expect(conversationStore.appendMessages).not.toHaveBeenCalled();
    expect(conversationStore.clearContextPrompt).not.toHaveBeenCalled();
  });

  it("still runs the post-LLM hooks on a non-persisted turn (the execution happened)", async () => {
    await runPipelinePost({ ...postOptions(ctxWith({})), persist: false });

    expect(runHooks).toHaveBeenCalledWith("response_generated", expect.anything(), expect.anything());
    expect(runHooks).toHaveBeenCalledWith("response_sent", expect.anything(), expect.anything());
  });

  it("persists by default when persist is absent", async () => {
    const ctx = ctxWith({ stateBuffer: { flush, api: () => ({}) } as never });

    await runPipelinePost(postOptions(ctx));

    expect(traceStore.record).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalled();
    expect(conversationStore.appendMessages).toHaveBeenCalled();
  });

  it("persists nothing when the run is aborted while response_generated hooks run", async () => {
    const ac = new AbortController();
    vi.mocked(runHooks).mockImplementationOnce(async () => {
      ac.abort();
      return [];
    });
    const ctx = ctxWith({ stateBuffer: { flush, api: () => ({}) } as never, contextPrompt: "one-shot" });

    await runPipelinePost({ ...postOptions(ctx), abortSignal: ac.signal });

    expect(traceStore.record).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
    expect(conversationStore.clearContextPrompt).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(conversationStore.appendMessages).not.toHaveBeenCalled();
    expect(runHooks).not.toHaveBeenCalledWith("response_sent", expect.anything(), expect.anything());
  });

  it("never answers an aborted turn with the model text that response_generated hooks have not seen", async () => {
    // A handoff past its timeout aborts the child while its hooks run; the parent used to receive the raw
    // text as an answered turn, even where a hook was about to replace or redact it.
    const duringHooks = new AbortController();
    vi.mocked(runHooks).mockImplementationOnce(async () => {
      duringHooks.abort();
      return [];
    });
    const beforeAnything = new AbortController();
    beforeAnything.abort();

    for (const signal of [duringHooks.signal, beforeAnything.signal]) {
      const result = await runPipelinePost({ ...postOptions(ctxWith({})), abortSignal: signal });

      expect(result.finalText).toBe("");
      expect(result.outcome).toEqual({ kind: "failed", reason: "turn_error" });
    }
  });

  it("returns the supervisor's outcome with the text of a turn that completed", async () => {
    const result = await runPipelinePost({ ...postOptions(ctxWith({})), outcome: { kind: "failed", reason: "provider_error" } });

    expect(result.outcome).toEqual({ kind: "failed", reason: "provider_error" });
  });

  it("writes nothing when the channel's commit gate refuses the turn", async () => {
    const commitGate = vi.fn(() => false);
    const ctx = ctxWith({ stateBuffer: { flush, api: () => ({}) } as never, commitGate, contextPrompt: "one-shot" });

    await runPipelinePost(postOptions(ctx));

    expect(commitGate).toHaveBeenCalledOnce();
    expect(flush).not.toHaveBeenCalled();
    expect(conversationStore.appendMessages).not.toHaveBeenCalled();
    expect(traceStore.record).not.toHaveBeenCalled();
    expect(runHooks).not.toHaveBeenCalledWith("response_sent", expect.anything(), expect.anything());
  });

  it("saves a turn that passed the commit point even when an abort lands while it is being saved", async () => {
    const ac = new AbortController();
    const abortingFlush = vi.fn(async () => {
      ac.abort();
    });
    const ctx = ctxWith({ stateBuffer: { flush: abortingFlush, api: () => ({}) } as never });

    await runPipelinePost({ ...postOptions(ctx), abortSignal: ac.signal });

    expect(abortingFlush).toHaveBeenCalled();
    expect(conversationStore.appendMessages).toHaveBeenCalledOnce();
  });

  it("keeps the post-response work (title, summary, memory) where shutdown waits for it", async () => {
    let finishTitle!: () => void;
    vi.mocked(conversationStore.getTitle).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    vi.mocked(generateConversationTitle).mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishTitle = resolve)),
    );

    await runPipelinePost(postOptions(ctxWith({})));

    // The turn is saved and returned; its title is still being written.
    expect((await drainBackgroundTurns(50)).pending).toBeGreaterThan(0);
    expect(generateConversationTitle).toHaveBeenCalledWith(expect.objectContaining({ content: "User: RESET\nAssistant: RESET → #12345" }));
    finishTitle();
    expect(await drainBackgroundTurns(1_000)).toEqual({ pending: 0 });
  });

  it("fails the turn when it cannot be saved, so the reply is not delivered", async () => {
    vi.mocked(conversationStore.appendMessages).mockRejectedValueOnce(new Error("db down"));

    await expect(runPipelinePost(postOptions(ctxWith({})))).rejects.toThrow("db down");
    expect(traceStore.record).not.toHaveBeenCalled();
  });
});

describe("missing provider key turn", () => {
  it("marks the outgoing message as a missing_provider_key failure carrying the warning", () => {
    expect(missingKeyOutgoing()).toEqual({ text: MISSING_KEY_RESPONSE, outcome: { kind: "failed", reason: "missing_provider_key" } });
  });

  it("marks the stream up front and still delivers the warning as text", async () => {
    const stream = missingKeyStream();
    expect(stream.settled).toBe(true);
    const chunks: string[] = [];
    for await (const c of stream.textStream) chunks.push(c);
    expect(chunks).toEqual([MISSING_KEY_RESPONSE]);
    expect(await stream.completed).toEqual({
      text: MISSING_KEY_RESPONSE,
      outcome: { kind: "failed", reason: "missing_provider_key" },
    });
  });

  it("points at the agent's Model section, a place that exists", () => {
    expect(MISSING_KEY_RESPONSE).toContain("Model section");
    expect(MISSING_KEY_RESPONSE).not.toContain("Settings tab");
  });
});
