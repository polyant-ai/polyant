// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The default configuration source: the agent's configuration tables, read as
 * they always were. Each read keeps its query and its cache (the settings, the
 * prompts and the hooks are cached, with cross-process invalidation through
 * `sharedCache`; the rest are prepared or plain reads). It knows only the live
 * configuration and refuses a version ref, and it serves external traffic from
 * the live configuration too.
 *
 * The entry-point reads keep their caches as well: the Room and the Web switch
 * are cached with cross-process invalidation, the enabled MCP servers are a
 * prepared read.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../../database/client.js";
import { preparedRead } from "../../database/prepared-read.js";
import { instanceSkills } from "../instance-skills.schema.js";
import { skills, skillVersions } from "../../skills/schema.js";
import { getPrompts } from "../prompts.store.js";
import { filterServedSkillSlugs } from "../instance-skills.store.js";
import { getEnabledToolNames } from "../instance-tools.store.js";
import { getSkillEnvEntries, hasAllRequiredEnvBatch } from "../skill-env.store.js";
import { getEnabledHooks } from "../../hooks/hooks.store.js";
import { getChannelConfig, isWebChannelEnabled, listEnabledChannelConfigs } from "../channels.store.js";
import { listEnabledMcpServers } from "../mcp-servers.store.js";
import { getDefinitionsWithSourceType, getEventSourceConfig } from "../../webhooks/webhook-sources.store.js";
import { getCachedRoomBySlug } from "../../room/room.store.js";
import type { AgentConfigSource, AgentSkill, ConfigRef } from "./config-source.js";

const LIVE: ConfigRef = Object.freeze({ kind: "live" });

function liveOnly(ref: ConfigRef): void {
  if (ref.kind !== "live") {
    throw new Error(
      `Configuration version "${ref.id}" cannot be read: this deployment reads only the live agent configuration`,
    );
  }
}

// Deterministic order so the skills list (part of the cacheable system section)
// never reorders between turns and silently breaks the cache prefix.
const enabledSkillsQuery = preparedRead("enabled_skills", () =>
  db
    .select({
      skillSlug: skills.slug,
      skillName: skills.name,
      skillDescription: skills.description,
      versionContent: skillVersions.content,
      versionMetadata: skillVersions.metadata,
      autoLoad: instanceSkills.autoLoad,
    })
    .from(instanceSkills)
    .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
    .innerJoin(skillVersions, eq(instanceSkills.skillVersionId, skillVersions.id))
    .where(
      and(
        eq(instanceSkills.instanceId, sql.placeholder("instanceId")),
        eq(instanceSkills.enabled, true),
        eq(skills.status, "active"),
      ),
    )
    .orderBy(asc(skills.slug)));

export const tableConfigSource: AgentConfigSource = {
  async servingRef() {
    return LIVE;
  },

  async turnRef(_agent, requested) {
    liveOnly(requested);
    return requested;
  },

  async config(agent, ref) {
    liveOnly(ref);
    // Loaded on first use: the settings reader brings the AI gateway with it,
    // which a module reading only prompts or skills (a tool) has no need for.
    const { readInstanceConfigFromTables } = await import("../config-resolver.js");
    return readInstanceConfigFromTables(agent);
  },

  async prompts(agent, ref) {
    liveOnly(ref);
    return getPrompts(agent);
  },

  async skills(agent, ref) {
    liveOnly(ref);
    const rows = await enabledSkillsQuery().execute({ instanceId: agent });
    return rows.map(
      (row): AgentSkill => ({
        slug: row.skillSlug,
        name: row.skillName,
        description: row.skillDescription,
        content: row.versionContent,
        metadata: row.versionMetadata,
        autoLoad: row.autoLoad,
      }),
    );
  },

  async pinnedSkill(agent, skillSlug, ref) {
    liveOnly(ref);
    const [row] = await db
      .select({
        enabled: instanceSkills.enabled,
        content: skillVersions.content,
        version: skillVersions.version,
      })
      .from(instanceSkills)
      .innerJoin(skills, eq(instanceSkills.skillId, skills.id))
      .innerJoin(skillVersions, eq(instanceSkills.skillVersionId, skillVersions.id))
      .where(and(eq(instanceSkills.instanceId, agent), eq(skills.slug, skillSlug)))
      .limit(1);
    return row?.enabled ? { content: row.content, version: row.version } : null;
  },

  async servedSkillSlugs(agent, slugs, ref) {
    liveOnly(ref);
    return filterServedSkillSlugs(agent, slugs);
  },

  async toolNames(agent, ref) {
    liveOnly(ref);
    return getEnabledToolNames(agent);
  },

  async hooks(agent, event, ref) {
    liveOnly(ref);
    return getEnabledHooks(agent, event);
  },

  async skillEnvSatisfied(agent, checks, ref) {
    liveOnly(ref);
    return hasAllRequiredEnvBatch(agent, checks);
  },

  async skillEnv(agent, skillSlug, ref) {
    liveOnly(ref);
    return getSkillEnvEntries(agent, skillSlug);
  },

  async channel(agent, type, ref) {
    liveOnly(ref);
    return getChannelConfig(agent, type);
  },

  async enabledChannels(agent, ref) {
    liveOnly(ref);
    return listEnabledChannelConfigs(agent);
  },

  async webChannelEnabled(agent, ref) {
    liveOnly(ref);
    return isWebChannelEnabled(agent);
  },

  async mcpServers(agent, ref) {
    liveOnly(ref);
    return listEnabledMcpServers(agent);
  },

  async eventSource(agent, sourceId, ref) {
    liveOnly(ref);
    return getEventSourceConfig(agent, sourceId);
  },

  async eventDefinitions(agent, ids, ref) {
    liveOnly(ref);
    return getDefinitionsWithSourceType(agent, ids);
  },

  async room(agent, ref) {
    liveOnly(ref);
    const room = await getCachedRoomBySlug(agent);
    return room
      ? { enabled: room.enabled, prompt: room.prompt, outboundChannel: room.outboundChannel, outboundTarget: room.outboundTarget }
      : null;
  },

  async scheduledTask(_agent, claimed, ref) {
    liveOnly(ref);
    const { name, prompt, keepHistory, outboundChannel, outboundTarget } = claimed;
    return { name, prompt, keepHistory, outboundChannel, outboundTarget };
  },
};
