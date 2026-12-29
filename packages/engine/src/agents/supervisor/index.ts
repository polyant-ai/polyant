// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelMessage, Tool, UserContent } from "ai";
import { runAs } from "../../request-path/turn-scope.js";
import { tool as aiTool } from "ai";
import type { InstanceSlug, InstanceUuid } from "../../instances/identifiers.js";
import { resolveEffectiveModelSelection } from "../../instances/config-resolver.js";
import { usageCompletedBeforeFailure } from "../../ai-gateway/providers/base.js";
import { chat, chatStream, type ChatCallOptions } from "../../ai-gateway/index.js";
import {
  getToolRegistry,
  buildTool,
  missingRequiredSecrets,
  normalizeRequiredSecrets,
  scopeSecrets,
  toModelToolName,
  type ToolContext,
} from "../tools/registry.js";
import { artifactApiFor } from "../tools/artifact-store.js";
import { agentAi } from "../../ai-gateway/agent-ai.js";
import { providerOutcome, type Attachment, type ToolObserver, type TurnOutcome } from "../../channels/types.js";
import { createAuditLogger } from "../../audit/audit-logger.js";
import { auditStore } from "../../audit/audit.store.js";
import { createTaskTool } from "../tools/task.tool.js";
import { buildSupervisorSystemPrompt } from "./prompt.js";
import { pipelineLog } from "../../utils/pipeline-logger.js";
import { serializeForLog } from "../../utils/serialize-for-log.js";
import { fitHistoryToolNames } from "../../utils/model-tool-wire.js";
import { resolvePlatformSettings } from "../../platform/platform-settings.store.js";
import { getEnabledToolNames } from "../../instances/instance-tools.store.js";
import { findInstanceBySlug, findAgentHandoffTargets } from "../../instances/store.js";
import { isAgentActive } from "../../instances/agent-status.js";
import { resolveInstanceUuid } from "../../instances/instance-meta.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import type { ChatRequest, CostBreakdown } from "../../ai-gateway/types.js";
import type { ReasoningDetail, StepDetail } from "../../conversations/schema.js";
import type { ConversationStateBuffer } from "../../conversations/state.buffer.js";
import { buildConversationApi } from "../../conversations/conversation-history-api.js";
import { requestPrefixKey, withoutStaleReasoning, type ExactTurn } from "../../conversations/tool-history.js";
import { makeOAuthAccess } from "../tools/oauth-access.js";
import type { ToolCallTrace } from "../../analytics/traces.schema.js";
import { channelManager } from "../../channels/channel-manager.js";
import type { AgentChannelAdapter } from "../../channels/adapters/agent.adapter.js";
import { buildAgentInvokeTool } from "../tools/agent-invoke.helpers.js";
import { buildMcpTools } from "../tools/mcp/mcp-tools.js";
import type { McpServerRecord } from "../../instances/mcp-servers.store.js";
import { agentToolTarget } from "../../authz/agent-tenancy.js";
import { readAgentScope } from "../../authz/authz.store.js";
import type { DatetimeSettings } from "../../instances/agent-settings.js";
import type { IntermediateTextPolicy } from "../../ai-gateway/intermediate-text.js";
import { emitToolStart } from "../../activity-stream/emitters/emit-tool.js";
import { createLogger } from "../../utils/create-logger.js";
import { errMsg } from "../../utils/error.js";
import type { TurnAuthority } from "../../channels/turn-authority.js";
import type { LangSmithConfig } from "../../ai-gateway/langsmith.js";
import {
  openTurnJournal,
  type CompletedToolCall,
  type ToolCallOutcome,
  type TurnJournal,
} from "../../channels/turn-journal.js";

const log = createLogger();

