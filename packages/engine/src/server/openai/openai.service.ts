// SPDX-License-Identifier: AGPL-3.0-or-later

import { BadRequestException, BadGatewayException, Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import type { ModelMessage } from "ai";
import type { MessageHandler, StreamMessageHandler, StreamOutgoingMessage, TurnResult } from "../../channels/types.js";
import { MissingProviderKeyException } from "./missing-provider-key.exception.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionMessage,
} from "./openai.types.js";
import {
  findInstanceBySlug,
  listActiveInstances,
  resolvePrincipalOrgId,
  type Instance,
} from "../../instances/store.js";
import { asInstanceSlug, type InstanceSlug } from "../../instances/identifiers.js";
import { orgScope } from "../../authz/scope-filter.js";
import { NO_TRANSACTION } from "../../database/client.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { extractMappedFields } from "../../conversations/field-mapping.js";
import { flushConversationState } from "../../conversations/state.store.js";
import { agentConfigSource, servingConfigRef, type ConfigRef } from "../../instances/config-source/config-source.js";
import { isAgentActive } from "../../instances/agent-status.js";

/**
 * The two principal shapes that can reach GET /v1/models (see AuthGuard): a
 * per-instance API key, bound to a single agent, or a human/service principal
 * carrying an organization.
 */
export type ModelsPrincipal =
  | { readonly kind: "instance"; readonly instanceSlug: string }
  | { readonly kind?: undefined; readonly orgId?: string };

function checkFailure({ outcome, text }: TurnResult): void {
  if (outcome.kind !== "failed") return;
  if (outcome.reason === "missing_provider_key") throw new MissingProviderKeyException(text);
  throw new BadGatewayException({
    error: { message: "The turn failed.", type: "server_error", param: null, code: outcome.reason },
  });
}

@Injectable()
export class OpenAIService {
  private messageHandler!: MessageHandler;
  private streamMessageHandler!: StreamMessageHandler;

  setMessageHandler(handler: MessageHandler) {
    this.messageHandler = handler;
  }

  setStreamMessageHandler(handler: StreamMessageHandler) {
    this.streamMessageHandler = handler;
  }

  /**
   * The agents the caller is allowed to see.
   *
   * A per-instance API key is bound to ONE agent, so it only ever sees that one —
   * listing the whole deployment from a single agent's key was a cross-tenant
   * enumeration. Any other principal sees the active agents of its own
   * organization; when the organization cannot be resolved the list is empty
   * (fail closed) rather than every agent.
   */
  async listInstances(principal?: ModelsPrincipal): Promise<Instance[]> {
    if (principal?.kind === "instance") {
      const own = await findInstanceBySlug(asInstanceSlug(principal.instanceSlug));
      // The key is the Web channel's credential: with Web off it lists nothing.
      if (!own || !isAgentActive(own)) return [];
      return (await agentConfigSource().webChannelEnabled(own.id, await servingConfigRef(own.slug))) ? [own] : [];
    }
    const organizationId = await resolvePrincipalOrgId(principal?.orgId, NO_TRANSACTION);
    return organizationId ? listActiveInstances(orgScope(organizationId)) : [];
  }

  /**
   * `configRef` is the configuration the turn reads: the one serving the agent's
   * traffic, as the route resolved it when it let the request in. Absent (the
   * panel's playground), the live one.
   */
  async chatCompletion(
    request: ChatCompletionRequest,
    configRef?: ConfigRef,
  ): Promise<ChatCompletionResponse> {
    const { text, conversationHistory, instanceId, channelId, context } =
      this.prepareRequest(request);
    await this.preloadContext(instanceId, channelId, context, configRef);

    // Call the pipeline via messageHandler
    const result = await this.messageHandler({
      channelType: "web",
      channelId,
      instanceId,
      text,
      metadata: { conversationHistory },
      ...(configRef ? { configRef } : {}),
    });

    checkFailure(result);

    const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;

    // The pipeline reports what the turn actually spent; OpenAI-compatible
    // clients meter cost from this block, so report it rather than zeros.
    // Multi-step turns are already summed upstream. Falls back to 0 only when
    // the provider returned no usage at all.
    const promptTokens = result.usage?.promptTokens ?? 0;
    const completionTokens = result.usage?.completionTokens ?? 0;

    return {
      id: completionId,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: request.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: result.text },
          finish_reason: result.outcome.kind === "refused" ? "content_filter" : "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  /**
   * `signal` aborts the pipeline itself (the model, further tool steps, and the
   * persistence of the turn), not just the relay of its events: a caller that
   * hangs up on an answer should not keep paying for it.
   */
  async chatCompletionStream(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
    configRef?: ConfigRef,
  ): Promise<StreamOutgoingMessage> {
    const { text, conversationHistory, instanceId, channelId, context } =
      this.prepareRequest(request);
    await this.preloadContext(instanceId, channelId, context, configRef);

    const stream = await this.streamMessageHandler({
      channelType: "web",
      channelId,
      instanceId,
      text,
      metadata: { conversationHistory },
      ...(configRef ? { configRef } : {}),
    }, signal);
    if (stream.settled) checkFailure(await stream.completed);
    return stream;
  }

  /**
   * Project the request's call `context` onto the conversation state before the
   * turn, through the agent's `webContextFieldMapping`, so tools and hooks read
   * it from `ctx.state`. The pipeline loads the state after this, so even the
   * first turn's `conversation_start` hooks see it.
   */
  private async preloadContext(
    instanceId: InstanceSlug,
    channelId: string,
    context: Record<string, unknown> | undefined,
    configRef?: ConfigRef,
  ): Promise<void> {
    if (!context) return;
    const { webContextFieldMapping } = await resolveInstanceConfig(instanceId, configRef);
    if (Object.keys(webContextFieldMapping).length === 0) {
      throw new BadRequestException("This agent maps no web context fields: configure them before sending context");
    }
    let mapped: Record<string, unknown>;
    try {
      mapped = extractMappedFields(context, webContextFieldMapping);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : "Invalid context");
    }
    await flushConversationState(buildWebConversationId(instanceId, channelId), instanceId, mapped, []);
  }

