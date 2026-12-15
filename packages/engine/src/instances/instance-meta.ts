// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InstanceMeta } from "../activity-stream/activity-stream.types.js";
import { findInstanceBySlug } from "./store.js";
import { isAgentActive } from "./agent-status.js";
import { buildInstanceIconUrl } from "./icon-url.js";
import { asInstanceSlug, type InstanceUuid } from "./identifiers.js";
import { TtlCache } from "../utils/ttl-cache.js";
import { sharedCache } from "../database/cache-invalidation.js";

/**
 * Slug → InstanceMeta (id, slug, name, icon URL) with an in-process TTL cache.
 *
 * Every turn needs this more than once: the supervisor needs the agent's UUID,
 * and every model call stamps its activity events with the agent's name and
 * icon. Reading the row each time cost several queries per turn.
 *
 * The entry is dropped whenever the agent's config cache is invalidated
 * (`invalidateInstanceConfigCache`), so a rename or a new icon shows at once.
 * The TTL bounds what an invalidation missed.
 *
 * Failures and unknown slugs return `undefined`. An unknown slug is remembered
 * too (as null), so a caller for whom "unknown" must be authoritative — an
 * agent created a moment ago — reads the row itself on a miss.
 */
const INSTANCE_META_TTL_MS = 60_000;
/** The UUID keeps its brand: it comes from the row, not from the meta's plain `id`. */
interface CachedInstance {
  uuid: InstanceUuid;
  meta: InstanceMeta;
  active: boolean;
}

const instanceMetaCache = new TtlCache<string, CachedInstance | null>({
  maxSize: 2000,
  ttlMs: INSTANCE_META_TTL_MS,
});

async function resolveCached(slug: string): Promise<CachedInstance | undefined> {
  if (instanceMetaCache.has(slug)) {
    return instanceMetaCache.get(slug) ?? undefined;
  }
  try {
    const inst = await findInstanceBySlug(asInstanceSlug(slug));
    if (!inst) {
      instanceMetaCache.set(slug, null);
      return undefined;
    }
    const entry: CachedInstance = {
      uuid: inst.id,
      meta: {
        id: inst.id,
        slug: inst.slug,
        name: inst.name,
        // Emit a URL, never the raw base64 data URI — see buildInstanceIconUrl.
        icon: buildInstanceIconUrl(inst.slug, inst.hasIcon, inst.updatedAt),
      },
      active: isAgentActive(inst),
    };
    instanceMetaCache.set(slug, entry);
    return entry;
  } catch {
    return undefined;
  }
}

export async function resolveInstanceMeta(slug?: string): Promise<InstanceMeta | undefined> {
  if (!slug) return undefined;
  return (await resolveCached(slug))?.meta;
}

export async function resolveInstanceUuid(slug: string): Promise<InstanceUuid | undefined> {
  return (await resolveCached(slug))?.uuid;
}

/**
 * Whether the agent takes traffic (`isAgentActive`), for the entry points that
 * know only its slug. False for an unknown agent. A status change drops the
 * entry wherever it is cached (the settings write invalidates the agent's config).
 * An agent the cache does not know (it may be minutes old) is read from its row.
 */
export async function resolveAgentActive(slug: string): Promise<boolean> {
  const cached = await resolveCached(slug);
  if (cached) return cached.active;
  return isAgentActive(await findInstanceBySlug(asInstanceSlug(slug)));
}

const sharedMeta = sharedCache("instance-meta", {
  drop: (slug) => instanceMetaCache.delete(slug),
  dropAll: () => instanceMetaCache.clear(),
});

/** Drop one agent's entry wherever it is cached; called from `invalidateInstanceConfigCache`. */
export function invalidateInstanceMeta(slug: string): void {
  sharedMeta.invalidate(slug);
}

/** Drop every entry wherever it is cached; called from `invalidateAllInstanceConfigCache`. */
export function invalidateAllInstanceMeta(): void {
  sharedMeta.invalidateAll();
}
