// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceChannels } from "../channels.schema.js";
import { channelConfigSchemas, WEB_CHANNEL_TYPE, type ChannelType } from "../channels.store.js";
import { stripSensitiveKeys } from "../channel-config-sanitize.js";
import { channelTypeWarning, importChannels } from "../channels.import.js";
import { decrypt, encrypt } from "../../crypto/index.js";
import { exportChannelSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { ImportWarning } from "../import.types.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportChannelSchema);
type Channels = z.infer<typeof schema>;

/** Decrypt a channel config blob, tolerating empty/legacy/invalid values. */
function decryptChannelConfig(encrypted: string): Record<string, unknown> {
  if (!encrypted || !encrypted.includes(":")) return {};
  try {
    return JSON.parse(decrypt(encrypted)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** The credential-like keys of a stored config: what an export strips. */
function credentialsOf(config: Record<string, unknown>): Record<string, unknown> {
  const plain = stripSensitiveKeys(config);
  return Object.fromEntries(Object.entries(config).filter(([key]) => !(key in plain)));
}

/**
 * The agent's channels and their non-secret settings. Natural key: the channel
 * type.
 *
 * Credential-like keys (token, secret, password, key, credential) never leave
 * the deployment. Applying the section to a channel the agent already has keeps
 * the stored ones, so a channel with its credentials in place stays usable;
 * a channel without them is written disabled until someone enters them.
 */
export const channelsSection: AgentConfigSection<Channels> = {
  name: "channels",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const rows = await tx
      .select({ channelType: instanceChannels.channelType, enabled: instanceChannels.enabled, config: instanceChannels.config })
      .from(instanceChannels)
      .where(eq(instanceChannels.instanceId, agent.id));
    const exported = rows.map((r) => ({
      channelType: r.channelType,
      enabled: r.enabled,
      config: stripSensitiveKeys(decryptChannelConfig(r.config)),
    }));
    // Web has no row until someone switches it on, and no row means off. The
    // section says so explicitly: a 1.x bundle without the row meant "online".
    if (!exported.some((c) => c.channelType === WEB_CHANNEL_TYPE)) {
      exported.push({ channelType: WEB_CHANNEL_TYPE, enabled: false, config: {} });
    }
    return exported.sort((a, b) => byCodeUnit(a.channelType, b.channelType));
  },

  async apply(agent, data, tx) {
    const current = await tx
      .select({ id: instanceChannels.id, channelType: instanceChannels.channelType, config: instanceChannels.config })
      .from(instanceChannels)
      .where(eq(instanceChannels.instanceId, agent.id));
    const wanted = new Set(data.map((c) => c.channelType));
    const stale = current.filter((row) => !wanted.has(row.channelType)).map((row) => row.id);
    if (stale.length > 0) {
      await tx.delete(instanceChannels).where(and(eq(instanceChannels.instanceId, agent.id), inArray(instanceChannels.id, stale)));
    }

    const existing = new Map(current.map((row) => [row.channelType, row]));
    const warnings: ImportWarning[] = [];
    const added: Channels = [];
    for (const ch of data) {
      const row = existing.get(ch.channelType);
      if (!row) {
        added.push(ch);
        continue;
      }
      const invalid = channelTypeWarning(ch.channelType);
      if (invalid) {
        warnings.push(invalid);
        continue;
      }
      // Never trust the bundle to have stripped its credentials: strip again,
      // then put back the ones this channel already holds.
      const config = { ...credentialsOf(decryptChannelConfig(row.config)), ...stripSensitiveKeys(ch.config ?? {}) };
      const canEnable = channelConfigSchemas[ch.channelType as ChannelType]?.safeParse(config).success ?? false;
      await tx
        .update(instanceChannels)
        .set({
          enabled: ch.enabled && canEnable,
          config: Object.keys(config).length > 0 ? encrypt(JSON.stringify(config)) : "",
          updatedAt: new Date(),
        })
        .where(eq(instanceChannels.id, row.id));
      if (ch.enabled && !canEnable) {
        warnings.push({
          type: "channel_credentials",
          message: `Channel "${ch.channelType}" imported disabled — configure credentials to enable`,
        });
      }
    }
    warnings.push(...(await importChannels(tx, agent.id, added)));
    return warnings;
  },

  diff(before, after) {
    return diffKeyed(before, after, (c) => c.channelType);
  },
};
