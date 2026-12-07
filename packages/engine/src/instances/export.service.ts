// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Export service — a bundle is every registered configuration section
// ---------------------------------------------------------------------------

import { db, type DbExecutor } from "../database/client.js";
import { findInstanceBySlug } from "./store.js";
import { asInstanceSlug } from "./identifiers.js";
import { registeredSections } from "./config-sections/registry.js";
import { canonicalize } from "./config-sections/canonical-json.js";
import type { AgentRef, SectionEnvelope } from "./config-sections/section.js";
import { INSTANCE_BUNDLE_VERSION, type InstanceBundle } from "./export.schema.js";

export { stripMcpSecrets } from "./mcp-secrets.js";

/**
 * Every registered section of the agent, keyed by section name, each in its
 * current format version and in canonical form: the same configuration always
 * yields the same data.
 */
export async function exportAgentSections(agent: AgentRef, tx: DbExecutor = db): Promise<Record<string, SectionEnvelope>> {
  const sections: Record<string, SectionEnvelope> = {};
  for (const section of registeredSections()) {
    sections[section.name] = { version: section.version, data: canonicalize(await section.export(agent, tx)) };
  }
  return sections;
}

export async function exportInstance(slug: string): Promise<InstanceBundle> {
  const instance = await findInstanceBySlug(asInstanceSlug(slug));
  if (!instance) throw new Error(`Instance "${slug}" not found`);

  return {
    version: INSTANCE_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    type: "instance",
    instance: { slug: instance.slug, name: instance.name },
    sections: await exportAgentSections({ id: instance.id, slug: instance.slug }),
  };
}
