// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ChannelAdapter, MessageHandler, OutboundDelivery, OutgoingMessage } from "./types.js";
import type { ChannelType } from "../instances/channels.store.js";
import {
  disableChannel,
  ensureTelegramWebhookSecret,
  invalidateWebChannelState,
  WEB_CHANNEL_TYPE,
} from "../instances/channels.store.js";
import { agentConfigSource, servingConfigRef } from "../instances/config-source/config-source.js";
import { resolveInstanceId } from "../instances/resolve-instance-id.js";
import { findInstanceBySlug } from "../instances/store.js";
import { isAgentActive } from "../instances/agent-status.js";
import { TelegramAdapter, type TelegramConfig } from "./adapters/telegram/index.js";
import { SlackAdapter, type SlackConfig } from "./adapters/slack/index.js";
import { WhatsAppAdapter, type WhatsAppConfig } from "./adapters/whatsapp/index.js";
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
import { AuthorityLostError, currentTurnAuthority } from "./turn-authority.js";

/**
 * Channel types that should NOT produce `category: "outbound"` events:
 *   - `agent` → covered by `emitAgentHandoffEnd` (dual-avatar row)
 * Everything else emits on every send (success or error).
 */
const OUTBOUND_SUPPRESSED_CHANNELS = new Set(["agent"]);

/** Channels that route inbound messages through the fragment debouncer. */
const DEBOUNCED_CHANNELS: ReadonlySet<ChannelType> = new Set<ChannelType>(["whatsapp", "telegram"]);

/** What a contact is told when its turn failed and there is no reply to send. */
const TURN_ERROR_REPLY = "I apologize, an error occurred while processing your request. Please try again shortly.";

/** Map<instanceSlug, Map<channelType, ChannelAdapter>> */
type InstanceAdapters = Map<string, Map<string, ChannelAdapter>>;

/** An agent's channel changed in the store. */
export interface ChannelChange {
  instanceSlug: string;
  /** Absent: every channel of the agent (the agent was deactivated, activated or deleted). */
  channelType?: ChannelType;
}

/**
 * Where a channel change is announced once the caller has brought this
 * manager's adapter in line with it. None by default: a save restarts or stops
 * the adapter here, which is the only one. A deployment that keeps adapters of
 * the same agents elsewhere registers one at boot, and hands the changes it
 * receives to {@link ChannelManager.receiveChange}.
 */
export interface ChannelChangeTransport {
  announce(change: ChannelChange): Promise<void>;
}

export class ChannelManager {
  private adapters: InstanceAdapters = new Map();
  private messageHandler: MessageHandler | null = null;
  private coordinator: MessageCoordinator | null = null;
  private changeTransport: ChannelChangeTransport | null = null;
  /** One reload at a time per agent channel, in the order the changes came. */
  private readonly reloads = new Map<string, Promise<void>>();

  /** Sets (or, with null, removes) the transport channel changes are announced through. */
  setChangeTransport(transport: ChannelChangeTransport | null): void {
    this.changeTransport = transport;
  }

  /**
   * Announce that an agent's channel changed in the database, through the
   * registered transport; with none, nothing is sent. Call it after the write
   * and after this manager's own adapter was restarted or stopped: a manager
   * receiving the change re-reads the row. Without `channelType`, every channel
   * of the agent is re-read. A failure to announce is logged, never thrown:
   * the save itself has succeeded.
   */
  async announceChange(instanceSlug: string, channelType?: ChannelType): Promise<void> {
    if (!this.changeTransport) return;
    try {
      await this.changeTransport.announce({ instanceSlug, ...(channelType ? { channelType } : {}) });
    } catch (err) {
      log.error("channel-manager", `could not announce the ${channelType ?? "channels"} change of "${instanceSlug}"`, err);
    }
  }

  /**
   * A change a transport received: the adapter of that agent's channel (all of
   * them without `channelType`) is brought in line with the stored config,
   * queued behind the reloads of the same channel. Resolves once the reload has
   * run; its failure is logged and propagated to the caller for retry.
   */
  receiveChange(change: ChannelChange): Promise<void> {
    const { instanceSlug, channelType } = change;
    const key = `${instanceSlug}:${channelType ?? "*"}`;
    const next = (this.reloads.get(key) ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.reloadFromStore(instanceSlug, channelType))
      .catch((err) => {
        log.error("channel-manager", `reloading ${channelType ?? "channels"} of "${instanceSlug}" failed`, err);
        throw err;
      })
      .finally(() => {
        if (this.reloads.get(key) === next) this.reloads.delete(key);
      });
    this.reloads.set(key, next);
    return next;
  }

