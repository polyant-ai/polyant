// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { tools } from "../agents/tools/tools.schema.js";
import { lockToolsCatalog } from "../agents/tools/tools-catalog-lock.js";

export interface SyncAgentToolArgs {
  slug: string;
  description: string | null;
  enable: boolean;
}

/**
 * Sync the `tools` catalog row for an `agent:{slug}` virtual tool.
 *
 * Enable → upsert a row so the target instance becomes selectable as a tool
 * from OTHER instances' `instance_tools` admin panel.
 * Disable → remove the row.
 *
 * The actual `ask_{slug}` tool wrapper is synthesised at runtime in
 * supervisor.buildTools(); this function only manages the catalog row so
 * the management UI can show the entry alongside regular tools.
 */
export async function syncAgentTool(args: SyncAgentToolArgs): Promise<void> {
  const name = `agent:${args.slug}`;
  const description =
    args.description?.trim() ||
    `Invoke the "${args.slug}" agent with a natural-language prompt.`;
  await db.transaction(async (tx) => {
    await lockToolsCatalog(tx);
    if (!args.enable) {
      await tx.delete(tools).where(eq(tools.name, name));
      return;
    }
    await tx
      .insert(tools)
      .values({
        name,
        category: "agent",
        description,
      })
      .onConflictDoUpdate({
        target: tools.name,
        set: { description, category: "agent" },
      });
  });
}
