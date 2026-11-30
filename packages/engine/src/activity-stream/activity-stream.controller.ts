// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Activity Stream — live SSE endpoint.
 *
 * Replaces the legacy `GET /api/activity-stream/real` polling endpoint.
 * Subscribes to the activity feed (`activity-feed.ts`) and pipes events to the
 * connected client as Server-Sent Events, each with the feed's cursor as its
 * SSE id. On connect the feed replays the recent events it keeps, or only those
 * after the `Last-Event-ID` a reconnecting client sends; a cursor it can no
 * longer resume from replays everything it keeps, as a fresh connect does.
 *
 * Resource limits (enforced server-side):
 *   - Global cap:   `SSE_MAX_CONNECTIONS` concurrent subscribers (default 50).
 *   - Per-user cap: a platform policy set in the panel (default 5), admitted by
 *                   the connection admission (`connection-admission.ts`). Both
 *                   excess cases return HTTP 503 with a `Retry-After: 60` header so
 *                   clients can back off.
 *   - Server-side `?instance=<slug>` filter — events for other instances are
 *     never emitted on this socket (no client-side trust).
 *   - Server-side ORGANIZATION filter — see `resolveVisibleAgents`.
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
import { activityFeed, CURSOR_PATTERN } from "./activity-feed.js";
import { connectionAdmission, type AdmissionGrant } from "./connection-admission.js";
import type { FeedEvent } from "./activity-stream.types.js";
import { CurrentUser } from "../auth/index.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import { RequirePermission, Permission } from "../authz/index.js";
import { findInstanceBySlug, listAgentWorkspaceSlugsById, resolvePrincipalOrgId } from "../instances/store.js";
import { asInstanceSlug } from "../instances/identifiers.js";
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

/**
 * Streams open in this process, held under the global cap. It bounds what this
 * process's memory carries, so it stays a count of this process alone.
 */
let activeConnections = 0;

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
 * The agents this caller is allowed to see events for, by agent UUID, resolved
 * ONCE per connection.
 *
 * The activity feed is shared by every tenant and its events carry an agent
 * slug, a tool summary, a channel type with its chat id and sender name, and up
 * to 600 characters of handoff prompt. The only filter used to be the
 * client-supplied `?instance=`, so a caller holding `analytics:read` — which
 * Viewer holds — could open this socket and watch every tenant's traffic in real
 * time.
 *
 * Keyed by the agent's UUID, never its slug: a slug freed by a deleted agent can
 * be taken by an agent of another organization, and the feed may still hold the
 * old agent's events to replay.
 *
 * Resolved at connect time into a Map rather than per event on purpose: the
 * handler is synchronous and runs on every event of the feed, so a lookup there
 * would put a query on the hot path. The trade-off is that an agent created
 * DURING a connection is not visible until the client reconnects, at the latest
 * when the stream reaches its maximum lifetime.
 *
 * No platform-admin bypass, deliberately: the sibling org-scoped read paths
 * (conversations, analytics, audit) do not grant one either.
 */
async function resolveVisibleAgents(user: AuthenticatedUser | undefined): Promise<Map<string, string>> {
  const orgId = await resolvePrincipalOrgId(user?.orgId, NO_TRANSACTION);
  // No resolvable organization → nothing is provably visible. Fail closed, but
  // keep the stream open (empty): the web treats a non-200 as a lost connection.
  if (!orgId) return new Map();

  // agent UUID -> its workspace slug, so forwarded events can carry the workspace.
  return listAgentWorkspaceSlugsById(orgScope(orgId));
}

/** Answer 503 with `Retry-After: 60`, so the client backs off. */
function refuse(res: Response, body: Record<string, unknown>): void {
  res.setHeader("Retry-After", "60");
  res.status(503).json(body);
}

/** Answer 503 when the installation-wide subscriber cap is reached. */
function rejectAtGlobalCap(res: Response, maxConnections: number): boolean {
  if (activeConnections >= maxConnections) {
    refuse(res, {
      error: "Too many concurrent activity-stream subscribers; try again later",
      limit: maxConnections,
    });
    return true;
  }
  return false;
}