export interface SupervisorInput {
  message: string;
  conversationHistory?: ModelMessage[];
  /** Required: which agent runs the turn. There is no deployment-wide default. */
  instanceId: InstanceSlug;
  agentId?: InstanceUuid;
  conversationId?: string;
  conversationSummary?: string;
  /** Override AI provider for this instance. */
  provider?: string;
  /** Override model for this instance. */
  model?: string;
  /** Per-instance API keys for AI providers. */
  apiKeys?: ChatRequest["apiKeys"];
  /** Per-instance decrypted secrets (for tools). */
  secrets?: Record<string, string>;
  /** Per-instance LangSmith tracing config. */
  langsmith?: LangSmithConfig;
  /** Whether memory is enabled for this instance. */
  memoryEnabled?: boolean;
  /** Whether knowledge/RAG is enabled for this instance. */
  knowledgeEnabled?: boolean;
  /**
   * Whether to enable extended thinking on the model. Already gated by the
   * config-resolver against the model's actual capability, so the supervisor
   * can forward this verbatim to the AI gateway.
   */
  thinkingEnabled?: boolean;
  /** Reasoning intensity when thinkingEnabled (low|medium|high). Forwarded verbatim to the gateway. */
  thinkingLevel?: string;
  /** Sampling temperature [0, 2]. Already gated by config-resolver; forwarded verbatim. Omitted when undefined. */
  temperature?: number | null;
  /** Ask the provider for fast mode; the gateway sends it only to a model priced in it. */
  fastMode?: boolean;
  /** When true, the current conversation state is rendered read-only into the system prompt. */
  stateInPromptEnabled?: boolean;
  /** When true, inject the current date/time into every turn (resolved from instance config). */
  datetimeInjectionEnabled?: boolean;
  /** The agent's resolved datetime formatting; absent = the deployment default. */
  datetime?: DatetimeSettings;
  /** Per-instance prompt-cache control, forwarded to the ai-gateway ChatRequest. */
  cacheConfig?: { enabled: boolean; ttl: "5m" | "1h"; userTurn?: boolean };
  /** Informational opt-out hint to render into the prompt (set when the instance enables it). */
  optoutHint?: { stopKeywords: string[]; resumeKeywords: string[] };
  /** The agent's policy for text written alongside a tool call; null/absent = unset. */
  intermediateText?: IntermediateTextPolicy | null;
  /** The channel's veto on each tool, asked right before it runs (`IncomingMessage.toolGate`). */
  toolGate?: (toolName: string) => boolean;
  /** The turn's right to act (`IncomingMessage.turnAuthority`), asked right before each tool runs. */
  turnAuthority?: TurnAuthority;
  /** Told of each tool call and result as they happen (`IncomingMessage.toolObserver`). */
  toolObserver?: ToolObserver;
  /**
   * The run's record of its tool calls, shared by every pass of one turn (a
   * hook may ask for the reply again). Absent: this call opens its own.
   */
  turnJournal?: TurnJournal;
  /** When true, the exact LLM request payload (system + messages + tools) is captured and returned for debug. */
  debugEnabled?: boolean;
  /** The id the turn's assistant message is saved under; the agent's model calls are filed under it (request path). */
  messageId?: string;
  /** Harness categories to include (e.g. "room"). Tools with `harness: true` are only equipped when their category is in this set. */
  includeHarness?: Set<string>;
  /** Attachments from the current user message (images, files, etc.). */
  attachments?: Attachment[];
  /** Additional context prompt from webhook triggers. Injected as system prompt section. */
  contextPrompt?: string;
  /** The Room's mandate (`instance_room.prompt`). Injected as a system prompt section on Room cycles. */
  roomPrompt?: string;
  /**
   * Identity of the counterpart this conversation is with. When provided, a
   * `## Current channel` section is injected into the system prompt so the
   * agent always knows who it is talking to across channels (inbound or
   * webhook-triggered).
   */
  channelIdentity?: {
    /** Channel type, e.g. "whatsapp", "telegram", "slack", "web". */
    channel: string;
    /**
     * Channel-native identifier: phone in E.164 for WhatsApp, Telegram user/chat id,
     * Slack user id, etc. The agent reasons about it via the prompt.
     */
    channelId: string;
    /** Optional display name/username from the channel. */
    userName?: string;
  };
  /**
   * Current agent-invocation depth. 0 = top-level (human-initiated), 1 = called
   * by another agent. Passed from the `agent` channel adapter via IncomingMessage
   * metadata and threaded to `buildTools` so that synthesised `ask_{slug}` tools
   * can enforce the nesting limit (max depth 1).
   */
  agentCallDepth?: number;
  /**
   * Full agent-call metadata from IncomingMessage.metadata.agentCall.
   * When present, forwarded to the AI gateway so LangSmith can link the
   * child trace back to the caller's trace (best-effort).
   */
  agentCallMetadata?: ChatCallOptions["agentCallMetadata"];
  /** Cancellation signal propagated to the underlying LLM call. */
  abortSignal?: AbortSignal;
  /** Per-run shared conversation state buffer; its `.api()` is exposed to tools as `ctx.state`. */
  stateBuffer?: ConversationStateBuffer;
  /**
   * Whether an MCP oauth server may be attempted this turn (authorize link handed
   * out + tokens/PKCE verifier persisted against `conversationId`). Set true ONLY
   * by the conversational entry point, where a real user sits behind a stable,
   * reused conversationId. Room/webhook are "supervise-direct" and mint a FRESH
   * conversationId every cycle (design spec §8.3) — leave this unset (defaults to
   * false in buildMcpTools) there, or oauth servers get attempted with no one to
   * authorize and leak an unreused oauth_states/principal_secrets row every cycle.
   */
  allowOAuth?: boolean;
  /** The agent's MCP servers when the turn already read them (`startMcpConnections`). */
  mcpServers?: Promise<McpServerRecord[]>;
}

export interface SupervisorOutput {
  outcome: TurnOutcome;
  text: string;
  /** Per-step multi-step trace from the underlying LLM. Empty array → single-step. */
  steps: StepDetail[];
  /** Aggregated reasoning details (Anthropic signed blocks, OpenAI summaries). */
  reasoning?: ReasoningDetail[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    /** The 5-minute-TTL share of `cacheCreationInputTokens`, when the provider reports a TTL split. */
    cacheCreation5mInputTokens?: number;
  };
  /** Model id actually used for this turn (e.g. "claude-sonnet-5"). */
  model: string;
  /** Provider that served the model (e.g. "anthropic", "openai"). */
  provider: string;
  /** USD cost split (input/cache/output/total) — persisted per-message. */
  cost?: CostBreakdown;
  /** Whether extended thinking was requested for this turn. */
  thinking?: boolean;
  /** Sampling temperature requested (undefined → provider default). */
  temperature?: number;
  durationMs: number;
  toolBuildingMs: number;
  toolCallTraces?: ToolCallTrace[];
  ttfbMs?: number;
  /**
   * Set to `true` by a tool whose execution already delivered the outbound reply
   * (e.g. `send_whatsapp_template`). Consumers (webhook-engine, channel handlers)
   * should skip sending `text` as a free-form message when this is true.
   */
  replyHandled?: boolean;
  /**
   * Concatenation of every `replyText` returned by tools in this run. When
   * `replyHandled` is true, this holds the actual content delivered to the
   * user and should be persisted to conversation history in place of `text`
   * (which would otherwise be the supervisor's meta-commentary).
   */
  replyText?: string;
  /**
   * The turn's messages as the model received them: the user message (content
   * parts and volatile tail included), the step-by-step response messages, and
   * the fingerprint of the system prompt, tools and model they ran under.
   * Persisted only by agents that replay their history exactly.
   */
  exactTurn?: ExactTurn;
}

/** Shared mutable signals accumulated across tool calls within a single supervise() run. */
interface SupervisorSignals {
  replyHandled: boolean;
  replyTexts: string[];
  /** The channel's veto, asked by every tool wrapper right before the tool runs. */
  toolGate?: (toolName: string) => boolean;
  /** The turn's right to act, asked by every tool wrapper after the channel's veto. */
  turnAuthority?: TurnAuthority;
  /** Told by every tool wrapper of the call and of its result. */
  toolObserver?: ToolObserver;
  /** The turn the tools run in, so what a tool asks the model is filed under its run (request path). */
  turn?: { messageId: string; debug: boolean };
  /** The run's record: each tool call is written before it runs and gets its idempotency key from it. */
  journal?: TurnJournal;
  /**
   * The calls earlier passes of this run made, when there were any: this pass
   * writes the reply again, so no tool runs; a call made before gets its
   * recorded result back, once.
   */
  replay?: CompletedToolCall[];
}

