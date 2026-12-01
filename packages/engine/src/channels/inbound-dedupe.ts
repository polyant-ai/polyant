// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../database/client.js";
import { TtlCache } from "../utils/ttl-cache.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger("inbound-dedupe");

/**
 * How long a delivery is remembered. It outlasts Slack's retry schedule (about
 * five minutes) and the signature window with room to spare.
 */
export const INBOUND_DELIVERY_TTL = "1 hour";
const TTL_MS = 60 * 60_000;

/**
 * Provider delivery ids seen recently, so a redelivered webhook is dropped
 * instead of answered twice.
 *
 * Telegram resends an update until its webhook answers 200, and Slack retries
 * an event (`X-Slack-Retry-Num`) that was not acknowledged in time; a signed
 * request can also be replayed inside the signature's 300 s window. Each would
 * run the agent again, and the contact would get a second reply.
 *
 * Claimed in the database, so a retry that reaches another engine process is
 * dropped there too; this process also remembers what it took, so its own
 * retries are dropped without a query. If the database cannot be reached the
 * delivery is processed: dropping a first delivery would lose the message.
 */
const seen = new TtlCache<string, true>({ maxSize: 50_000, ttlMs: TTL_MS });

/** The webhook waits for the claim before answering, so an unreachable database must not hold the answer. */
const CLAIM_TIMEOUT_MS = 5_000;

function withinClaimTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`claim took longer than ${CLAIM_TIMEOUT_MS} ms`)), CLAIM_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** True for the first delivery of `key`, on any process; false for a redelivery. */
export async function firstDelivery(key: string): Promise<boolean> {
  if (seen.has(key)) return false;
  seen.set(key, true);
  try {
    return await withinClaimTimeout(claim(keyDigest(key)));
  } catch (err) {
    log.warn("dedupe", "delivery claim failed; processing the delivery", err);
    return true;
  }
}

/** The claim in the database: true when no live row had the digest. A key past its window is claimed again in place. */
export async function claimInboundDelivery(digest: string): Promise<boolean> {
  const rows = await db.execute<{ key_digest: string }>(sql`
    INSERT INTO inbound_deliveries (key_digest)
    VALUES (${digest})
    ON CONFLICT (key_digest) DO UPDATE SET received_at = now()
      WHERE inbound_deliveries.received_at < now() - ${INBOUND_DELIVERY_TTL}::interval
    RETURNING key_digest
  `);
  return rows.length > 0;
}

let claim: (digest: string) => Promise<boolean> = claimInboundDelivery;

/** The stored form of a key: the ids may name a contact, so only a digest is kept. */
export function keyDigest(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Forget every delivery. Tests only: the shared claim becomes a fresh set in
 * memory, so a suite neither needs a database nor sees another suite's keys.
 */
export function resetInboundDedupe(): void {
  seen.clear();
  const claimed = new Set<string>();
  claim = async (digest) => {
    if (claimed.has(digest)) return false;
    claimed.add(digest);
    return true;
  };
}