  private prepareRequest(request: ChatCompletionRequest): {
    text: string;
    conversationHistory: ModelMessage[];
    instanceId: InstanceSlug;
    channelId: string;
    context?: Record<string, unknown>;
  } {
    const { messages, chat_id } = request;
    const context = parseContext(request.context);
    if (context && !chat_id) throw new BadRequestException("context requires chat_id");

    // Extract the last user message as the main text
    const lastUserMsg = [...messages]
      .reverse()
      .find((m) => m.role === "user");
    const text = lastUserMsg?.content ?? "";

    // Convert previous messages to ModelMessage[] for conversation history
    const lastUserIdx = lastUserMsg
      ? messages.lastIndexOf(lastUserMsg)
      : messages.length;
    const conversationHistory = this.toModelMessages(
      messages.slice(0, lastUserIdx),
    );

    /*
      Client-supplied `system` messages are NOT collected here any more.

      They used to travel as `metadata.systemMessages`, which `foldSystemMessages`
      appended to the operator's system prompt with a bare blank line, and which
      `afterResponse` then persisted as `system` rows — so `getRecentMessages`
      replayed them on every later turn of the conversation, including turns
      arriving from Telegram or WhatsApp. On a route that is `@Public()` and, at
      the default `auth_enabled = false`, unauthenticated, that was a way to edit
      an agent's persona from the outside and make the edit stick.

      Dropping them at the source is what makes the fix real: filtering only
      `toModelMessages` would have left this second path intact.
    */
    // The model field IS the instance slug. Shape is already guaranteed:
    // `openai.controller.ts` validates it against MODEL_SLUG_RE and answers 400
    // before this runs, so there is nothing to fall back to. Existence is
    // checked downstream by findInstanceBySlug.
    const instanceId = asInstanceSlug(request.model);

    const channelId = this.deriveChannelId(messages, chat_id);

    return { text, conversationHistory, instanceId, channelId, ...(context ? { context } : {}) };
  }

  /**
   * Derive a stable channelId for conversation tracking.
   * Priority: explicit chat_id from client → random UUID.
   * We intentionally avoid content-derived IDs so unrelated API clients cannot
   * collide into the same persisted conversation when they omit chat_id.
   */
  private deriveChannelId(messages: ChatCompletionMessage[], chatId?: string): string {
    if (chatId) return `api-${chatId}`;
    void messages;
    return `api-${randomUUID()}`;
  }

  /**
   * Client-supplied `system` messages are DROPPED, not honoured.
   *
   * They used to be kept, and `foldSystemMessages` concatenated them onto the end
   * of the operator's system prompt with a bare blank line — no tag, no marker of
   * provenance. On a route that is `@Public()` and, with `auth_enabled` at its
   * default, open, that let any caller append instructions to the agent's
   * persona; `afterResponse` then persisted them as `system` rows, so
   * `getRecentMessages` replayed the injection on every later turn of that
   * conversation, including turns arriving from Telegram or WhatsApp.
   *
   * Dropped rather than REJECTED with a 400, deliberately. The schema still
   * accepts the role because standard OpenAI clients always send one, and
   * because our own playground echoes back the history it loaded — which can
   * legitimately contain `system` rows the ENGINE wrote (a webhook's
   * contextPrompt is persisted exactly that way). We cannot tell our own echo
   * from a caller's injection, so we trust neither: the authoritative history
   * lives in the conversation store and is read from there.
   *
   * The agent's system prompt is the operator's. There is no route by which a
   * caller adds to it.
   */
  private toModelMessages(messages: ChatCompletionMessage[]): ModelMessage[] {
    return messages
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));
  }
}

/**
 * The conversation id the pipeline derives for a web turn
 * (`${instanceId}:${channelType}:${channelId}`, see `preparePipeline`): state
 * written before the turn must land on the row the turn will load.
 */
export function buildWebConversationId(instanceId: InstanceSlug, channelId: string): string {
  return `${instanceId}:web:${channelId}`;
}

/** A request's `context`: absent, or a plain JSON object (anything else is a 400). */
function parseContext(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException("context must be an object");
  }
  return value as Record<string, unknown>;
}
