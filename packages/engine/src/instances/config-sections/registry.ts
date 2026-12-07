// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The sections an agent's configuration is made of.
 *
 * Export and import walk this registry and nothing else. It starts with the
 * built-in sections; an edition or a later module adds its own with
 * `registerSection` at boot, without editing any section here. Registration
 * order is application order.
 */

import { BUILTIN_SECTIONS } from "./builtin-sections.js";
import type { AgentConfigSection, SectionEnvelope } from "./section.js";

const sections = new Map<string, AgentConfigSection>();

export function registerSection(section: AgentConfigSection): void {
  if (sections.has(section.name)) throw new Error(`Configuration section "${section.name}" is already registered`);
  if (!Number.isInteger(section.version) || section.version < 1) {
    throw new Error(`Configuration section "${section.name}" has an invalid version ${section.version}`);
  }
  sections.set(section.name, section);
}

for (const section of BUILTIN_SECTIONS) registerSection(section);

/** Every registered section, in application order. */
export function registeredSections(): readonly AgentConfigSection[] {
  return [...sections.values()];
}

export function findSection(name: string): AgentConfigSection | undefined {
  return sections.get(name);
}

/**
 * A section's data as `section` reads it today: upgraded step by step from the
 * version it was written in, then validated. Refuses data newer than this
 * deployment understands, and data with no upgrade path.
 */
export function readSectionData<T>(section: AgentConfigSection<T>, envelope: SectionEnvelope): T {
  if (envelope.version > section.version) {
    throw new Error(
      `Section "${section.name}" is in format version ${envelope.version}; this deployment reads up to version ${section.version}`,
    );
  }
  let data = envelope.data;
  for (let version = envelope.version; version < section.version; version++) {
    const upgrade = section.upgrades[version];
    if (!upgrade) throw new Error(`Section "${section.name}" has no upgrade from format version ${version}`);
    data = upgrade(data);
  }
  const parsed = section.schema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new Error(`Section "${section.name}" is invalid${where}: ${issue?.message ?? "malformed"}`);
  }
  return parsed.data;
}

/** Removes a section registered by a test. Never called outside tests. */
export function _unregisterSectionForTests(name: string): void {
  sections.delete(name);
}