/** The cursor a reconnecting EventSource sends back: the id of the last event it got. */
function lastEventId(req: Request): string | undefined {
  const raw = req.headers["last-event-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value !== undefined && CURSOR_PATTERN.test(value) ? value : undefined;
}

/** Run one release; a failing one must not keep the others from running. */
function runSafely(fn: () => void): void {
  try {
    fn();
  } catch {
    // ignored: the remaining releases still run
  }
}

/**
 * Whether the client is gone, watched from the moment the request arrives, so a
 * client leaving during any of the awaits before its stream opens is seen. The
 * response's own `close` counts too: it is how a socket ended or destroyed by
 * the server is seen to be gone.
 */
interface ClientWatch {
  readonly gone: boolean;
  /** Run `fn` when the client goes, or now if it already has. */
  onGone(fn: () => void): void;
}

function watchClient(req: Request, res: Response): ClientWatch {
  let gone = false;
  const pending: Array<() => void> = [];
  const fire = () => {
    gone = true;
    for (const fn of pending.splice(0)) runSafely(fn);
  };
  req.on("close", fire);
  req.on("error", fire);
  res.on("error", fire);
  res.on("close", fire);
  return {
    get gone() {
      return gone;
    },
    onGone(fn) {
      if (gone) runSafely(fn);
      else pending.push(fn);
    },
  };
}

interface FeedLimits {
  maxConnections: number;
  maxPerUser: number;
}

interface FeedRoute {
  /** Named signals the route sends once it resolves; `end` ends the stream. */
  extra?: (send: (event: string) => void, signal: AbortSignal, end: () => void) => Promise<() => void>;
  /**
   * The named signal on which the route's client re-reads what it shows from
   * the normal read path, sent when the feed cannot resume from the client's
   * cursor. A route without one relies on the replay of all the feed keeps.
   */
  reloadSignal?: string;
}

/**
 * Open an SSE stream that forwards the feed events `accept` lets through, plus
 * any named signals `route.extra` sends once it resolves. Access must be
 * resolved by the caller BEFORE this runs. `accept` sees replayed events too, so
 * a replay never shows more than a live event would.
 *
 * Everything is set up before headers go out: the per-user slot, the global
 * slot, the `extra` subscription and the feed subscription. The cleanup is
 * registered before the first of them is awaited, so a client leaving at any
 * point releases what was granted, and a grant that lands after it left is
 * released on arrival. Anything that ends the stream during setup (a failure,
 * too many frames waiting, a lost admission, a feed reset) answers 503, as the
 * caps do; once open, it ends the stream and the EventSource reconnects.
 *
 * The connection slots bound what this stream can pin, so once the stream has
 * opened they are given back only when its response has really closed: a
 * response ended while a write still waits on a blocked socket has its socket
 * destroyed, and a write that threw releases them at once.
 */
async function openFeed(
  req: Request,
  res: Response,
  client: ClientWatch,
  user: AuthenticatedUser | undefined,
  limits: FeedLimits,
  accept: (evt: FeedEvent) => FeedEvent | null,
  route: FeedRoute = {},
): Promise<void> {
  // "setup" until headers go out, "open" while streaming, then "closed".
  let state: "setup" | "open" | "closed" = "setup";
  // A write that threw: the socket is broken, so it is destroyed, not ended.
  let broken = false;
  const abort = new AbortController();
  // Each grant's release, run in reverse order on close, each on its own.
  const releases: Array<() => void> = [];
  // The per-user and global connection slots, released the same way but only
  // once the response has closed (see above).
  const slots: Array<() => void> = [];

  // Serialized SSE frames, so feed events, named signals and heartbeats share
  // one backpressure bound. Frames wait here during setup too.
  const queue: string[] = [];
  let waitingForDrain = false;

  const releaseSlots = () => {
    for (const release of slots.splice(0).reverse()) runSafely(release);
  };

  /**
   * Release EVERY resource on EVERY path, idempotently (express can fire
   * `close` and `error`, so this runs more than once). Setup still pending is
   * aborted; what it grants afterwards is released by `hold`.
   */
  const teardown = () => {
    if (state === "closed") return;
    const wasOpen = state === "open";
    state = "closed";
    queue.length = 0;
    abort.abort();
    for (const release of releases.splice(0).reverse()) runSafely(release);
    // A refused setup answered with its own response. A stream whose write
    // threw, or still waits for a blocked socket to drain, would never finish
    // ending, so its socket is destroyed.
    if (broken || (wasOpen && waitingForDrain)) runSafely(() => res.destroy());
    else if (wasOpen) runSafely(() => res.end());
    openFeeds.delete(teardown);
    if (wasOpen && !broken) client.onGone(releaseSlots);
    else releaseSlots();
  };

  /** Keep a grant until teardown; one that arrives after it is released now. */
  const holdIn = (list: Array<() => void>) => (release: () => void): boolean => {
    if (state === "closed") {
      runSafely(release);
      return false;
    }
    list.push(release);
    return true;
  };
  const hold = holdIn(releases);
  const holdSlot = holdIn(slots);

  /** Refuse while still in setup, then release what setup already holds. */
  const refuseSetup = (body: Record<string, unknown>) => {
    if (state !== "setup") return;
    refuse(res, body);
    teardown();
  };
  const setupFailed = () =>
    refuseSetup({ error: "The activity stream is unavailable; try again later" });

  /** End the stream from the server side: refused during setup, ended once open. */
  const end = () => {
    if (state === "setup") setupFailed();
    else teardown();
  };

  // Write until the socket's buffer is full, then wait for it to drain: what
  // `write()` refuses stays in the queue, where the cap below can see it.
  const flush = () => {
    if (waitingForDrain || state !== "open") return;
    while (queue.length > 0) {
      const frame = queue.shift()!;
      let accepted: boolean;
      try {
        accepted = res.write(frame);
      } catch {
        // Connection broke between checks; tear down.
        broken = true;
        teardown();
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
    if (state === "closed") return;
    queue.push(frame);
    if (queue.length > MAX_PENDING_PER_CLIENT) {
      end();
      return;
    }
    flush();
  };

  openFeeds.add(teardown);
  client.onGone(teardown);
  if (state !== "setup") return;

  // Per-user cap. Unauthenticated requests are blocked by the global AuthGuard,
  // but we guard defensively in case the route is ever marked @Public.
  const userId = user?.userId ?? null;
  if (userId) {
    let grant: AdmissionGrant | null;
    try {
      grant = await connectionAdmission().acquire(userId, limits.maxPerUser, abort.signal);
    } catch {
      setupFailed();
      return;
    }
    if (!grant) {
      refuseSetup({
        error: "Too many concurrent activity-stream subscribers for this user",
        limit: limits.maxPerUser,
      });
      return;
    }
    if (!holdSlot(grant.release)) return;
    // A slot the admission can no longer vouch for ends the stream.
    const { lost } = grant;
    if (lost.aborted) {
      end();
      return;
    }
    lost.addEventListener("abort", end, { once: true });
    hold(() => lost.removeEventListener("abort", end));
  }

  // The global cap was checked before the awaits; checked again right before
  // the slot is taken, so streams opened meanwhile count.
  if (state !== "setup") return;
  if (activeConnections >= limits.maxConnections) {
    refuseSetup({
      error: "Too many concurrent activity-stream subscribers; try again later",
      limit: limits.maxConnections,
    });
    return;
  }
  activeConnections += 1;
  holdSlot(() => {
    activeConnections = Math.max(0, activeConnections - 1);
  });

  if (route.extra) {
    try {
      const unsubscribeExtra = await route.extra((event) => enqueue(`event: ${event}\ndata: {}\n\n`), abort.signal, end);
      if (!hold(unsubscribeExtra)) return;
    } catch {
      setupFailed();
      return;
    }
  }

  // A feed reset means an event may be missing: the stream ends and the client
  // reconnects from the last cursor it received, so the feed replays from there.
  try {
    const subscription = await activityFeed().subscribe(
      lastEventId(req),
      (evt, cursor) => {
        const out = accept(evt);
        if (!out) return;
        // A cursor outside the contract is not sent: the client keeps its last good one.
        const id = CURSOR_PATTERN.test(cursor) ? `id: ${cursor}\n` : "";
        enqueue(`data: ${JSON.stringify(out)}\n${id}\n`);
      },
      abort.signal,
      end,
    );
    if (!hold(subscription.unsubscribe)) return;
    // A cursor the feed can no longer resume from: the feed replays all it
    // keeps and the stream goes on, as on a fresh connect, and the client folds
    // what it already has by event id. Events older than the replay are gone,
    // so a route whose client can re-read them asks it to. Ending the stream
    // instead would bring the client back with the same cursor.
    if (subscription.cursorTooOld && route.reloadSignal) {
      enqueue(`event: ${route.reloadSignal}\ndata: {}\n\n`);
    }
  } catch {
    setupFailed();
    return;
  }
  if (state !== "setup") return;

  try {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
  } catch {
    broken = true;
    teardown();
    return;
  }
  state = "open";

  // Heartbeat to keep idle proxies (Render, nginx, …) from killing the
  // connection at 30–60 s of silence. Comment lines are ignored by the
  // EventSource browser API.
  const heartbeat = setInterval(() => enqueue(": ping\n\n"), 25_000);
  const expiry = setTimeout(() => teardown(), MAX_STREAM_LIFETIME_MS);
  hold(() => {
    clearInterval(heartbeat);
    clearTimeout(expiry);
  });

  // An initial comment line keeps proxies / browsers from buffering headers
  // until the first real event lands; then what the subscriptions delivered
  // during setup.
  queue.unshift(": connected\n\n");
  flush();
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
    const client = watchClient(req, res);
    // Both caps are the installation's policy, resolved from `platform_settings`
    // — one read per connect, which is rare, behind a short cache in the store.
    const { sseMaxConnections, sseMaxConnectionsPerUser } = await resolvePlatformSettings();
    if (rejectAtGlobalCap(res, sseMaxConnections)) return;

    // Resolved BEFORE any connection slot is taken or a header is sent, so a
    // failure here cannot leak a slot or a half-open stream.
    const visibleAgents = await resolveVisibleAgents(user);

    const limits = { maxConnections: sseMaxConnections, maxPerUser: sseMaxConnectionsPerUser };
    await openFeed(req, res, client, user, limits, (evt) => {
      // Tenancy filter FIRST, and independent of any client input: the feed is
      // shared by every tenant, so without this the socket carries every
      // organization's agent slugs, tool summaries, channel senders and handoff
      // prompts. An event with no agent cannot be attributed, so it is not
      // forwarded.
      const agentId = evt.instance?.id;
      const workspaceSlug = agentId ? visibleAgents.get(agentId) : undefined;
      if (!evt.instance || workspaceSlug === undefined) return null;
      // Server-side filter: when the client passed `?instance=<slug>` only
      // forward events scoped to that instance.
      if (instance && evt.instance.slug !== instance) return null;
      return { ...evt, instance: { ...evt.instance, workspaceSlug } };
    });
  }

  /**
   * One conversation as it happens, on any channel: its feed events while a turn
   * runs, and a `persisted` signal each time a message or hook execution for it
   * is stored, so the transcript can be re-read through the normal read path.
   *
   * Gated like reading the conversation itself. The conversation is checked
   * against the caller's organization and the named agent once, at connect. An
   * event is forwarded when it carries this conversation id AND this agent's
   * UUID: a conversation id is built from the agent's slug, which a later agent
   * of another organization can take, so the id alone could match its events.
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
    const client = watchClient(req, res);
    const id = conversationId?.trim();
    const slug = instanceId?.trim();
    if (!id || !slug) {
      res.status(400).json({ error: "conversationId and instanceId are required" });
      return;
    }

    const { sseMaxConnections, sseMaxConnectionsPerUser } = await resolvePlatformSettings();
    if (rejectAtGlobalCap(res, sseMaxConnections)) return;

    // Same answer for a missing and a foreign conversation: never reveal existence.
    // The agent's id comes from the same tenant-checked read: a second lookup by
    // slug could already name an agent of another organization.
    const found = await conversationStore.findConversationAgent(id, await callerTenantScope(user));
    const agent = found && found.slug === slug ? { id: found.agentId } : undefined;
    if (!agent) {
      res.status(404).json({ error: `Conversation not found: ${id}` });
      return;
    }

    const limits = { maxConnections: sseMaxConnections, maxPerUser: sseMaxConnectionsPerUser };
    await openFeed(
      req,
      res,
      client,
      user,
      limits,
      (evt) => (evt.conversationId === id && evt.instance?.id === agent.id ? evt : null),
      {
        // The client re-reads the stored transcript on it.
        reloadSignal: "persisted",
        extra: (send, signal, end) => {
          // The signal carries only the conversation id, which a later agent of
          // another organization can reproduce by taking the freed slug. Before
          // each forward, the slug must still resolve to the agent authorized at
          // connect; otherwise the stream ends. One check runs at a time: a
          // signal that arrives meanwhile is answered by one more check after it.
          let checking = false;
          let again = false;
          const forwardIfStillOwner = async (): Promise<void> => {
            if (checking) {
              again = true;
              return;
            }
            checking = true;
            try {
              do {
                again = false;
                let current: { id: string } | undefined;
                try {
                  current = await findInstanceBySlug(asInstanceSlug(slug));
                } catch {
                  end();
                  return;
                }
                if (signal.aborted) return;
                if (current?.id !== agent.id) {
                  end();
                  return;
                }
                send("persisted");
              } while (again);
            } finally {
              checking = false;
            }
          };
          return subscribeConversationChanges(id, () => void forwardIfStillOwner(), signal);
        },
      },
    );
  }
}