/** What the model reads for a tool the channel stopped: the turn was cut short before it ran. */
const TOOL_NOT_RUN = "Not run: the user interrupted this turn before the tool started. Nothing was done.";
/** What the model reads for a tool its turn's authority refused: the turn may no longer act. */
const TOOL_NOT_ADMITTED = "Not run: this turn may no longer act on the conversation. Nothing was done.";
/** What the model reads for a new tool call while the reply is written again after tools already ran. */
const TOOL_OFF =
  "Not run: tools are off while this reply is written again; the calls already made keep their results. Nothing was done.";

/** JSON with sorted keys, so two inputs equal in content compare equal whatever their key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A tool call in a pass that writes the reply again: nothing runs. The
 * same call made by an earlier pass of the run (same tool, same input) gets
 * that call's result, each recorded call at most once; any other call gets
 * TOOL_OFF. A tool that wrote or sent something is therefore never run twice
 * by a regeneration.
 */
function replayedCall(signals: SupervisorSignals, replay: CompletedToolCall[], toolName: string, input: unknown): unknown {
  const wanted = canonicalJson(input);
  const at = replay.findIndex((call) => call.toolName === toolName && canonicalJson(call.input) === wanted);
  if (at < 0) return { error: TOOL_OFF, notRun: true };
  const [call] = replay.splice(at, 1);
  if ("error" in call!.outcome) return { error: call!.outcome.error };
  noteReplySignals(signals, call!.outcome.output);
  return call!.outcome.output;
}

/** A tool's reserved result fields (`replyHandled`, `replyText`), folded into the run's signals. */
function noteReplySignals(signals: SupervisorSignals | undefined, output: unknown): void {
  if (!signals || output == null || typeof output !== "object") return;
  const out = output as Record<string, unknown>;
  if (out.replyHandled === true) signals.replyHandled = true;
  if (typeof out.replyText === "string" && out.replyText.length > 0) signals.replyTexts.push(out.replyText);
}

/**
 * Run an admitted tool call under the run's journal: the call is written, and
 * awaited, before `run` starts, which gets the call's idempotency key; its
 * outcome is written after, not awaited. Without a journal `run` just runs.
 */
async function journaledCall(
  signals: SupervisorSignals | undefined,
  at: { step: number; index: number } | undefined,
  toolName: string,
  input: unknown,
  toolCallId: string | undefined,
  run: (idempotencyKey: string | undefined) => Promise<unknown>,
): Promise<unknown> {
  const journal = signals?.journal;
  if (!journal || !at) return run(undefined);
  const call = await journal.beginToolCall({ ...at, toolName, input, toolCallId });
  let outcome: ToolCallOutcome;
  try {
    const output = await run(call.idempotencyKey);
    outcome = { output };
    return output;
  } catch (err) {
    outcome = { error: errMsg(err) };
    throw err;
  } finally {
    journal.endToolCall(call, outcome!);
  }
}

/**
 * Whether a tool may start: the channel's veto first (its point of no return),
 * then the turn's authority. Without an authority nothing is awaited.
 */
async function toolAdmitted(signals: SupervisorSignals | undefined, toolName: string): Promise<true | string> {
  if (signals?.toolGate && !signals.toolGate(toolName)) return TOOL_NOT_RUN;
  const authority = signals?.turnAuthority;
  if (authority && !(authority.valid() && (await authority.admit("tool")) && authority.valid())) return TOOL_NOT_ADMITTED;
  return true;
}

export interface SupervisorStreamOutput {
  textStream: AsyncIterable<string>;
  fullStream: AsyncIterable<unknown>;
  completed: Promise<SupervisorOutput>;
}

/**
 * Serialize tool output for `tool_audit_logs.output` — redacted and capped.
 *
 * This used to be a bare `JSON.stringify` with neither, despite the name and the
 * old docblock claiming truncation. Every tool result therefore landed in the
 * audit table whole and in the clear, which made that table a second, unencrypted
 * copy of whatever the tools touched.
 */
function safeOutputPreview(output: unknown): string | undefined {
  const raw = serializeForLog(output);
  if (!raw || raw === "null" || raw === "undefined") return undefined;
  return raw;
}

