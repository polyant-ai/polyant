// SPDX-License-Identifier: AGPL-3.0-or-later

import { NotFoundException } from "@nestjs/common";
import type { ExecutionContext } from "@nestjs/common";
import { channelManager } from "../../channels/channel-manager.js";
import type { ChannelAdapter } from "../../channels/types.js";
import type { ChannelType } from "../../instances/channels.store.js";
import { agentConfigSource, servingConfigRef } from "../../instances/config-source/config-source.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { resolveInstanceId } from "../../instances/resolve-instance-id.js";
import { throttleTracker, channelWebhookBucket } from "../throttle-tracker.js";

export type AdapterUnavailableReason =
  | "instance not found"
  | "channel not configured or disabled"
  | "adapter not active";

/** At most one webhook-triggered reload per agent channel in this window, so an anonymous caller cannot make a failing start repeat. */
const RELOAD_COOLDOWN_MS = 30_000;
const lastReload = new Map<string, number>();

/** Forgets every cooldown; for tests. */
export function resetLiveAdapterReloads(): void {
  lastReload.clear();
}

function takeReloadTurn(key: string): boolean {
  const now = Date.now();
  for (const [k, at] of lastReload) if (now - at >= RELOAD_COOLDOWN_MS) lastReload.delete(k);
  if (lastReload.has(key)) return false;
  lastReload.set(key, now);
  return true;
}

/**
 * The running adapter behind a public channel webhook, or a 404.
 *
 * Every webhook route asks the same three questions before it verifies a
 * signature: does the agent exist, is this channel enabled for it, is its
 * adapter running. An enabled channel with no running adapter is reloaded from
 * the store before the webhook is refused, at most once per cooldown window. They all answer with ONE caller-facing
 * message, so an anonymous caller cannot tell which slugs exist or which
 * channels they run; `log` receives the real reason for the server log.
 */
export async function requireLiveAdapter<A extends ChannelAdapter>(
  instanceSlug: string,
  channelType: ChannelType,
  unavailable: { message: string; log?: (reason: AdapterUnavailableReason) => void },
): Promise<{ adapter: A; config: Record<string, unknown> }> {
  const slug = asInstanceSlug(instanceSlug);
  // The channel read resolves the agent itself; the agent is looked up apart
  // only to log why a webhook is refused, never on the path every message takes.
  // The channel is read as the configuration serving the agent's traffic has
  // it: one that configuration lacks is refused as a disabled one.
  const channel = await agentConfigSource().channel(slug, channelType, await servingConfigRef(slug));
  const refuse = (reason: AdapterUnavailableReason): NotFoundException => {
    unavailable.log?.(reason);
    return new NotFoundException(unavailable.message);
  };
  if (!channel && !(await resolveInstanceId(slug))) throw refuse("instance not found");
  if (!channel?.enabled) throw refuse("channel not configured or disabled");
  let adapter = channelManager.getAdapter(slug, channelType) as A | undefined;
  if (!adapter && takeReloadTurn(`${slug}\u0000${channelType}`)) {
    // Enabled in the store but not running: the row may have changed without the
    // manager hearing of it (a direct edit of the database). Bring the adapter in
    // line with the row, then answer from what is running.
    // A failed reload is logged by the manager and leaves no adapter running:
    // the caller gets the same refusal as any other unavailable adapter.
    await channelManager.receiveChange({ instanceSlug, channelType }).catch(() => undefined);
    adapter = channelManager.getAdapter(slug, channelType) as A | undefined;
    if (adapter) lastReload.delete(`${slug}\u0000${channelType}`);
  }
  if (!adapter) throw refuse("adapter not active");
  return { adapter, config: channel.config };
}

/**
 * Throttle tracker for a public channel webhook route (`:instanceSlug` in the
 * path): one bucket per agent and sending address, see `channelWebhookBucket`.
 * For `@Throttle({ default: { ..., getTracker: channelWebhookTracker("telegram") } })`.
 */
export function channelWebhookTracker(channelType: ChannelType) {
  return (req: Record<string, unknown>, _context?: ExecutionContext): string => {
    const request = req as Parameters<typeof throttleTracker>[0] & { params?: Record<string, unknown> };
    const slug = request.params?.instanceSlug;
    return isLiveAgent(request, channelType)
      ? channelWebhookBucket(request, `${channelType}:${slug}`)
      : throttleTracker(request);
  };
}

/**
 * Throttle limit for a public channel webhook route, paired with
 * `channelWebhookTracker`: `liveLimit` for an agent with a running adapter, the
 * tighter `otherLimit` for the address-keyed fallback that unknown slugs share.
 */
export function channelWebhookLimit(channelType: ChannelType, liveLimit: number, otherLimit: number) {
  return (context: ExecutionContext): number =>
    isLiveAgent(context.switchToHttp().getRequest<{ params?: Record<string, unknown> }>(), channelType)
      ? liveLimit
      : otherLimit;
}

function isLiveAgent(request: { params?: Record<string, unknown> }, channelType: ChannelType): boolean {
  const slug = request.params?.instanceSlug;
  return typeof slug === "string" && channelManager.getAdapter(slug, channelType) !== undefined;
}