  /**
   * Bring this manager's adapter in line with the stored config. The provider
   * registration is the saving side's job, so a stop here never deregisters.
   */
  private async reloadFromStore(instanceSlug: string, channelType?: ChannelType): Promise<void> {
    // A change makes the old credentials stale, even if the reread fails.
    if (channelType) await this.stopChannel(instanceSlug, channelType);
    else await this.stopAllForInstance(instanceSlug);
    // The Web switch gates the agent's public endpoints: the cached answer goes
    // with the change, instead of lasting until its TTL.
    if (!channelType || channelType === WEB_CHANNEL_TYPE) {
      const instanceId = await resolveInstanceId(asInstanceSlug(instanceSlug));
      if (instanceId) invalidateWebChannelState(instanceId);
    }
    if (!channelType) {
      await this.startAllForInstance(instanceSlug);
      return;
    }
    const slug = asInstanceSlug(instanceSlug);
    const stored = await agentConfigSource().channel(slug, channelType, await servingConfigRef(slug));
    if (stored?.enabled) await this.startChannel(instanceSlug, channelType, stored.config);
    else await this.stopChannel(instanceSlug, channelType);
  }

  /** Set the global message handler (agent pipeline) */
  setMessageHandler(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  /** Create a wrapped handler with logging + error recovery + optional coordinator */
  private wrapHandler(): MessageHandler<OutgoingMessage> {
    if (!this.messageHandler) {
      throw new Error("Message handler not set. Call setMessageHandler() first.");
    }
    const handler = this.messageHandler;

    const loggedPipeline: MessageHandler = async (msg, signal) => {
      log.info(msg.channelType, `[${msg.instanceId}] Incoming message`);
      if (shouldLog("debug")) {
        log.info(msg.channelType, `[${msg.instanceId}] Incoming message from ${msg.userName ?? "unknown"}`);
      }
      try {
        const response = await handler(msg, signal);
        log.info(msg.channelType, `[${msg.instanceId}] Turn ${response.outcome.kind}`);
        // A failure after tools ran resolves with no text (the turn is saved as a
        // non-answer); the adapters send nothing for an empty reply, so the contact
        // would hear nothing back. Give it the message a thrown error gets.
        if (response.outcome.kind === "failed" && !response.text) return { ...response, text: TURN_ERROR_REPLY };
        return response;
      } catch (err) {
        // Let AbortErrors bubble up so the coordinator can recognise a cancel-and-restart,
        // and a lost authority so nothing is sent in its place.
        if (signal?.aborted || (err instanceof Error && err.name === "AbortError") || err instanceof AuthorityLostError) {
          throw err;
        }
        log.error(msg.channelType, `[${msg.instanceId}] Error handling message`, err);
        return {
          outcome: { kind: "failed", reason: "turn_error" },
          text: TURN_ERROR_REPLY,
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
            return (await resolveInstanceConfig(msg.instanceId, msg.configRef)).messageTimings;
          } catch (err) {
            log.error("channel-manager", `timing lookup failed for ${msg.instanceId}; using defaults`, err);
            return DEFAULT_MESSAGE_TIMINGS;
          }
        },
        handler: (msg, signal) => loggedPipeline(msg, signal),
        sendOutbound: async (slug, channelType, channelId, text) => {
          await this.sendOutbound(slug, channelType, channelId, text, { skipOptoutCheck: true });
        },
        sendTyping: (slug, channelType, channelId, messageSid) =>
          this.dispatchSendTyping(slug, channelType, channelId, messageSid),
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

    return async (incoming, signal) => {
      // The authority the ingress handed this message in under, if any.
      const authority = currentTurnAuthority();
      // The channel serves the agent's external traffic: the turn reads the
      // configuration that serves it, resolved here once for every adapter.
      const configRef = incoming.configRef ?? (await servingConfigRef(incoming.instanceId));
      const msg = {
        ...incoming,
        configRef,
        ...(authority && !incoming.turnAuthority ? { turnAuthority: authority } : {}),
      };
      if (DEBOUNCED_CHANNELS.has(msg.channelType as ChannelType)) {
        return coordinator.onMessage(msg);
      }
      return loggedPipeline(msg, signal);
    };
  }

  /** Coordinator callback: locate the adapter and delegate the typing indicator. */
  private async dispatchSendTyping(
    instanceSlug: string,
    channelType: string,
    channelId: string,
    messageSid?: string,
  ): Promise<void> {
    const adapter = this.adapters.get(instanceSlug)?.get(channelType);
    if (!adapter?.sendTyping) return;
    // Typing is an outbound signal to the contact — suppress it for opted-out
    // contacts, symmetrically with sendOutbound (the pipeline would short-circuit
    // anyway, leaving a lingering "typing…" with no reply).
    if (await this.isOptoutSuppressed(instanceSlug, channelType, channelId)) return;
    await adapter.sendTyping(channelId, messageSid);
  }

  /**
   * Start a single channel adapter for an instance. An inactive agent takes no
   * traffic, so its channel is left stopped: the saved config starts when the
   * agent is activated (`startAllForInstance`). The row is read, not cached, so
   * the answer follows a status change a concurrent write just made.
   */
  async startChannel(instanceSlug: string, channelType: string, config: Record<string, unknown>): Promise<void> {
    // Stop existing adapter for this instance+channel if running
    await this.stopChannel(instanceSlug, channelType);
    if (!isAgentActive(await findInstanceBySlug(asInstanceSlug(instanceSlug)))) {
      log.info("channel-manager", `Channel not started: ${channelType} for instance "${instanceSlug}" — the agent is not active`);
      return;
    }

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
    const slug = asInstanceSlug(instanceSlug);
    const channels = await agentConfigSource().enabledChannels(slug, await servingConfigRef(slug));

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
   * Registrations stay with the provider: a newer process may already own them.
   */
  async shutdownAll(): Promise<void> {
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

  /** Send a proactive outbound message via a running channel adapter. */
  async sendOutbound(
    instanceSlug: string,
    channelType: string,
    channelId: string,
    message: string,
    opts?: { mediaUrl?: string | string[]; skipOptoutCheck?: boolean; throwOnSuppressed?: boolean },
  ): Promise<OutboundDelivery | void> {
    const adapter = this.requireAdapter(instanceSlug, channelType);

    if (!opts?.skipOptoutCheck && (await this.isOptoutSuppressed(instanceSlug, channelType, channelId))) {
      log.info("channel-manager", `outbound suppressed (opt-out): ${instanceSlug} ${channelType}:${channelId}`);
      if (opts?.throwOnSuppressed) throw new Error("Outbound suppressed by recipient opt-out");
      return;
    }

    let ok = false;
    let errorMessage: string | undefined;
    try {
      const delivery = await adapter.sendMessage(channelId, {
        text: message,
        ...(opts?.mediaUrl ? { mediaUrl: opts.mediaUrl } : {}),
      });
      ok = true;
      return delivery;
    } catch (err) {
      errorMessage = errMsg(err);
      throw err;
    } finally {
      // Activity-stream emit: success/error parity for proactive outbound sends.
      // Skipped for `agent` (covered by emitAgentHandoffEnd). Fire-and-forget.
      if (!OUTBOUND_SUPPRESSED_CHANNELS.has(channelType)) {
        resolveInstanceMeta(instanceSlug)
          .then((instance) => {
            emitOutbound({
              channelType,
              channelId,
              text: message,
              ok,
              error: errorMessage,
              instance,
            });
          })
          .catch(() => {
            /* resolveInstanceMeta swallows internally; guard the chain */
          });
      }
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
      log.info("channel-manager", `template suppressed (opt-out): ${instanceSlug} ${channelType}:${channelId}`);
      throw new Error(`Outbound suppressed: contact ${channelType}:${channelId} has opted out`);
    }

    if (!adapter.sendTemplate) {
      throw new Error(`Channel "${channelType}" does not support template messages`);
    }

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
