// SPDX-License-Identifier: AGPL-3.0-or-later

import { channelManager } from "../channels/channel-manager.js";
import { syncAgentTool } from "./agent-tool-sync.js";
import { AGENT_CHANNEL_TYPE, WEB_CHANNEL_TYPE, type ChannelType } from "./channels.store.js";
import { resolveInstanceConfig } from "./config-resolver.js";
import { asInstanceSlug } from "./identifiers.js";
import { AgentRequestRefusedError } from "./agent-refusal.js";

/**
 * Refuse switching a channel on when the agent cannot serve it yet. Today only
 * the Web channel has such a precondition: with authentication on, it needs the
 * agent's API key.
 */
export async function assertChannelCanBeEnabled(slug: string, channelType: ChannelType, enabled: boolean): Promise<void> {
  if (channelType !== WEB_CHANNEL_TYPE || !enabled) return;
  const cfg = await resolveInstanceConfig(asInstanceSlug(slug));
  if (cfg.authEnabled && !cfg.authApiKey) {
    throw new AgentRequestRefusedError(
      "Web needs the agent's API key while authentication is on: save a key first",
      "invalid",
      "missing_channel_key",
    );
  }
}

/** Start/stop the channel adapter and mirror the virtual `agent` channel into the tools catalog. */
export async function applyChannelSideEffects(
  slug: string,
  channelType: ChannelType,
  enabled: boolean,
  config: Record<string, unknown>,
  instanceDescription: string | null,
): Promise<void> {
  if (enabled) {
    await channelManager.startChannel(slug, channelType, config);
  } else {
    await channelManager.stopChannel(slug, channelType, { deregister: true });
  }
  await channelManager.announceChange(slug, channelType);
  if (channelType === AGENT_CHANNEL_TYPE) {
    await syncAgentTool({ slug, description: instanceDescription, enable: enabled });
  }
}

/**
 * Bring an agent's channel adapters in line with a status change. Deactivating
 * stops them as switching each channel off would, provider registrations
 * included, so no provider keeps delivering to an agent that refuses it;
 * activating starts the enabled channels from their saved config. Turns already
 * running finish. The change is announced through the channel change
 * transport, when one is registered.
 */
export async function applyAgentStatusChange(slug: string, active: boolean): Promise<void> {
  if (active) await channelManager.startAllForInstance(slug);
  else await channelManager.stopAllForInstance(slug, { deregister: true });
  await channelManager.announceChange(slug);
}
