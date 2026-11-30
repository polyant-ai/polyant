// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import type { ChannelAdapter, MessageHandler, IncomingMessage, OutboundDelivery, OutgoingMessage } from "./types.js";
import type { ChannelType } from "../instances/channels.store.js";
import {
  listEnabledChannelConfigs,
  disableChannel,
  ensureTelegramWebhookSecret,
  getChannelConfig,
  invalidateWebChannelState,
  WEB_CHANNEL_TYPE,
} from "../instances/channels.store.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { TelegramAdapter, type TelegramConfig } from "./adapters/telegram/index.js";
import { SlackAdapter, type SlackConfig } from "./adapters/slack/index.js";
import { WhatsAppAdapter, type WhatsAppConfig, type WhatsAppInbound } from "./adapters/whatsapp/index.js";
import { AgentChannelAdapter } from "./adapters/agent.adapter.js";
import { MessageCoordinator } from "./message-coordinator.js";
import { emitOutbound } from "../activity-stream/emitters/emit-outbound.js";
import { resolveInstanceMeta } from "../activity-stream/emit-helpers.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { getOptoutStatus } from "../optout/index.js";
import { createLogger, shouldLog } from "../utils/create-logger.js";

const log = createLogger();
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { DEFAULT_MESSAGE_TIMINGS } from "../instances/agent-settings.js";
import { resolveInstanceConfig } from "../instances/config-resolver.js";
import { errMsg } from "../utils/error.js";
import { setInboundProcessor } from "./inbound-ingress.js";
import {
  AuthorityLostError,
  assertTurnAuthority,
  currentTurnAuthority,
  deliverUnder,
  type ReplyChunk,
} from "./turn-authority.js";
import { RoomHandOffError } from "../room/room-errors.js";

/**
 * Channel types that should NOT produce `category: "outbound"` events:
 *   - `agent` → covered by `emitAgentHandoffEnd` (dual-avatar row)
 * Everything else emits on every send (success or error).
 */
const OUTBOUND_SUPPRESSED_CHANNELS = new Set(["agent"]);

/** A reply stopped at a send attempt because the contact opted out. */
class ReplySuppressedError extends Error {
  constructor() {
    super("reply suppressed: the contact opted out");
    this.name = "ReplySuppressedError";
  }
}

/**
 * A proactive send refused because the contact opted out (`throwOnSuppressed`).
 * Thrown before the adapter is called: nothing was sent.
 */
export class OutboundSuppressedError extends Error {
  constructor() {
    super("Outbound suppressed by recipient opt-out");
    this.name = "OutboundSuppressedError";
  }
}

/** Channels that route inbound messages through the fragment debouncer. */
const DEBOUNCED_CHANNELS: ReadonlySet<ChannelType> = new Set<ChannelType>(["whatsapp", "telegram"]);

/** Map<instanceSlug, Map<channelType, ChannelAdapter>> */
type InstanceAdapters = Map<string, Map<string, ChannelAdapter>>;

/** The Postgres notification channel that carries "an agent's channel changed". */
const CHANNEL_CHANGE_NOTIFICATION = "polyant_channel_change";

/**
 * The part of a postgres.js client the cross-process channel signal uses:
 * `LISTEN` on a dedicated connection (re-established by the client after a
 * drop) and `NOTIFY`.
 */
export interface ChannelChangeBus {
  listen(channel: string, onNotify: (payload: string) => void): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): PromiseLike<unknown>;
}

interface ChannelChangeSignal {
  origin: string;
  instanceSlug: string;
  /** Absent: every channel of the agent (the agent was deleted). */
  channelType?: ChannelType;
}

export class ChannelManager {
  private adapters: InstanceAdapters = new Map();
  private messageHandler: MessageHandler | null = null;
  private coordinator: MessageCoordinator | null = null;
  /** Tells this process's own signals apart from another process's. */
  private readonly origin = randomUUID();
  private bus: ChannelChangeBus | null = null;
  private stopListening: (() => Promise<void>) | null = null;
  /** One reload at a time per agent channel, in the order the signals came. */
  private readonly reloads = new Map<string, Promise<void>>();

