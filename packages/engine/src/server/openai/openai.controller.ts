// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Controller,
  Post,
  Get,
  Body,
  Res,
  HttpCode,
  Headers,
  Inject,
  BadRequestException,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import { randomUUID } from "crypto";
import { OpenAIService, type ModelsPrincipal } from "./openai.service.js";
import { chatCompletionSchema } from "./chat-completion.schema.js";
import { Public } from "../../auth/decorators/public.decorator.js";
import { CurrentUser } from "../../auth/decorators/current-user.decorator.js";
import { AllowInstanceApiKey } from "../../auth/decorators/allow-instance-api-key.decorator.js";
import { validateInstanceApiKey } from "./instance-api-key-auth.js";
import { servingConfigRef, type ConfigRef } from "../../instances/config-source/config-source.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { RequirePermission, Permission } from "../../authz/index.js";
import type {
  ChatCompletionRequest,
  ChatCompletionChunk,
  ModelsListResponse,
} from "./openai.types.js";
import { MissingProviderKeyException, SHOULD_NOT_RETRY_HEADER } from "./missing-provider-key.exception.js";
import { TurnStreamRelay } from "./turn-stream-relay.js";
import { createLogger } from "../../utils/create-logger.js";
import { errMsg } from "../../utils/error.js";

const log = createLogger();

@Controller("v1")
export class OpenAIController {
  constructor(
    @Inject(OpenAIService) private readonly openaiService: OpenAIService,
  ) {}

  @AllowInstanceApiKey()
  @RequirePermission(Permission.AGENT_READ)
  @Get("models")
  async listModels(
    @CurrentUser() principal?: ModelsPrincipal,
  ): Promise<ModelsListResponse> {
    // The service decides visibility: an instance API key sees only its own agent,
    // anyone else only their organization's.
    const instances = await this.openaiService.listInstances(principal);
    return {
      object: "list",
      data: instances.map((inst) => ({
        id: inst.slug,
        object: "model" as const,
        created: Math.floor(Date.now() / 1000),
        owned_by: "polyant",
      })),
    };
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post("chat/completions")
  @HttpCode(200)
  async chatCompletions(
    @Body() body: ChatCompletionRequest,
    @Res() res: Response,
    @Headers("authorization") authHeader?: string,
  ) {
    const parsed = chatCompletionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((i) => i.message).join("; "));
    }
    // Use the Zod-validated model going forward — guarantees the slug regex.
    body.model = parsed.data.model;
    // Before the first await, so a client that hangs up early is seen: the
    // same disconnect rules as chat/stream (see TurnStreamRelay).
    const relay = body.stream ? new TurnStreamRelay(res) : undefined;

    // A web turn: on an agent that maps call context it needs the agent's key
    // even when the agent is otherwise open (see WebTurn).
    // The configuration serving the agent's traffic: the gate reads it, and the turn runs on it.
    const configRef = await servingConfigRef(asInstanceSlug(body.model));
    await this.validateAuth(body.model, authHeader, body.context !== undefined && body.context !== null, configRef);

    if (relay) {
      return this.handleStreaming(body, res, relay, configRef);
    }

    try {
      res.json(await this.openaiService.chatCompletion(body, configRef));
    } catch (err) {
      return this.refuse(err, res);
    }
  }

  private async handleStreaming(body: ChatCompletionRequest, res: Response, relay: TurnStreamRelay, configRef: ConfigRef) {
    // The pipeline starts BEFORE the first byte: whatever refuses the request
    // (a bad body, a missing key, a hook's error) is then an ordinary HTTP error
    // with its status. Started after the role chunk, it arrived inside a 200 the
    // client was already reading, and the response ended with no `[DONE]`.
    let stream;
    try {
      stream = await this.openaiService.chatCompletionStream(body, relay.signal, configRef);
    } catch (err) {
      return this.refuse(err, res);
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    // Defence-in-depth against reflected-XSS: prevent the response from being
    // sniffed and rendered as HTML by an off-spec client.
    res.setHeader("X-Content-Type-Options", "nosniff");
    // A long tool call writes nothing for minutes; Node's socket timeout would
    // otherwise tear the response down, and the heartbeat keeps proxies from it.
    res.setTimeout(0);
    relay.startHeartbeat();

    const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    // Send role chunk
    const roleChunk: ChatCompletionChunk = {
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: body.model,
      choices: [
        { index: 0, delta: { role: "assistant" }, finish_reason: null },
      ],
    };
    relay.write(`data: ${JSON.stringify(roleChunk)}\n\n`);

    // Pipe fullStream events: tool calls wrapped in <think> tags, text deltas as standard chunks
    let thinkOpen = false;

    let chunkCount = 0;
    try {
      for await (const event of stream.fullStream as AsyncIterable<{ type: string; text?: string; toolName?: string; error?: unknown }>) {
        if (relay.clientGone) break;
        relay.observe(event.type);
        chunkCount++;
        if (event.type === "error") {
          const errDetail = event.error == null ? "Unknown error" : errMsg(event.error);
          log.error("sse", "LLM stream error event", errDetail);
          relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, `⚠️ ${errDetail}`))}\n\n`);
          continue;
        }
        if (event.type === "tool-call" && event.toolName) {
          if (!thinkOpen) {
            relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, "<think>\n"))}\n\n`);
            thinkOpen = true;
          }
          relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, `⏳ ${event.toolName}...\n`))}\n\n`);
        } else if (event.type === "tool-result" && event.toolName) {
          if (thinkOpen) {
            relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, `✓ ${event.toolName}\n`))}\n\n`);
          }
        } else if (event.type === "text-delta" && event.text) {
          if (thinkOpen) {
            relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, "</think>\n"))}\n\n`);
            thinkOpen = false;
          }
          relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, event.text))}\n\n`);
        }
      }
    } catch (err) {
      log.error("sse", `stream error after ${chunkCount} chunks`, err);
      const errorMsg = "An error occurred while generating the response.";
      relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, errorMsg))}\n\n`);
    }

    relay.stopHeartbeat();
    // Await completion to trigger post-processor (fire-and-forget side effect)
    stream.completed.catch((err) => log.error("sse", "Stream completion error", err));
    if (relay.clientGone) {
      relay.end();
      return;
    }

    // Safety: close think block if still open (e.g. no text response after tools)
    if (thinkOpen) {
      relay.write(`data: ${JSON.stringify(this.makeChunk(completionId, created, body.model, "</think>\n"))}\n\n`);
    }

    // Send finish chunk + [DONE] sentinel so clients never hang
    const finishChunk: ChatCompletionChunk = {
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    };
    relay.write(`data: ${JSON.stringify(finishChunk)}\n\n`);
    relay.write("data: [DONE]\n\n");
    relay.end();
  }

  /** Rethrow for the exception filter; a missing provider key also tells the client not to retry. */
  private refuse(err: unknown, res: Response): never {
    if (err instanceof MissingProviderKeyException) res.setHeader(SHOULD_NOT_RETRY_HEADER, "false");
    throw err;
  }

  private makeChunk(id: string, created: number, model: string, content: string): ChatCompletionChunk {
    return {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    };
  }

  private async validateAuth(instanceSlug: string, authHeader?: string, carriesContext = false, configRef?: ConfigRef) {
    return validateInstanceApiKey(instanceSlug, authHeader, { carriesContext }, configRef);
  }
}
