// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * One part of an agent's configuration, and everything needed to move it.
 *
 * An agent's configuration is the sum of its sections. Export reads every
 * registered section, import applies every section a bundle carries, and each
 * section owns its tables, its data format and the version of that format. See
 * docs/adr/0004-agent-configuration-sections.md.
 */

import type { z } from "zod";
import type { DbExecutor } from "../../database/client.js";
import type { InstanceSlug, InstanceUuid } from "../identifiers.js";
import type { ImportWarning, TxClient } from "../import.types.js";

/** The agent a section reads or writes. Some tables key it by slug, the rest by id. */
export interface AgentRef {
  readonly id: InstanceUuid;
  readonly slug: InstanceSlug;
}

/**
 * One difference between two versions of a section's data.
 *
 * `path` starts with the entry's natural key in a list section, or the field's
 * name in a section that is a single record. An added entry has only `after`, a
 * removed one only `before`, and a changed field both.
 */
export interface SectionChange {
  readonly op: "added" | "removed" | "changed";
  readonly path: readonly string[];
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface AgentConfigSection<T = unknown> {
  /** Stable identifier: the key of this section in a bundle and in a saved version. */
  readonly name: string;
  /** Version of this section's data format. Raise it with an entry in `upgrades`. */
  readonly version: number;
  /** The data format at `version`. Applied to every bundle before `apply` sees it. */
  readonly schema: z.ZodType<T>;
  /**
   * Upgrade steps, keyed by the version they upgrade FROM: `upgrades[1]` turns
   * version-1 data into version-2 data. Empty while the section is at version 1.
   */
  readonly upgrades: Readonly<Record<number, (data: unknown) => unknown>>;
  /**
   * The section's configuration as plain JSON, in a deterministic form: arrays
   * whose order means nothing are sorted by natural key. Credentials are never
   * part of it.
   */
  export(agent: AgentRef, tx: DbExecutor): Promise<T>;
  /**
   * Make the agent's configuration equal `data`: upsert each entry by its
   * natural key and delete the entries `data` does not have. State that is not
   * configuration (stored credentials, webhook tokens, connected accounts, run
   * history) stays on the rows that remain. Returns what an operator still has
   * to do, such as entering a credential.
   */
  apply(agent: AgentRef, data: T, tx: TxClient): Promise<ImportWarning[]>;
  /** What changes from `before` to `after`, in a stable order. */
  diff(before: T, after: T): SectionChange[];
}

/** A section's data as a bundle or a saved version stores it. */
export interface SectionEnvelope {
  readonly version: number;
  readonly data: unknown;
}