  /**
   * Follow channel changes saved through another process. The adapter registry
   * is per process and a save restarts the adapter only where it was made: on
   * a deploy the new task boots while the panel still talks to the old one, and
   * without this the new task served the previous config until the next
   * deploy. Call it before the boot reads the configs, so no save falls between
   * the read and the subscription.
   */
  async listenForChanges(bus: ChannelChangeBus): Promise<void> {
    const subscription = await bus.listen(CHANNEL_CHANGE_NOTIFICATION, (payload) => this.onChangeSignal(payload));
    this.bus = bus;
    this.stopListening = () => subscription.unlisten();
  }

  /**
   * Tell the other processes that an agent's channel changed in the database.
   * Call it after the write: a process acting on the signal re-reads the row.
   * Without `channelType`, every channel of the agent is re-read.
   */
  async announceChange(instanceSlug: string, channelType?: ChannelType): Promise<void> {
    if (!this.bus) return;
    const signal: ChannelChangeSignal = { origin: this.origin, instanceSlug, channelType };
    try {
      await this.bus.notify(CHANNEL_CHANGE_NOTIFICATION, JSON.stringify(signal));
    } catch (err) {
      log.error("channel-manager", `could not announce the ${channelType ?? "channels"} change of "${instanceSlug}"`, err);
    }
  }

  private onChangeSignal(payload: string): void {
    let signal: ChannelChangeSignal;
    try {
      signal = JSON.parse(payload) as ChannelChangeSignal;
    } catch {
      return;
    }
    if (signal.origin === this.origin || typeof signal.instanceSlug !== "string") return;
    const { instanceSlug, channelType } = signal;
    const key = `${instanceSlug}:${channelType ?? "*"}`;
    const next = (this.reloads.get(key) ?? Promise.resolve())
      .then(() => this.reloadFromStore(instanceSlug, channelType))
      .catch((err) =>
        log.error("channel-manager", `reloading ${channelType ?? "channels"} of "${instanceSlug}" failed`, err),
      )
      .finally(() => {
        if (this.reloads.get(key) === next) this.reloads.delete(key);
      });
    this.reloads.set(key, next);
  }

  /**
   * Bring this process's adapter in line with the stored config. The provider
   * registration is the saving process's job, so a stop here never deregisters.
   */
  private async reloadFromStore(instanceSlug: string, channelType?: ChannelType): Promise<void> {
    // The Web switch gates the agent's public endpoints: the cached answer goes
    // with the signal, instead of lasting until its TTL on this process.
    if (!channelType || channelType === WEB_CHANNEL_TYPE) {
      const instanceId = await resolveInstanceId(asInstanceSlug(instanceSlug));
      if (instanceId) invalidateWebChannelState(instanceId);
    }
    if (!channelType) {
      await this.stopAllForInstance(instanceSlug);
      await this.startAllForInstance(instanceSlug);
      return;
    }
    const stored = await getChannelConfig(asInstanceSlug(instanceSlug), channelType);
    if (stored?.enabled) await this.startChannel(instanceSlug, channelType, stored.config);
    else await this.stopChannel(instanceSlug, channelType);
  }

