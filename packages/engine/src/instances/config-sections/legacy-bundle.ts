// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A 1.x bundle, split into the sections a 2.0 bundle carries.
 *
 * Formats 1.0-1.3 held every part of the agent inline, in one object. Each part
 * maps onto one built-in section at format version 1, so the importer applies
 * an old bundle exactly as it applies a new one.
 */

import { WEB_CHANNEL_TYPE } from "../channels.store.js";
import { agentSettingsSchema, type LegacyInstanceBundle } from "../export.schema.js";
import type { SectionEnvelope } from "./section.js";

export function legacyBundleSections(bundle: LegacyInstanceBundle): Record<string, SectionEnvelope> {
  const data = bundle.instance;
  // Before 1.3 Web was not a channel: every agent's HTTP endpoint was online,
  // so a bundle without the `web` row restores it switched on, as it was.
  const channels =
    bundle.version !== "1.3" && !data.channels.some((c) => c.channelType === WEB_CHANNEL_TYPE)
      ? [...data.channels, { channelType: WEB_CHANNEL_TYPE, enabled: true, config: {} }]
      : data.channels;
  const settings = Object.fromEntries(
    Object.keys(agentSettingsSchema.shape).map((key) => [key, data[key as keyof typeof data]]),
  );
  const v1 = (value: unknown): SectionEnvelope => ({ version: 1, data: value });
  return {
    settings: v1(settings),
    prompts: v1(data.prompts),
    skills: v1(data.skills),
    tools: v1(data.manualTools),
    channels: v1(channels),
    skillEnv: v1(data.skillEnv),
    hooks: v1(data.hooks),
    room: v1(data.room),
    eventSources: v1(data.eventSources),
    scheduledTasks: v1(data.scheduledTasks),
    mcpServers: v1(data.mcpServers),
    secrets: v1(data.secrets),
  };
}
