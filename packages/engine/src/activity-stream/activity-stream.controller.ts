// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Activity Stream — live SSE endpoint.
 *
 * Replaces the legacy `GET /api/activity-stream/real` polling endpoint.
 * Subscribes to the in-process ActivityBus and pipes events to the
 * connected client as Server-Sent Events. Fire-and-forget by design:
 * an event emitted with no subscribers is dropped, and a client that
 * connects after a turn has started will only see events from that
 * point onward.
 *
 * Resource limits (enforced server-side):
 *   - Global cap:   `SSE_MAX_CONNECTIONS` concurrent subscribers (default 50).
 *   - Per-user cap: a platform policy set in the panel (default 5). Both excess
 *                   cases return HTTP 503 with a `Retry-After: 60` header so
 *                   clients can back off.
 *   - Server-side `?instance=<slug>` filter — events for other instances are
 *     never emitted on this socket (no client-side trust).
 *   - Server-side ORGANIZATION filter — see `resolveVisibleSlugs`.
 *   - Lifetime:     a stream ends after `MAX_STREAM_LIFETIME_MS`, and a client
 *                   that stops reading has it ended past `MAX_PENDING_PER_CLIENT`
 *                   queued frames; the EventSource reconnects either way.
 *
 * `GET /api/activity-stream/conversation` is the same stream narrowed to one
 * conversation, plus a `persisted` signal after each stored write to it. Both
 * routes share the caps above.
 */

import { Controller, Get, Query, Req, Res } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { activityBus } from "./activity-bus.js";
import type { FeedEvent } from "./activity-stream.types.js";
import { CurrentUser } from "../auth/index.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import { RequirePermission, Permission } from "../authz/index.js";
import { listAgentWorkspaceSlugs, resolvePrincipalOrgId } from "../instances/store.js";
import { resolvePlatformSettings } from "../platform/platform-settings.store.js";
import { conversationStore } from "../conversations/store.js";
import { subscribeConversationChanges } from "../conversations/live-updates.js";
import { callerTenantScope } from "../server/utils/caller-tenant-scope.js";
import { orgScope } from "../authz/scope-filter.js";
import { NO_TRANSACTION } from "../database/client.js";

/**
 * Per-client backpressure cap. Frames wait in the queue while the socket's
 * buffer is full; a client that lets more than this many pile up (a suspended
 * laptop, a stalled proxy) has its stream ended, so the memory it can pin stays
 * bounded. Its EventSource reconnects once it reads again.
 */
const MAX_PENDING_PER_CLIENT = 200;

/**
 * How long one stream stays open. Who may see what is decided at connect; ending
 * the stream makes the EventSource reconnect and the caller be authorized again,
 * so a revoked access or a newly created agent counts within this bound.
 */
const MAX_STREAM_LIFETIME_MS = 15 * 60_000;

/** Global SSE connection counter (module-scoped). */
let activeConnections = 0;

/** Per-user SSE connection counters (module-scoped). */
const perUserConnections = new Map<string, number>();

/**
 * The teardown of every stream still open. These responses never end on their
 * own, so a server shutdown waiting for them would wait forever; shutdown ends
 * them through {@link closeActivityStreams} instead.
 */
const openFeeds = new Set<() => void>();

/**
 * End every open activity stream, releasing its timer, subscriptions and
 * connection slot. Returns how many were open. Called at shutdown BEFORE the
 * HTTP server closes, so the server is not left waiting on them.
 */
export function closeActivityStreams(): number {
  const open = [...openFeeds];
  for (const teardown of open) teardown();
  return open.length;
}

/**
 * The agent slugs this caller is allowed to see events for, resolved ONCE per
 * connection.
 *
 * `activityBus` is process-global and its events carry an agent slug, a tool
 * summary, a channel type with its chat id and sender name, and up to 600
 * characters of handoff prompt. The only filter used to be the client-supplied
 * `?instance=`, so a caller holding `analytics:read` — which Viewer holds — could
 * open this socket and watch every tenant's traffic in real time.
 *
 * Resolved at connect time into a Set rather than per event on purpose: the
 * handler is synchronous and runs on every event on the bus, so a lookup there
 * would put a query on the hot path. The trade-off is that an agent created
 * DURING a connection is not visible until the client reconnects, at the latest
 * when the stream reaches its maximum lifetime — which matches
 * what this endpoint already promises ("a client that connects after a turn has
 * started will only see events from that point onward").
 *
 * No platform-admin bypass, deliberately: the sibling org-scoped read paths
 * (conversations, analytics, audit) do not grant one either.
 */