/** Wrap a built tool with audit timing/output capture for the tool phase. Exported for tests only. */
export function wrapToolWithAudit(
  name: string,
  builtTool: Tool,
  instanceId: InstanceSlug,
  agentId: InstanceUuid,
  conversationId?: string,
  toolCallTraces?: ToolCallTrace[],
  signals?: SupervisorSignals,
): Tool {
  const original = builtTool as {
    description?: string;
    inputSchema: unknown;
    execute?: (...args: unknown[]) => Promise<unknown>;
    toModelOutput?: unknown;
  };
  if (!original.execute) return builtTool;

  const originalExecute = original.execute;
  return observeTool(name, aiTool({
    description: original.description ?? "",
    inputSchema: original.inputSchema as never,
    // Kept from the tool: an MCP tool's `toModelOutput` is what hands the model
    // an image block as an image. Without it the result reaches the model as
    // JSON, the image as a base64 string it cannot see and that can overflow
    // the context.
    ...(original.toModelOutput ? { toModelOutput: original.toModelOutput as never } : {}),
    execute: async (params: any, options?: { toolCallId?: string; messages?: unknown[] }) => {
      // Taken before anything is awaited, so the calls of one model step are
      // numbered in the order the model made them.
      const at = signals?.journal?.position(options?.messages?.length ?? 0);
      if (signals?.replay) return replayedCall(signals, signals.replay, name, params);
      const toolStart = Date.now();
      const emitToolEnd = emitToolStart({ toolName: name, args: params, conversationId, instanceSlug: instanceId });

      // Asked here, right before the call. The channel's veto is synchronous, so
      // nothing awaited sits between its answer and the run; the authority's
      // admission is awaited only when the turn has one.
      const admitted = signals?.turnAuthority
        ? await toolAdmitted(signals, toModelToolName(name))
        : signals?.toolGate && !signals.toolGate(toModelToolName(name))
          ? TOOL_NOT_RUN
          : true;
      if (admitted !== true) {
        toolCallTraces?.push({ name, duration_ms: Date.now() - toolStart, success: false });
        emitToolEnd({ kind: "error", message: admitted });
        return { error: admitted, notRun: true };
      }

      const auditCall = auditStore.beginToolCall(name, agentId);
      try {
        const toolCallId = options?.toolCallId;
        const output = await journaledCall(signals, at, name, params, toolCallId, (idempotencyKey) => {
          // The key reaches the tool's context (`ToolContext.idempotencyKey`) through the call's options.
          const run = () => auditCall.run(() => originalExecute(params, { ...options, ...(idempotencyKey ? { idempotencyKey } : {}) }));
          return toolCallId ? runAs({ kind: "tool", name, toolCallId }, run, signals?.turn) : run();
        });
        const durationMs = Date.now() - toolStart;
        const hasError = output != null && typeof output === "object" && "error" in output;
        if (hasError) {
          log.error("supervisor", `tool error [${name}]`, (output as Record<string, unknown>).error);
        }
        noteReplySignals(signals, output);
        toolCallTraces?.push({ name, duration_ms: durationMs, success: !hasError });
        auditCall.end(durationMs, safeOutputPreview(output));
        emitToolEnd({ kind: "success", output });
        return output;
      } catch (err) {
        const durationMs = Date.now() - toolStart;
        toolCallTraces?.push({ name, duration_ms: durationMs, success: false });
        auditCall.end(durationMs);
        emitToolEnd({ kind: "error", message: errMsg(err) });
        throw err;
      }
    },
  }), signals?.toolObserver);
}

/**
 * Tell `observer` of the tool's call and of what the model gets back, around
 * whatever the tool does (the gate, the audit). A tool that throws is reported
 * as an error result. Without an observer the tool is returned as it is.
 */
export function observeTool(name: string, builtTool: Tool, observer?: ToolObserver): Tool {
  const execute = (builtTool as { execute?: (params: unknown, options?: { toolCallId?: string }) => Promise<unknown> }).execute;
  if (!observer || !execute) return builtTool;
  const toolName = toModelToolName(name);
  return {
    ...builtTool,
    execute: async (params: unknown, options?: { toolCallId?: string }) => {
      const toolCallId = options?.toolCallId;
      if (!toolCallId) return execute(params, options);
      observer.onToolCall({ toolCallId, toolName, input: params });
      try {
        const output = await execute(params, options);
        observer.onToolResult({ toolCallId, output });
        return output;
      } catch (err) {
        observer.onToolResult({ toolCallId, output: { error: errMsg(err) } });
        throw err;
      }
    },
  } as Tool;
}

/**
 * Tell `observer`, once the model has finished, of the calls the SDK refused:
 * they never reached a tool, so {@link observeTool} did not see them. A call
 * that ran has its start time.
 */
function reportRefusedCalls(steps: readonly StepDetail[], observer: ToolObserver): void {
  for (const step of steps) {
    for (const { toolCallId, toolName, args, startedAt } of step.toolCalls) {
      const refused = step.toolResults?.find((r) => r.toolCallId === toolCallId);
      if (startedAt || !refused) continue;
      observer.onToolCall({ toolCallId, toolName: toModelToolName(toolName), input: args });
      observer.onToolResult({ toolCallId, output: refused.result });
    }
  }
}

interface BuildToolsOptions {
  instanceId: InstanceSlug;
  instanceUuid: InstanceUuid;
  secrets?: Record<string, string>;
  memoryEnabled?: boolean;
  knowledgeEnabled?: boolean;
  apiKeys?: ChatRequest["apiKeys"];
  provider?: string;
  /** The agent's pinned model, handed to a spawnTask sub-agent. */
  model?: string;
  /** The turn's cancellation signal, handed to a spawnTask sub-agent. */
  abortSignal?: AbortSignal;
  /** The turn's tracing, so a tool's `ctx.ai` call is traced with the turn. */
  langsmith?: ChatRequest["langsmith"];
  conversationId?: string;
  toolCallTraces?: ToolCallTrace[];
  includeHarness?: Set<string>;
  attachments?: Attachment[];
  signals?: SupervisorSignals;
  /** Current agent invocation depth (0 = top-level). Used when synthesising `ask_{slug}` tools. */
  agentCallDepth?: number;
  /** Per-run shared conversation state buffer; its `.api()` becomes `ctx.state`. */
  stateBuffer?: ConversationStateBuffer;
}