  /** Set the global message handler (agent pipeline) */
  setMessageHandler(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  /** Create a wrapped handler with logging + error recovery + optional coordinator */
  private wrapHandler(): MessageHandler {
    if (!this.messageHandler) {
      throw new Error("Message handler not set. Call setMessageHandler() first.");
    }
    const handler = this.messageHandler;

    const loggedPipeline: MessageHandler = async (msg: IncomingMessage, signal?: AbortSignal): Promise<OutgoingMessage> => {
      log.info(msg.channelType, `[${msg.instanceId}] Incoming message`);
      if (shouldLog("debug")) {
        log.info(msg.channelType, `[${msg.instanceId}] Incoming message from ${msg.userName ?? "unknown"}`);
      }
      try {
        const response = await handler(msg, signal);
        log.info(msg.channelType, `[${msg.instanceId}] Response sent`);
        return response;
      } catch (err) {
        // Let AbortErrors bubble up so the coordinator can recognise a cancel-and-restart,
        // and a lost authority so it ends the burst: neither gets an apology reply.
        // A failed hand-off to a Room is not the contact's to hear about either:
        // the message was accepted and can be handed over again.
        if (err instanceof AuthorityLostError || err instanceof RoomHandOffError || signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw err;
        }
        log.error(msg.channelType, `[${msg.instanceId}] Error handling message`, err);
        return {
          text: "I apologize, an error occurred while processing your request. Please try again shortly.",
          outcome: "failed",
        };
      }
    };

    // Lazy-init the coordinator singleton on first wrap. It is captured by
    // closure below so further wrap() calls keep using the same instance —
    // otherwise each channel restart would create an orphan state map.
    if (!this.coordinator) {
      this.coordinator = new MessageCoordinator({
        // Per burst, from the agent the message names: the coordinator is a
        // singleton across every channel and agent, so the timings cannot be
        // captured here the way they used to be. Read from the agent's
        // resolved configuration, which is cached and which the turn reads
        // anyway, so a burst costs no extra read of the agent row.
        resolveTimings: async (msg) => {
          try {
            return (await resolveInstanceConfig(msg.instanceId)).messageTimings;
          } catch (err) {
            log.error("channel-manager", `timing lookup failed for ${msg.instanceId}; using defaults`, err);
            return DEFAULT_MESSAGE_TIMINGS;
          }
        },
        handler: (msg, signal) => loggedPipeline(msg, signal),
        // A reply is checked against the contact's opt-out right before each
        // chunk leaves, a retry included: the contact (or an administrator)
        // may have opted out while the turn ran or the send waited. Only the
        // confirmation of an opt-out transition goes through regardless, and
        // nothing is checked while the agent's opt-out is switched off.
        sendOutbound: async (slug, channelType, channelId, text, opts) => {
          const attempt = opts?.optoutConfirmation
            ? opts.attempt
            : async (chunk: ReplyChunk) => {
                if (await this.isReplySuppressed(slug, channelType, channelId)) throw new ReplySuppressedError();
                await opts?.attempt?.(chunk);
              };
          try {
            await this.sendOutbound(slug, channelType, channelId, text, {
              skipOptoutCheck: true,
              ...(attempt ? { attempt } : {}),
            });
          } catch (err) {
            if (!(err instanceof ReplySuppressedError)) throw err;
            log.info("channel-manager", `reply suppressed (opt-out): ${slug} ${channelType}`);
          }
        },
        sendTyping: (slug, channelType, channelId, messageSid, stillValid) =>
          this.dispatchSendTyping(slug, channelType, channelId, messageSid, stillValid),
      });
      log.info(
        "channel-manager",
        `MessageCoordinator enabled: timings resolved per agent ` +
          `(defaults softDebounce=${DEFAULT_MESSAGE_TIMINGS.softDebounceMs}ms, ` +
          `typingDelay=${DEFAULT_MESSAGE_TIMINGS.typingDelayMs}ms, maxRestarts=${DEFAULT_MESSAGE_TIMINGS.maxRestarts}), ` +
          `channels=${[...DEBOUNCED_CHANNELS].join(",")}`,
      );
    }
    const coordinator = this.coordinator;

    return async (msg: IncomingMessage): Promise<OutgoingMessage> => {
      if (DEBOUNCED_CHANNELS.has(msg.channelType as ChannelType)) {
        return coordinator.onMessage(msg);
      }
      return loggedPipeline(msg);
    };
  }

  /** Coordinator callback: locate the adapter and delegate the typing indicator. */
  private async dispatchSendTyping(
    instanceSlug: string,
    channelType: string,
    channelId: string,
    messageSid?: string,
    stillValid?: () => boolean,
  ): Promise<void> {
    const adapter = this.adapters.get(instanceSlug)?.get(channelType);
    if (!adapter?.sendTyping) return;
    // Typing is an outbound signal to the contact — suppress it for opted-out
    // contacts, symmetrically with sendOutbound (the pipeline would short-circuit
    // anyway, leaving a lingering "typing…" with no reply).
    if (await this.isOptoutSuppressed(instanceSlug, channelType, channelId)) return;
    if (stillValid && !stillValid()) return;
    await adapter.sendTyping(channelId, messageSid);
  }

  /** Start a single channel adapter for an instance. */
  async startChannel(instanceSlug: string, channelType: string, config: Record<string, unknown>): Promise<void> {
    // Stop existing adapter for this instance+channel if running
    await this.stopChannel(instanceSlug, channelType);

    const wrappedHandler = this.wrapHandler();

    try {
      const adapter = await this.createAdapter(instanceSlug, channelType as ChannelType, config);
      if (!adapter) return;
      await adapter.initialize(wrappedHandler);

      let instanceMap = this.adapters.get(instanceSlug);
      if (!instanceMap) {
        instanceMap = new Map();
        this.adapters.set(instanceSlug, instanceMap);
      }
      instanceMap.set(channelType, adapter);

      log.info("channel-manager", `Channel started: ${channelType} for instance "${instanceSlug}"`);
    } catch (err) {
      log.error("channel-manager", `Failed to start channel ${channelType} for instance "${instanceSlug}"`, err);
      // Auto-disable the channel in DB to prevent crash loops on restart
      this.autoDisableChannel(instanceSlug, channelType).catch((disableErr) =>
        log.error("channel-manager", `Failed to auto-disable ${channelType} for "${instanceSlug}"`, disableErr),
      );
    }
  }

  /**
   * Stop a single channel adapter for an instance. `deregister` also undoes the
   * provider-side registration: pass it when the channel is switched off or
   * deleted, not when the same channel is about to start again.
   */
  async stopChannel(instanceSlug: string, channelType: string, opts: { deregister?: boolean } = {}): Promise<void> {
    const instanceMap = this.adapters.get(instanceSlug);
    if (!instanceMap) return;

    const adapter = instanceMap.get(channelType);
    if (!adapter) return;

    await this.stopAdapter(instanceSlug, channelType, adapter, opts);
    instanceMap.delete(channelType);

    if (instanceMap.size === 0) {
      this.adapters.delete(instanceSlug);
    }
  }

  /** Start all enabled channels for an instance (reads from DB). */
  async startAllForInstance(instanceSlug: string): Promise<void> {
    const channels = await listEnabledChannelConfigs(asInstanceSlug(instanceSlug));

    await Promise.allSettled(
      channels.map((ch) => this.startChannel(instanceSlug, ch.channelType, ch.config)),
    );
  }

  /** Stop all channels for an instance; `deregister` as in `stopChannel`. */
  async stopAllForInstance(instanceSlug: string, opts: { deregister?: boolean } = {}): Promise<void> {
    const instanceMap = this.adapters.get(instanceSlug);
    if (!instanceMap) return;

    const promises = Array.from(instanceMap.entries()).map(([type, adapter]) =>
      this.stopAdapter(instanceSlug, type, adapter, opts),
    );
    await Promise.all(promises);
    this.adapters.delete(instanceSlug);
  }

  /**
   * Deregister (when asked) and shut down one adapter. The shutdown runs even
   * when deregistering fails: a Telegram adapter whose deleteWebhook failed
   * kept its pending registration retry, which could later register the
   * webhook of a channel that had just been switched off.
   */
  private async stopAdapter(
    instanceSlug: string,
    channelType: string,
    adapter: ChannelAdapter,
    opts: { deregister?: boolean },
  ): Promise<void> {
    const logFailure = (step: string, err: unknown) =>
      log.error("channel-manager", `error ${step} ${channelType} for instance "${instanceSlug}"`, err);
    try {
      if (opts.deregister) await adapter.deregister?.();
    } catch (err) {
      logFailure("deregistering", err);
    } finally {
      try {
        await adapter.shutdown();
      } catch (err) {
        logFailure("shutting down", err);
      }
    }
  }

  /**
   * Gracefully shut down all adapters across all instances, on process exit.
   * Registrations stay with the provider: another replica may already own them.
   */
  async shutdownAll(): Promise<void> {
    await this.stopListening?.().catch((err) => log.error("channel-manager", "could not stop listening for channel changes", err));
    this.stopListening = null;
    this.bus = null;
    const promises: Promise<void>[] = [];
    for (const [slug] of this.adapters) {
      promises.push(this.stopAllForInstance(slug));
    }
    await Promise.all(promises);
    this.coordinator?.shutdown();
  }

  /**
   * True when a proactive send to this contact must be suppressed (GDPR opt-out).
   * Reactive replies pass `skipOptoutCheck` because the inbound gate already
   * enforced silence; only closing/resume confirmations reach an opted-out
   * contact, and those must go through. Best-effort: a lookup error never blocks
   * a legitimate send.
   */
  private async isOptoutSuppressed(instanceSlug: string, channelType: string, channelId: string): Promise<boolean> {
    try {
      const status = await getOptoutStatus(asInstanceSlug(instanceSlug), channelType, channelId);
      return status === "opted_out";
    } catch (err) {
      log.error("channel-manager", "opt-out check failed (allowing send)", err);
      return false;
    }
  }

  /**
   * True when a reply to this contact must not leave: the agent's opt-out is on
   * and the contact has opted out. Best-effort, like `isOptoutSuppressed`.
   */
  private async isReplySuppressed(instanceSlug: string, channelType: string, channelId: string): Promise<boolean> {
    try {
      if (!(await resolveInstanceConfig(asInstanceSlug(instanceSlug))).optout.enabled) return false;
    } catch (err) {
      log.error("channel-manager", "opt-out setting lookup failed (allowing reply)", err);
      return false;
    }
    return this.isOptoutSuppressed(instanceSlug, channelType, channelId);
  }

  /** Send a proactive outbound message via a running channel adapter. */
  async sendOutbound(
    instanceSlug: string,
    channelType: string,
    channelId: string,
    message: string,
    opts?: {
      mediaUrl?: string | string[];
      skipOptoutCheck?: boolean;
      throwOnSuppressed?: boolean;
      /** Called right before each chunk leaves (`TurnAuthority.deliver`). */
      attempt?: (chunk: ReplyChunk) => Promise<void>;
      /**
       * Called once, after the adapter is found and the opt-out checked, right
       * before the adapter is called. A throw stops the send: nothing was sent.
       */
      beforeSend?: () => Promise<void>;
    },
  ): Promise<OutboundDelivery | void> {
    const adapter = this.requireAdapter(instanceSlug, channelType);

    if (!opts?.skipOptoutCheck && (await this.isOptoutSuppressed(instanceSlug, channelType, channelId))) {
      log.info("channel-manager", `outbound suppressed (opt-out): ${instanceSlug} ${channelType}`);
      if (opts?.throwOnSuppressed) throw new OutboundSuppressedError();
      return;
    }
    await opts?.beforeSend?.();
    // The agent the send is made for, resolved as it starts: by the time it ends
    // the slug may name another agent, whose feed must not get this text.
    const sender = OUTBOUND_SUPPRESSED_CHANNELS.has(channelType)
      ? undefined
      : resolveInstanceMeta(instanceSlug).catch(() => undefined);

    let ok = false;
    let errorMessage: string | undefined;
    try {
      const outgoing = { text: message, ...(opts?.mediaUrl ? { mediaUrl: opts.mediaUrl } : {}) };
      // A send made by a turn (a tool, a hook) without attempts of its own goes
      // through the turn's authority: each chunk, and each retry of it, is an
      // attempt that the lost authority stops.
      const turnAuthority = opts?.attempt ? undefined : currentTurnAuthority();
      const delivery = turnAuthority
        ? await deliverUnder(turnAuthority, (attempt) => adapter.sendMessage(channelId, outgoing, { attempt }))
        : await adapter.sendMessage(channelId, outgoing, ...(opts?.attempt ? [{ attempt: opts.attempt }] : []));
      ok = true;
      return delivery;
    } catch (err) {
      errorMessage = errMsg(err);
      throw err;
    } finally {
      // Activity-stream emit: success/error parity for proactive outbound sends.
      // Skipped for `agent` (covered by emitAgentHandoffEnd). Fire-and-forget.
      void sender?.then((instance) => {
        emitOutbound({
          channelType,
          channelId,
          text: message,
          ok,
          error: errorMessage,
          instance,
        });
      }).catch(() => {
        /* the emitter is fire-and-forget; guard the chain */
      });
    }
  }

  /**
   * Send a structured template via a running channel adapter that supports it.
   * Throws if the adapter does not implement `sendTemplate`.
   */
  async sendOutboundTemplate(
    instanceSlug: string,
    channelType: string,
    channelId: string,
    contentSid: string,
    variables: Record<string, string>,
  ): Promise<string> {
    const adapter = this.requireAdapter(instanceSlug, channelType);

    if (await this.isOptoutSuppressed(instanceSlug, channelType, channelId)) {
      log.info("channel-manager", `template suppressed (opt-out): ${instanceSlug} ${channelType}`);
      throw new Error(`Outbound suppressed: contact ${channelType}:${channelId} has opted out`);
    }

    if (!adapter.sendTemplate) {
      throw new Error(`Channel "${channelType}" does not support template messages`);
    }

    // Templates have no attempt of their own: the turn's authority is checked right before.
    assertTurnAuthority("template send");
    return adapter.sendTemplate(channelId, contentSid, variables);
  }

  /**
   * Resolve the rendered body of an approved template (with `{{N}}` variables
   * substituted) for persistence in conversation history. Delegates to the
   * adapter's `getTemplateBody`. Currently only WhatsApp implements this —
   * other channels throw.
   */
  async getOutboundTemplateBody(
    instanceSlug: string,
    channelType: string,
    contentSid: string,
    variables: Record<string, string>,
  ): Promise<string> {
    const adapter = this.requireAdapter(instanceSlug, channelType);

    if (!adapter.getTemplateBody) {
      throw new Error(`Channel "${channelType}" does not support template body resolution`);
    }

    return adapter.getTemplateBody(contentSid, variables);
  }

  /** Get summary of active channels. */
  getActiveChannels(): Array<{ instanceSlug: string; channelType: string }> {
    const result: Array<{ instanceSlug: string; channelType: string }> = [];
    for (const [slug, instanceMap] of this.adapters) {
      for (const [type] of instanceMap) {
        result.push({ instanceSlug: slug, channelType: type });
      }
    }
    return result;
  }

  /** The running adapter for an instance + channel, or a throw naming which of the two is missing. */
  private requireAdapter(instanceSlug: string, channelType: string): ChannelAdapter {
    const instanceMap = this.adapters.get(instanceSlug);
    if (!instanceMap) throw new Error(`No active channels for instance "${instanceSlug}"`);

    const adapter = instanceMap.get(channelType);
    if (!adapter) throw new Error(`Channel "${channelType}" not active for instance "${instanceSlug}"`);
    return adapter;
  }

  /** Auto-disable a channel in DB after adapter initialization failure. */
  private async autoDisableChannel(instanceSlug: string, channelType: string): Promise<void> {
    await disableChannel(asInstanceSlug(instanceSlug), channelType);
    log.error("channel-manager", `Channel auto-disabled: ${channelType} for instance "${instanceSlug}" — re-enable from admin panel after fixing credentials`);
  }

  /** Create the appropriate adapter based on channel type. */
  private async createAdapter(instanceSlug: string, channelType: ChannelType, config: Record<string, unknown>): Promise<ChannelAdapter | null> {
    const slug = asInstanceSlug(instanceSlug);
    switch (channelType) {
      case "telegram": {
        // A channel saved before secrets were per channel has none: mint and store
        // it now, and the adapter's setWebhook re-registers Telegram with it.
        const webhookSecret =
          typeof config.webhookSecret === "string" && config.webhookSecret
            ? config.webhookSecret
            : await ensureTelegramWebhookSecret(slug);
        return new TelegramAdapter(
          slug,
          { ...config, webhookSecret } as unknown as TelegramConfig,
          `${(await resolvePlatformSettings()).baseUrl}/webhooks/telegram/${encodeURIComponent(slug)}`,
        );
      }
      case "slack":
        return new SlackAdapter(slug, config as unknown as SlackConfig);
      case "whatsapp":
        return new WhatsAppAdapter(slug, config as unknown as WhatsAppConfig);
      case "agent":
        // agent: virtual in-process, dispatched directly via adapter.dispatch()
        return new AgentChannelAdapter();
      case "web":
        // web: the public HTTP endpoints; nothing to start, the row is the switch.
        return null;
      default:
        log.warn("channel-manager", `Unknown channel type: ${channelType}`);
        return null;
    }
  }

  /**
   * Retrieve a running adapter for a given instance + channel type. Used by
   * the supervisor to obtain the AgentChannelAdapter and call dispatch()
   * when synthesising `ask_{slug}` tools.
   */
  public getAdapter(instanceSlug: string, channelType: ChannelType): ChannelAdapter | undefined {
    return this.adapters.get(instanceSlug)?.get(channelType);
  }
}

export const channelManager = new ChannelManager();

/**
 * An inbound delivery processed here: the channel's live adapter prepares it and
 * hands it to the pipeline. A channel stopped or reconfigured since the delivery
 * was accepted has no adapter to take it: it is dropped and logged.
 */
setInboundProcessor(async (delivery, processing) => {
  const adapter = channelManager.getAdapter(delivery.instanceSlug, delivery.channelType);
  if (!adapter) {
    log.warn(delivery.channelType, `no live adapter for ${delivery.instanceSlug}: inbound message dropped`);
    return;
  }
  const ctx = { deliveryRef: delivery.id, authority: processing?.authority };
  if (delivery.channelType === "whatsapp") {
    await (adapter as WhatsAppAdapter).processInbound(delivery.payload as WhatsAppInbound, ctx);
  } else {
    await (adapter as TelegramAdapter).processInbound(delivery.payload as Parameters<TelegramAdapter["processInbound"]>[0], ctx);
  }
});
