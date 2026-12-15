// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import type { DbExecutor, DbTransaction } from "../database/client.js";
import { freedAgentSlugs } from "./schema.js";

/**
 * How long a slug freed by a deleted agent stays unusable. Conversation ids,
 * A2A callers, channel webhooks and work still running all name an agent by its
 * slug; an agent that took the slug at once could receive what was meant for
 * the deleted one. A day outlasts every lease, retry and cache in the engine.
 */
export const AGENT_SLUG_QUARANTINE_MS = 24 * 60 * 60 * 1000;

/** The slug was freed by a deleted agent less than `AGENT_SLUG_QUARANTINE_MS` ago. */
export class AgentSlugQuarantinedError extends Error {
  constructor(
    readonly slug: string,
    readonly reusableAt: Date,
  ) {
    super(`Slug "${slug}" was used by a deleted agent and can be reused after ${reusableAt.toISOString()}.`);
    this.name = "AgentSlugQuarantinedError";
  }
}

/** The `code` of a 409 refusing a slug in quarantine, which the panel tells apart from a slug in use. */
export const AGENT_SLUG_QUARANTINED_CODE = "agent_slug_quarantined";

/** The body of that 409: the refusal, its code, and when the slug can be reused. */
export function slugQuarantinedConflict(message: string, reusableAt: Date) {
  return {
    statusCode: 409,
    error: "Conflict",
    message,
    code: AGENT_SLUG_QUARANTINED_CODE,
    reusableAt: reusableAt.toISOString(),
  };
}

/**
 * Serialize every change of who holds `slug` (create, import, delete) for the
 * rest of `tx`: one advisory lock per slug, so a create that checks the
 * quarantine after it sees a delete that has committed, never one in flight.
 */
async function lockAgentSlug(tx: DbTransaction, slug: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-slug:${slug}`}, 0::bigint))`);
}

/**
 * Inside the transaction that will give `slug` to a new agent: take the slug's
 * lock and throw `AgentSlugQuarantinedError` while a deleted agent's quarantine
 * on it runs. Times are read from the database clock.
 */
export async function assertAgentSlugUsable(tx: DbTransaction, slug: string): Promise<void> {
  await lockAgentSlug(tx, slug);
  const [row] = await tx.execute<{ reusable_at: string }>(sql`
    SELECT freed_at + ${AGENT_SLUG_QUARANTINE_MS} * interval '1 millisecond' AS reusable_at
    FROM freed_agent_slugs
    WHERE slug = ${slug} AND freed_at + ${AGENT_SLUG_QUARANTINE_MS} * interval '1 millisecond' > clock_timestamp()`);
  if (row) throw new AgentSlugQuarantinedError(slug, new Date(row.reusable_at));
}

/** Inside the transaction that deletes the agent: take the slug's lock (before the delete). */
export const lockAgentSlugForDelete = lockAgentSlug;

/**
 * Inside the transaction that deleted agent `agentId`: start the quarantine of its
 * slug. It starts at the moment of the delete, read from the clock: the column's
 * default, the transaction's start, would shorten it by however long the delete took.
 */
export async function quarantineAgentSlug(tx: DbTransaction, slug: string, agentId: string): Promise<void> {
  await tx
    .insert(freedAgentSlugs)
    .values({ slug, previousAgentId: agentId, freedAt: sql`clock_timestamp()` })
    .onConflictDoUpdate({
      target: freedAgentSlugs.slug,
      set: { freedAt: sql`clock_timestamp()`, previousAgentId: agentId },
    });
}

/** Delete the quarantines that have ended (daily housekeeping). Returns how many. */
export async function deleteEndedSlugQuarantines(executor: DbExecutor): Promise<number> {
  const result = await executor.execute(sql`
    DELETE FROM freed_agent_slugs
    WHERE freed_at + ${AGENT_SLUG_QUARANTINE_MS} * interval '1 millisecond' <= clock_timestamp()`);
  return result.count ?? 0;
}