/** Build the tool set scoped to an instance, filtered by DB-stored enabled tool names. */
async function buildTools(opts: BuildToolsOptions) {
  const { instanceId, instanceUuid, secrets, memoryEnabled, knowledgeEnabled, apiKeys, provider, model, abortSignal, langsmith, conversationId, toolCallTraces, includeHarness, attachments, signals, agentCallDepth, stateBuffer } = opts;
  // No rows means no tools. This used to mean "enable everything", which made
  // the empty tool set indistinguishable from the full one: disabling every
  // tool in the panel granted the agent the entire registry instead of none of
  // it, and an instance seeded before the tool catalog synced started life with
  // full access. An agent's tool set is now always exactly what is stored.
  const enabledNames = await getEnabledToolNames(instanceUuid);

  const tools: Record<string, Tool> = {};
  for (const [name, def] of getToolRegistry()) {
    if (def.metaTool) continue; // Meta-tools are built separately below
    // Harness tools bypass instance_tools enablement — they are injected by the engine when includeHarness matches
    const isHarnessIncluded = def.harness && includeHarness?.has(def.category ?? "general");
    if (isHarnessIncluded || enabledNames.has(name)) {
      // Skip memory-category tools when memory is disabled for this instance
      if (memoryEnabled === false && def.category === "memory") continue;
      // Skip knowledge-category tools when knowledge is disabled for this instance
      if (knowledgeEnabled === false && def.category === "knowledge") continue;
      // Skip harness tools unless their category is explicitly included
      if (def.harness && !isHarnessIncluded) continue;
      // Skip tools whose MANDATORY secret keys this agent has not set. The rule,
      // and why an optional spec is deliberately not checked here, is in
      // `missingRequiredSecrets`.
      if (missingRequiredSecrets(def.requiredSecrets, secrets).length > 0) continue;
      // Scope secrets to the keys this tool declares (least-privilege, enforced):
      // a tool — especially third-party plugin code — only ever sees the secrets
      // it declared in requiredSecrets; anything else is simply absent.
      const declaredSecretKeys = new Set(normalizeRequiredSecrets(def.requiredSecrets).map((s) => s.key));
      const ctx: ToolContext = {
        instanceId,
        secrets: scopeSecrets(secrets, declaredSecretKeys),
        audit: createAuditLogger(name, instanceUuid, conversationId),
        conversationId,
        attachments,
        apiKeys,
        provider,
        state: stateBuffer?.api(),
        // Read-only recent-history accessor (SDK ConversationHistoryApi). Lazy:
        // built here so tools that read `ctx.conversation` (e.g. specialty
        // classification in searchAppointmentSlots) work, mirroring what the hook
        // function-action already provides. No query until a tool actually calls it.
        conversation: conversationId ? buildConversationApi(conversationId) : undefined,
        // Bound to THIS conversation: a handle minted in another one is not
        // takeable here, so the store needs no per-tool authorization of its own.
        artifacts: artifactApiFor(instanceUuid, conversationId),
        // No `model`: a pinned model would override the tier the tool asks for.
        ai: agentAi({ provider, apiKeys, abortSignal, langsmith }, { conversationId, instanceId, agentId: instanceUuid, purpose: "tool" }),
        abortSignal,
      };
      // ctx.oauth closes over ctx, so it is assigned after the literal.
      ctx.oauth = makeOAuthAccess(ctx);
      const built = buildTool(def, ctx);
      // The name sent to the MODEL must match [a-zA-Z0-9_-]+ (Bedrock rejects
      // ':', and OpenAI/Anthropic want the same). Namespaced plugin tools
      // (`<ns>:<name>`) are presented with a safe separator (`__`); the canonical
      // ':' name stays the identity everywhere else (governance/audit via the
      // closure below, DB enablement, UI). The AI SDK looks the tool up by this
      // Record key, so no reverse mapping is needed on the tool-call round-trip.
      const modelToolName = toModelToolName(name);
      if (modelToolName in tools) {
        log.warn("supervisor", `Tool name collision after sanitization: "${name}" → "${modelToolName}" already equipped — skipping`);
        continue;
      }
      tools[modelToolName] = wrapToolWithAudit(name, built, instanceId, instanceUuid, conversationId, toolCallTraces, signals);
    }
  }

  // --- agent-to-agent invocation: synthesise a tool per "agent:<targetSlug>" entry ---
  // The catalog row is managed by agent-tool-sync when the callee enables/disables
  // its `agent` channel; here we look up the target instance + its running
  // AgentChannelAdapter and wrap a `buildAgentInvokeTool` into an aiTool.
  // Through `agentToolTarget`, not two inline `"agent:"` literals: the write-side
  // gate (the tools API) already uses the shared helper, so a hand-rolled copy
  // HERE — the enforcement point — is a fail-open drift waiting to happen. Change
  // the prefix and the backstop stops matching while the write gate keeps working.
  const agentEntries = [...enabledNames].filter((n) => agentToolTarget(n) !== null);
  if (agentEntries.length > 0) {
    const currentDepth = agentCallDepth ?? 0;

    /*
      Two queries for the whole set, not three per entry.

      This loop used to call `findInstanceBySlug` and then
      `agentsShareOrganization` — itself two `readAgentScope` reads, one of them
      for the CALLER and so identical on every iteration — which is three
      serialized round trips per sub-agent, on the request path of every turn,
      before the model is called. Twenty sub-agents meant sixty.

      The caller's own scope is read once; the targets come back in a single
      keyed read that carries their organization with them.
    */
    const callerScope = await readAgentScope(instanceId);
    const targets = await findAgentHandoffTargets(
      agentEntries.map((n) => asInstanceSlug(agentToolTarget(n)!)),
    );

    for (const entryName of agentEntries) {
      const targetSlug = agentToolTarget(entryName)!;
      const target = targets.get(targetSlug);
      if (!target) {
        log.warn("supervisor", `agent tool '${entryName}': target instance not found`);
        continue;
      }
      // Tenancy backstop, independent of how the row got into instance_tools:
      // an `ask_` handoff runs the target's whole pipeline, so it must never
      // cross an organization boundary. The tools API rejects such an entry at
      // write time; this also neutralises rows written before that gate existed.
      // Fail-closed on an unresolvable caller, exactly as agentsShareOrganization did.
      const sameOrg =
        targetSlug === instanceId ||
        (callerScope !== null && callerScope.organizationId === target.organizationId);
      if (!sameOrg) {
        log.error("supervisor", `agent tool '${entryName}': target is in another organization — skipped`);
        continue;
      }
      // An inactive agent takes no traffic, a handoff included. Its adapter is
      // stopped too; the status is asked apart so the rule has one owner.
      if (!isAgentActive(target)) {
        log.warn("supervisor", `agent tool '${entryName}': target agent is not active`);
        continue;
      }
      const adapter = channelManager.getAdapter(target.slug, "agent") as AgentChannelAdapter | undefined;
      if (!adapter) {
        log.warn("supervisor", `agent tool '${entryName}': target has 'agent' channel disabled`);
        continue;
      }
      const synth = buildAgentInvokeTool({
        target: {
          id: target.id,
          slug: target.slug,
          name: target.name,
          description: target.description,
        },
        callerSlug: instanceId,
        callerConversationId: conversationId ?? `${instanceId}:unknown`,
        parentTraceId: undefined,
        currentDepth,
        timeoutMs: (await resolvePlatformSettings()).agentCallTimeoutMs,
        dispatch: (input) => adapter.dispatch(input),
      });
      const handoff = synth.execute as (args: { prompt: string }) => Promise<string>;
      tools[synth.name] = observeTool(synth.name, aiTool({
        description: synth.description,
        inputSchema: synth.inputSchema,
        // The channel's veto covers a handoff too: the other agent can write.
        execute: async (args: { prompt: string }, options?: { toolCallId?: string; messages?: unknown[] }) => {
          const at = signals?.journal?.position(options?.messages?.length ?? 0);
          if (signals?.replay) return replayedCall(signals, signals.replay, synth.name, args);
          const admitted = await toolAdmitted(signals, synth.name);
          return admitted === true
            ? journaledCall(signals, at, synth.name, args, options?.toolCallId, () => handoff(args))
            : { error: admitted, notRun: true };
        },
      }), signals?.toolObserver);
    }
  }

  // spawnTask: meta-tool built last so the sub-agent's tool set is a snapshot of
  // everything `buildTools` has assembled by this point — core/plugin tools plus
  // the ask_* agent handoffs. Passing `{ ...tools }` ensures the sub-agent cannot
  // see spawnTask inserted on the next line — the factory itself also strips
  // spawnTask defensively (no self-recursion).
  //
  // NOT included: MCP tools. They are merged into the tool set by the CALLER,
  // after `buildTools` returns, so this snapshot never contains them. That is
  // intentional, not an oversight: MCP servers are untrusted third-party code
  // configured per agent, and a sub-agent runs unattended with no user in the loop
  // to notice a misbehaving external tool. Keeping them on the supervisor's turn
  // only bounds their blast radius. Moving the merge before this point would
  // silently hand every MCP tool to every sub-agent.
  if (enabledNames.has("spawnTask")) {
    const spawnTool = createTaskTool({ ...tools }, { apiKeys, instanceId, agentId: instanceUuid, conversationId, provider, model, abortSignal });
    tools.spawnTask = wrapToolWithAudit("spawnTask", spawnTool, instanceId, instanceUuid, conversationId, toolCallTraces, signals);
  }

  return tools;
}

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

