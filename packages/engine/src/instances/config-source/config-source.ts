// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where the runtime reads an agent's behaviour configuration.
 *
 * Every read a turn makes of the agent's settings, prompts, skills, tools,
 * hooks and skill variables goes through the registered source. The default
 * source reads the configuration tables, with the caches they always had; an
 * edition can register a source that answers from a saved configuration
 * version instead, with `setAgentConfigSource` at boot.
 *
 * Which configuration to read is a `ConfigRef`. A turn decides it once, when it
 * starts (`AgentConfigSource.turnRef`), and carries it explicitly: on the
 * message (`IncomingMessage.configRef`), the pipeline context, the supervisor
 * input and the hook run context. Tool code cannot be handed it through
 * `ToolContext`, which is the public plugin contract, so the supervisor enters
 * {@link withConfigRef} around each tool run and the tool reads
 * {@link currentConfigRef}.
 *
 * The shapes below are what a section exports (`config-sections/`) or can be
 * derived from it, so a source that stores section data can answer them.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { InstanceSlug, InstanceUuid } from "../identifiers.js";
import type { InstanceConfig } from "../config-resolver.js";
import type { HookEvent, InstanceHookRow } from "../../hooks/hook-types.js";
import { tableConfigSource } from "./table-config-source.js";

/**
 * Which configuration to read: the live one, or a saved version. The version
 * id is opaque; only a source that stores versions understands it.
 */
export type ConfigRef = { readonly kind: "live" } | { readonly kind: "version"; readonly id: string };

export const LIVE_CONFIG: ConfigRef = Object.freeze({ kind: "live" });

/** One prompt section (`prompts` section). */
export interface AgentPrompt {
  sectionKey: string;
  title: string;
  content: string;
}

/**
 * A skill the agent is served, at the version it is pinned to (`skills`
 * section: slug and pinned version; the rest is that version in the catalog).
 * Only enabled skills whose catalog entry is active, ordered by slug.
 */
export interface AgentSkill {
  slug: string;
  /** The catalog skill's name and description, used when the version's metadata has none. */
  name: string;
  description: string;
  content: string | null;
  metadata: unknown;
  autoLoad: boolean;
}

/** The pinned version of one skill the agent has enabled, as `readSkill` returns it. */
export interface PinnedSkill {
  content: string;
  version: string;
}

/** One skill variable, decrypted (`skillEnv` section; a sensitive value is a stored credential). */
export interface SkillEnvEntry {
  key: string;
  value: string;
  sensitive: boolean;
}

export interface AgentConfigSource {
  /**
   * The ref a turn reads for its whole length, decided once when it starts from
   * the one it was asked for. A source that selects a version per agent pins it
   * here, so a turn never mixes two configurations.
   */
  turnRef(agent: InstanceSlug, requested: ConfigRef): Promise<ConfigRef>;
  /** The agent's resolved settings with its decrypted secrets (`settings` section, plus the credentials). */
  config(agent: InstanceSlug, ref: ConfigRef): Promise<InstanceConfig>;
  prompts(agent: InstanceUuid, ref: ConfigRef): Promise<readonly AgentPrompt[]>;
  skills(agent: InstanceUuid, ref: ConfigRef): Promise<readonly AgentSkill[]>;
  /** The pinned version of one enabled skill; null when the agent does not have it enabled. */
  pinnedSkill(agent: InstanceUuid, skillSlug: string, ref: ConfigRef): Promise<PinnedSkill | null>;
  /** The subset of `slugs` the agent has enabled. */
  servedSkillSlugs(agent: InstanceUuid, slugs: string[], ref: ConfigRef): Promise<Set<string>>;
  /** The canonical names of the tools the agent has, whether an operator or a skill gave them. */
  toolNames(agent: InstanceUuid, ref: ConfigRef): Promise<Set<string>>;
  /** The agent's enabled hooks for one event, in run order. */
  hooks(agent: InstanceSlug, event: HookEvent, ref: ConfigRef): Promise<InstanceHookRow[]>;
  /** For each skill, whether every key it lists has a value set. */
  skillEnvSatisfied(
    agent: InstanceSlug,
    checks: Array<{ skillSlug: string; keys: string[] }>,
    ref: ConfigRef,
  ): Promise<Map<string, boolean>>;
  skillEnv(agent: InstanceSlug, skillSlug: string, ref: ConfigRef): Promise<SkillEnvEntry[]>;
}

let registered: AgentConfigSource | undefined;

/** Replace the configuration source, at boot. */
export function setAgentConfigSource(source: AgentConfigSource): void {
  registered = source;
}

/** The registered source; the table source until another is registered. */
export function agentConfigSource(): AgentConfigSource {
  return registered ?? tableConfigSource;
}

/** The ref a new turn reads: the one asked for, or the live configuration, pinned by the source. */
export function turnConfigRef(agent: InstanceSlug, requested: ConfigRef | undefined): Promise<ConfigRef> {
  return agentConfigSource().turnRef(agent, requested ?? LIVE_CONFIG);
}

const toolScope = new AsyncLocalStorage<ConfigRef>();

/** Run `fn` reading `ref`: entered around each tool run, whose code cannot be handed the ref. */
export function withConfigRef<T>(ref: ConfigRef, fn: () => T): T {
  return toolScope.run(ref, fn);
}

/** The ref of the tool run in progress; the live configuration outside one. */
export function currentConfigRef(): ConfigRef {
  return toolScope.getStore() ?? LIVE_CONFIG;
}
