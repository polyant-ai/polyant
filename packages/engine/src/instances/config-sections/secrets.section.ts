// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { instanceSecrets } from "../secrets.schema.js";
import { decrypt } from "../../crypto/index.js";
import { readableSecretKeys } from "../readable-secret-keys.js";
import { importSecrets } from "../secrets.import.js";
import { exportSecretSchema } from "../export.schema.js";
import { byCodeUnit, diffKeyed } from "./natural-key.js";
import type { AgentConfigSection } from "./section.js";

const schema = z.array(exportSecretSchema);
type Secrets = z.infer<typeof schema>;

/**
 * The agent's tool and hook parameters. Natural key: the parameter's key.
 *
 * A readable parameter (one a tool or hook declares `sensitive: false`, such as
 * a base URL) carries its value. A credential carries only its key: its value
 * never leaves the deployment, and applying the section keeps the target's own.
 * A stored credential is not configuration, so applying never deletes one: it
 * deletes only the readable parameters the data does not have.
 */
export const secretsSection: AgentConfigSection<Secrets> = {
  name: "secrets",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const readable = readableSecretKeys();
    const rows = await tx
      .select({ key: instanceSecrets.key, value: instanceSecrets.value })
      .from(instanceSecrets)
      .where(eq(instanceSecrets.instanceId, agent.id));
    return rows
      .map((r) =>
        readable.has(r.key) ? { key: r.key, configured: true, value: decrypt(r.value) } : { key: r.key, configured: true },
      )
      .sort((a, b) => byCodeUnit(a.key, b.key));
  },

  async apply(agent, data, tx) {
    const readable = readableSecretKeys();
    const wanted = new Set(data.map((s) => s.key));
    const current = await tx
      .select({ key: instanceSecrets.key })
      .from(instanceSecrets)
      .where(eq(instanceSecrets.instanceId, agent.id));
    const stored = new Set(current.map((r) => r.key));
    const stale = [...stored].filter((key) => !wanted.has(key) && readable.has(key));
    if (stale.length > 0) {
      await tx.delete(instanceSecrets).where(and(eq(instanceSecrets.instanceId, agent.id), inArray(instanceSecrets.key, stale)));
    }
    // A credential the target already holds stays as it is, and needs no warning.
    const toWrite = data.filter((s) => !(stored.has(s.key) && (s.value === undefined || !readable.has(s.key))));
    return importSecrets(tx, agent.id, toWrite, readable);
  },

  diff(before, after) {
    return diffKeyed(before, after, (s) => s.key);
  },
};