async function resolveVisibleSlugs(user: AuthenticatedUser | undefined): Promise<Map<string, string>> {
  const orgId = await resolvePrincipalOrgId(user?.orgId, NO_TRANSACTION);
  // No resolvable organization → nothing is provably visible. Fail closed, but
  // keep the stream open (empty): the web treats a non-200 as a lost connection.
  if (!orgId) return new Map();

  // agent slug -> its workspace slug, so forwarded events can carry the workspace.
  return listAgentWorkspaceSlugs(orgScope(orgId));
}

/** Answer 503 when the installation-wide subscriber cap is reached. */
function rejectAtGlobalCap(res: Response, maxConnections: number): boolean {
  if (activeConnections >= maxConnections) {
    res.setHeader("Retry-After", "60");
    res.status(503).json({
      error: "Too many concurrent activity-stream subscribers; try again later",
      limit: maxConnections,
    });
    return true;
  }
  return false;
}

/**
 * Open an SSE stream that forwards the bus events `accept` lets through, plus
 * any named signals `extra` sends. Access must be resolved by the caller BEFORE
 * this runs: from here on a connection slot is held and headers go out.
 */
function openFeed(
  req: Request,
  res: Response,
  user: AuthenticatedUser | undefined,
  maxPerUser: number,
  accept: (evt: FeedEvent) => FeedEvent | null,
  extra?: (send: (event: string) => void) => () => void,
): void {
  // The client left while its access was being checked: `close` has already fired and
  // will not again, so a slot taken here would be held until the stream expires.
  if (res.destroyed || res.closed) return;

  // Per-user cap. Unauthenticated requests are blocked by the global AuthGuard,
  // but we guard defensively in case the route is ever marked @Public.
  const userId = user?.userId ?? null;
  if (userId) {
    const current = perUserConnections.get(userId) ?? 0;
    if (current >= maxPerUser) {
      res.setHeader("Retry-After", "60");
      res.status(503).json({
        error: "Too many concurrent activity-stream subscribers for this user",
        limit: maxPerUser,
      });
      return;
    }
    perUserConnections.set(userId, current + 1);
  }

  activeConnections += 1;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  // Initial comment line keeps proxies / browsers from buffering headers
  // until the first real event lands.
  res.write(": connected\n\n");

  // Serialized SSE frames, so bus events, named signals and heartbeats share
  // one backpressure bound.
  const queue: string[] = [];
  let waitingForDrain = false;
  let closed = false;
  let decremented = false;

  // Write until the socket's buffer is full, then wait for it to drain: what
  // `write()` refuses stays in the queue, where the cap below can see it.
  const flush = () => {
    if (waitingForDrain || closed) return;
    while (queue.length > 0) {
      const frame = queue.shift()!;
      let accepted: boolean;
      try {
        accepted = res.write(frame);
      } catch {
        // Connection broke between checks; tear down.
        closed = true;
        return;
      }
      if (!accepted) {
        waitingForDrain = true;
        res.once("drain", () => {
          waitingForDrain = false;
          flush();
        });
        return;
      }
    }
  };

  const enqueue = (frame: string) => {
    if (closed) return;
    queue.push(frame);
    if (queue.length > MAX_PENDING_PER_CLIENT) {
      teardown();
      return;
    }
    flush();
  };

  const unsubscribe = activityBus.subscribe((evt) => {
    const out = accept(evt);
    if (out) enqueue(`data: ${JSON.stringify(out)}\n\n`);
  });
  const unsubscribeExtra = extra?.((event) => enqueue(`event: ${event}\ndata: {}\n\n`));

  // Heartbeat to keep idle proxies (Render, nginx, …) from killing the
  // connection at 30–60 s of silence. Comment lines are ignored by the
  // EventSource browser API.
  const heartbeat = setInterval(() => enqueue(": ping\n\n"), 25_000);
  const expiry = setTimeout(() => teardown(), MAX_STREAM_LIFETIME_MS);

  const decrementCounters = () => {
    if (decremented) return;
    decremented = true;
    activeConnections = Math.max(0, activeConnections - 1);
    if (userId) {
      const remaining = (perUserConnections.get(userId) ?? 1) - 1;
      if (remaining <= 0) perUserConnections.delete(userId);
      else perUserConnections.set(userId, remaining);
    }
  };

  /**
   * Release EVERY resource on EVERY path, idempotently (express can fire
   * `close` and `error`, so this runs more than once).
   *
   * `closed` may already be true because a write failed inside `flush()` or the
   * heartbeat. That path still owes the interval and the subscriptions:
   * returning early there leaked a 25 s timer plus a live subscription (holding
   * the filter and `res`) for the process lifetime, and made the bus invoke
   * one dead handler per abruptly-dropped client on every event.
   *
   * `clearInterval` and the unsubscribes (`emitter.off`) are all no-ops when
   * already applied, so repeated calls are safe.
   */
  const teardown = () => {
    const wasOpen = !closed;
    closed = true;
    queue.length = 0;
    clearInterval(heartbeat);
    clearTimeout(expiry);
    unsubscribe();
    unsubscribeExtra?.();
    // Only end a response that was still considered open — ending twice is
    // harmless but pointless, and the write already failed on the closed path.
    if (wasOpen) {
      try {
        res.end();
      } catch {
        // ignored
      }
    }
    decrementCounters();
    openFeeds.delete(teardown);
  };

  openFeeds.add(teardown);
  res.on("close", teardown);
  req.on("error", teardown);
  res.on("error", teardown);
}