interface SupervisorContext {
  instanceId: InstanceSlug;
  agentId: InstanceUuid;
  tools: Record<string, Tool>;
  systemPrompt: string;
  messages: ModelMessage[];
  /** Fingerprint of the system prompt, tools and model of this request (see `requestPrefixKey`). */
  prefixKey: string;
  toolBuildingMs: number;
  toolCallTraces: ToolCallTrace[];
  signals: SupervisorSignals;
  /** Closes every MCP client opened for this turn. Always await it, win or lose. */
  mcpClose: () => Promise<void>;
}

/**
 * Build user message content — multimodal (array) when attachments are present,
 * plain string otherwise (backward compatible).
 *
 * The per-turn volatile context (datetime, channel identity, summary, state,
 * opt-out hint) is prepended here, wrapped in a `<context>` block, so it rides
 * the TAIL of the messages after the cacheable system/history prefix instead of
 * invalidating it from inside the system prompt. Empty `turnContext` → the raw
 * message is used unchanged (backward compatible).
 */
export function buildUserContent(
  message: string,
  turnContext: string,
  attachments?: Attachment[],
): string | UserContent {
  const hasCtx = turnContext.length > 0;

  // Fast path: no volatile context and no attachments → plain string (backward compatible).
  if (!hasCtx && !attachments?.length) return message;

  // User words FIRST (stable — the block the cache breakpoint targets); attachments
  // next; volatile context LAST (must stay after the last breakpoint so it never
  // invalidates the cached prefix). Separate blocks also let the model tell the
  // user's words apart from system-injected context.
  //
  // Skip an EMPTY user-words block: an image/document sent with no caption arrives
  // as message === "" (see the channel adapters), and a LEADING empty text block is
  // rejected by Anthropic/Bedrock ("text content blocks must be non-empty"). The
  // volatile <context> tail below still rides after the attachments.
  const parts: UserContent = [];
  if (message) parts.push({ type: "text", text: message });

  for (const att of attachments ?? []) {
    if (!att.data) continue;
    const isImage = att.type === "image" || att.mimeType?.startsWith("image/");
    if (isImage) {
      parts.push({ type: "image" as const, image: att.data, mediaType: att.mimeType });
    } else {
      parts.push({
        type: "file" as const,
        data: att.data,
        mediaType: att.mimeType ?? "application/octet-stream",
      });
    }
  }

  if (hasCtx) {
    parts.push({ type: "text" as const, text: `<context>\n${turnContext}\n</context>` });
  }

  // Degenerate case (all attachments lacked data, no context, empty message): fall
  // back to the raw string rather than emit an empty content array.
  return parts.length > 0 ? parts : message;
}