@SkipThrottle()
@Controller("api/activity-stream")
export class ActivityStreamController {
  // Org-scoped read observability; the route has no `:slug` scope.
  @RequirePermission(Permission.ANALYTICS_READ)
  @Get("live")
  async live(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("instance") instance?: string,
  ): Promise<void> {
    // Both caps are the installation's policy, resolved from `platform_settings`
    // — one read per connect, which is rare, behind a short cache in the store.
    const { sseMaxConnections, sseMaxConnectionsPerUser } = await resolvePlatformSettings();
    if (rejectAtGlobalCap(res, sseMaxConnections)) return;

    // Resolved BEFORE any connection counter is incremented or a header is sent,
    // so a failure here cannot leak a slot or a half-open stream.
    const visibleSlugs = await resolveVisibleSlugs(user);

    openFeed(req, res, user, sseMaxConnectionsPerUser, (evt) => {
      // Tenancy filter FIRST, and independent of any client input: the bus is
      // process-global, so without this the socket carries every organization's
      // agent slugs, tool summaries, channel senders and handoff prompts.
      // An event with no agent cannot be attributed, so it is not forwarded.
      const workspaceSlug = evt.instance?.slug ? visibleSlugs.get(evt.instance.slug) : undefined;
      if (!evt.instance?.slug || workspaceSlug === undefined) return null;
      // Server-side filter: when the client passed `?instance=<slug>` only
      // forward events scoped to that instance.
      if (instance && evt.instance.slug !== instance) return null;
      return { ...evt, instance: { ...evt.instance, workspaceSlug } };
    });
  }

  /**
   * One conversation as it happens, on any channel: its bus events while a turn
   * runs, and a `persisted` signal each time a message or hook execution for it
   * is stored, so the transcript can be re-read through the normal read path.
   *
   * Gated like reading the conversation itself. The conversation is checked
   * against the caller's organization and the named agent once, at connect; an
   * event carrying this conversation id belongs to it, so the id is the filter.
   */
  @RequirePermission(Permission.CONVERSATION_READ)
  @Get("conversation")
  async conversation(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthenticatedUser | undefined,
    @Query("conversationId") conversationId?: string,
    @Query("instanceId") instanceId?: string,
  ): Promise<void> {
    const id = conversationId?.trim();
    const slug = instanceId?.trim();
    if (!id || !slug) {
      res.status(400).json({ error: "conversationId and instanceId are required" });
      return;
    }

    const { sseMaxConnections, sseMaxConnectionsPerUser } = await resolvePlatformSettings();
    if (rejectAtGlobalCap(res, sseMaxConnections)) return;

    // Same answer for a missing and a foreign conversation: never reveal existence.
    const found = await conversationStore.getConversation(id, await callerTenantScope(user));
    if (!found || found.instanceId !== slug) {
      res.status(404).json({ error: `Conversation not found: ${id}` });
      return;
    }

    openFeed(
      req,
      res,
      user,
      sseMaxConnectionsPerUser,
      (evt) => (evt.conversationId === id ? evt : null),
      (send) => subscribeConversationChanges(id, () => send("persisted")),
    );
  }
}