async function prepareSupervisor(input: SupervisorInput): Promise<SupervisorContext> {
  // A newer message may have cancelled the turn while its context was read and its hooks ran.
  input.abortSignal?.throwIfAborted();
  const instanceSlug = input.instanceId;

  // Keep the turn's identity. Standalone callers can start with just a slug.
  const instanceUuid = input.agentId ??
    (await resolveInstanceUuid(instanceSlug)) ?? (await findInstanceBySlug(instanceSlug))?.id;
  if (!instanceUuid) {
    throw new Error(`Instance not found: "${instanceSlug}"`);
  }

  const toolCallTraces: ToolCallTrace[] = [];
  const journal = input.turnJournal ?? openTurnJournal({ instanceId: instanceSlug, conversationId: input.conversationId });
  // Calls an earlier pass of this run made: this pass writes the reply again with their results.
  const replay = [...journal.completedToolCalls()];
  const signals: SupervisorSignals = {
    replyHandled: false,
    replyTexts: [],
    ...(input.toolGate ? { toolGate: input.toolGate } : {}),
    ...(input.turnAuthority ? { turnAuthority: input.turnAuthority } : {}),
    ...(input.toolObserver ? { toolObserver: input.toolObserver } : {}),
    ...(input.messageId ? { turn: { messageId: input.messageId, debug: input.debugEnabled ?? false } } : {}),
    journal,
    ...(replay.length > 0 ? { replay } : {}),
  };
  const toolBuildStart = Date.now();
  const tools = await buildTools({
    instanceId: instanceSlug,
    instanceUuid,
    secrets: input.secrets,
    memoryEnabled: input.memoryEnabled,
    knowledgeEnabled: input.knowledgeEnabled,
    apiKeys: input.apiKeys,
    provider: input.provider,
    model: input.model,
    abortSignal: input.abortSignal,
    langsmith: input.langsmith,
    conversationId: input.conversationId,
    toolCallTraces,
    includeHarness: input.includeHarness,
    attachments: input.attachments,
    signals,
    agentCallDepth: input.agentCallDepth,
    stateBuffer: input.stateBuffer,
  });
  const toolBuildingMs = Date.now() - toolBuildStart;

  // MCP tools are additive: merge them in after core tools so an MCP server
  // can never clobber a core/plugin tool name (warn instead of overwrite —
  // core tools are DB-governed, MCP servers are instance-configured and less trusted).
  const mcp = await buildMcpTools({
    instanceUuid,
    instanceSlug,
    conversationId: input.conversationId,
    abortSignal: input.abortSignal,
    allowOAuth: input.allowOAuth ?? false,
    servers: input.mcpServers,
    provider: input.provider,
  });

  // Everything below opens no new resources, but it DOES await (DB calls in
  // buildSupervisorSystemPrompt) and can throw before `ctx` (carrying
  // `mcpClose`) reaches the caller. If that happens, close the just-opened
  // MCP clients here — otherwise they leak (the caller never gets `mcpClose`).
  try {
    for (const [name, mcpTool] of Object.entries(mcp.tools)) {
      if (name in tools) {
        log.warn("supervisor", `MCP tool name collision: "${name}" already equipped by a core/plugin tool — skipping`);
        continue;
      }
      // MCP tools bypass buildTools' per-tool ctx (they're pre-built by the SDK),
      // but still go through the same audit wrapper as every other tool so a
      // call records a toolCallTraces entry + tool-error log, keyed by the
      // tool's already-namespaced model name (mcp__<slug>__<tool>).
      tools[name] = wrapToolWithAudit(name, mcpTool, instanceSlug, instanceUuid, input.conversationId, toolCallTraces, signals);
    }

    const { system: systemPrompt, conversationSystem, turnContext } = await buildSupervisorSystemPrompt({
      tools,
      instanceId: instanceUuid,
      instanceSlug,
      memoryEnabled: input.memoryEnabled,
      conversationSummary: input.conversationSummary,
      contextPrompt: input.contextPrompt,
      roomPrompt: input.roomPrompt,
      channelIdentity: input.channelIdentity,
      conversationState: input.stateInPromptEnabled ? input.stateBuffer?.snapshot() : undefined,
      datetimeInjectionEnabled: input.datetimeInjectionEnabled,
      datetime: input.datetime,
      optoutHint: input.optoutHint,
      intermediateText: input.intermediateText ?? undefined,
    });

    pipelineLog.systemPrompt(instanceSlug, systemPrompt);
    pipelineLog.supervisorStart(instanceSlug, Object.keys(tools).length);

    // Build user message — multimodal when attachments are present. The per-turn
    // volatile context rides the tail of this message (see buildUserContent).
    const userContent = buildUserContent(input.message, turnContext, input.attachments);
    // Conversation-only system text leads the history: the gateway sends it
    // after the cached agent prompt, ahead of the history's own system rows.
    const history: ModelMessage[] = [
      ...(conversationSystem ? [{ role: "system" as const, content: conversationSystem }] : []),
      ...(input.conversationHistory ?? []),
    ];
    const prefixKey = requestPrefixKey({
      system: systemPrompt,
      messages: history,
      tools,
      provider: input.provider,
      model: input.model,
    });
    // An exactly replayed turn keeps its signed thinking blocks only while the
    // prefix they are bound to is unchanged; a history without such turns comes
    // back as the same array.
    const replayed = withoutStaleReasoning(history, prefixKey);
    // A stored turn names an MCP tool by the key it had then; on a provider
    // with a shorter limit that key is renamed, or the request is rejected
    // (#424). Renaming makes new message objects, so it runs AFTER
    // `withoutStaleReasoning`, which recognises a replayed turn by its object.
    const messages: ModelMessage[] = [
      ...(mcp.history ? fitHistoryToolNames(replayed, mcp.history) : replayed),
      { role: "user", content: userContent },
    ];

    return { instanceId: instanceSlug, agentId: instanceUuid, tools, systemPrompt, messages, prefixKey, toolBuildingMs, toolCallTraces, signals, mcpClose: mcp.close };
  } catch (err) {
    await mcp.close().catch(() => { /* best-effort */ });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The ChatRequest and call options both entry points hand to the gateway, so a
 * new request field is added once.
 */
function buildChatArgs(
  input: SupervisorInput,
  ctx: SupervisorContext,
): [ChatRequest, ChatCallOptions] {
  return [
    {
      tier: "standard",
      provider: input.provider,
      model: input.model,
      thinking: input.thinkingEnabled ?? false,
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(input.temperature != null ? { temperature: input.temperature } : {}),
      ...(input.fastMode ? { fast: true } : {}),
      apiKeys: input.apiKeys,
      langsmith: input.langsmith,
      system: ctx.systemPrompt,
      messages: ctx.messages,
      tools: ctx.tools,
      maxSteps: 15,
      abortSignal: input.abortSignal,
      captureDebug: input.debugEnabled ?? false,
      cacheConfig: input.cacheConfig,
      ...(input.intermediateText ? { intermediateText: input.intermediateText } : {}),
    },
    {
      conversationId: input.conversationId,
      instanceId: ctx.instanceId,
      agentId: ctx.agentId,
      agentCallMetadata: input.agentCallMetadata,
      ...(input.messageId ? { messageId: input.messageId } : {}),
    },
  ];
}

function toolDetails(ctx: SupervisorContext, ttfbMs?: number) {
  return {
    toolBuildingMs: ctx.toolBuildingMs,
    toolCallTraces: ctx.toolCallTraces.length > 0 ? ctx.toolCallTraces : undefined,
    ...(ttfbMs !== undefined ? { ttfbMs } : {}),
    replyHandled: ctx.signals.replyHandled || undefined,
    replyText: ctx.signals.replyTexts.length > 0 ? ctx.signals.replyTexts.join("\n\n") : undefined,
  };
}

// A rejected continuation has no SDK steps. Only the calls admitted and completed
// in this pass can turn that rejection into a record for the normal commit gate.
function failedAfterTools(err: unknown, input: SupervisorInput, ctx: SupervisorContext, start: number, ttfbMs?: number): SupervisorOutput {
  const calls = ctx.signals.journal?.completedToolCalls();
  if (input.abortSignal?.aborted || ctx.signals.replay || !calls?.length) throw err;

  const steps: StepDetail[] = [];
  for (const call of calls) {
    let step = steps.at(-1);
    if (step?.index !== call.step) {
      step = {
        index: call.step, stepType: call.step === 0 ? "initial" : "tool-result",
        text: "", finishReason: "tool-calls", durationMs: 0, toolCalls: [], toolResults: [],
      };
      steps.push(step);
    }
    const toolCallId = call.toolCallId ?? call.idempotencyKey;
    step.toolCalls.push({ toolCallId, toolName: call.toolName, args: call.input });
    if ("output" in call.outcome) step.toolResults!.push({ toolCallId, result: call.outcome.output });
  }
  const { promptTokens = 0, completionTokens = 0, cachedInputTokens, cacheCreationInputTokens, cacheCreation5mInputTokens } =
    usageCompletedBeforeFailure(err) ?? {};
  return {
    outcome: { kind: "failed", reason: "provider_error" },
    text: "",
    steps,
    usage: {
      promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
      cachedInputTokens, cacheCreationInputTokens, cacheCreation5mInputTokens,
    },
    ...resolveEffectiveModelSelection(input.provider, input.model),
    durationMs: Date.now() - start,
    ...toolDetails(ctx, ttfbMs),
  };
}

/** Map a gateway response to the supervisor's output; `ttfbMs` only exists on the streamed path. */
function toSupervisorOutput(
  response: Awaited<ReturnType<typeof chat>>,
  ctx: SupervisorContext,
  ttfbMs?: number,
): SupervisorOutput {
  return {
    outcome: providerOutcome(response),
    text: response.text,
    steps: response.steps,
    ...(response.reasoning ? { reasoning: response.reasoning } : {}),
    usage: response.usage,
    model: response.model,
    provider: response.provider,
    ...(response.cost ? { cost: response.cost } : {}),
    thinking: response.thinking,
    temperature: response.temperature,
    durationMs: response.durationMs,
    ...toolDetails(ctx, ttfbMs),
    exactTurn: {
      user: ctx.messages[ctx.messages.length - 1],
      response: response.responseMessages ?? [],
      prefixKey: ctx.prefixKey,
    },
  };
}

export async function superviseStream(input: SupervisorInput): Promise<SupervisorStreamOutput> {
  const ctx = await prepareSupervisor(input);

  // chatStream() can throw synchronously (unsupported streaming config,
  // resolveCallConfig failure) before any stream/`completed` object exists —
  // in that case the `.finally(() => ctx.mcpClose())` below never gets a
  // chance to attach, so close here instead.
  const start = Date.now();
  let stream: Awaited<ReturnType<typeof chatStream>>;
  try {
    stream = await chatStream(...buildChatArgs(input, ctx));
  } catch (err) {
    await ctx.mcpClose().catch(() => { /* best-effort */ });
    const result = failedAfterTools(err, input, ctx, start);
    async function* empty() { yield* []; }
    return { textStream: empty(), fullStream: empty(), completed: Promise.resolve(result) };
  }

  // Wrap textStream to capture TTFB (time to first token)
  let ttfbMs: number | undefined;
  const streamStart = Date.now();
  const ttfbTextStream = (async function* () {
    for await (const chunk of stream.textStream) {
      if (ttfbMs === undefined) ttfbMs = Date.now() - streamStart;
      yield chunk;
    }
  })();

  // The stream outlives this function's return, so MCP clients can't close
  // synchronously here — tear them down once `completed` settles (success or
  // error), via `.finally` on the mapped promise below.
  const completed = stream.response
    .then((response) => {
      pipelineLog.supervisorDone(ctx.instanceId, response.durationMs, response.text);
      return toSupervisorOutput(response, ctx, ttfbMs);
    }, (err) => failedAfterTools(err, input, ctx, start, ttfbMs))
    .finally(() => ctx.mcpClose());

  return {
    textStream: ttfbTextStream,
    fullStream: stream.fullStream,
    completed,
  };
}

export async function supervise(input: SupervisorInput): Promise<SupervisorOutput> {
  const ctx = await prepareSupervisor(input);

  const start = Date.now();
  try {
    const response = await chat(...buildChatArgs(input, ctx));
    if (input.toolObserver) reportRefusedCalls(response.steps, input.toolObserver);

    pipelineLog.supervisorDone(ctx.instanceId, response.durationMs, response.text);

    return toSupervisorOutput(response, ctx);
  } catch (err) {
    return failedAfterTools(err, input, ctx, start);
  } finally {
    // Non-streamed: the turn is fully done by the time we get here (success or
    // throw) — safe to tear down MCP clients synchronously.
    await ctx.mcpClose();
  }
}
