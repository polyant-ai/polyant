// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The activity stream works through its ports only: the activity feed, the
 * conversation change feed and the connection admission. Each test sets a fake
 * port and asserts on what reached the wire.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockListAgentWorkspaceSlugs, mockResolvePrincipalOrgId, mockGetConversation, settings } = vi.hoisted(() => ({
  settings: { sseMaxConnections: 50, sseMaxConnectionsPerUser: 5 },
  mockListAgentWorkspaceSlugs: vi.fn(),
  mockResolvePrincipalOrgId: vi.fn(),
  mockGetConversation: vi.fn(),
}));

vi.mock("../conversations/store.js", () => ({
  conversationStore: { getConversation: mockGetConversation },
}));
vi.mock("../server/utils/caller-tenant-scope.js", () => ({
  callerTenantScope: async (user?: { orgId?: string }) => ({ kind: "org", orgId: user?.orgId }),
}));
vi.mock("../instances/store.js", () => ({
  listAgentWorkspaceSlugsById: mockListAgentWorkspaceSlugs,
  findInstanceBySlug: async (slug: string) => ({ id: `uuid-${slug}`, slug }),
  resolvePrincipalOrgId: mockResolvePrincipalOrgId,
}));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ ...settings }),
}));

import { ActivityStreamController, closeActivityStreams } from "./activity-stream.controller.js";
import { setActivityFeed, localActivityFeed, type ActivityFeed } from "./activity-feed.js";
import { setConnectionAdmission, localConnectionAdmission, type ConnectionAdmission } from "./connection-admission.js";
import {
  setConversationChangeFeed,
  localConversationChangeFeed,
  notifyConversationChanged,
  type ConversationChangeFeed,
} from "../conversations/live-updates.js";
import { safeEmit } from "./emit-helpers.js";
import type { FeedEvent } from "./activity-stream.types.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import type { Request, Response } from "express";

const caller: AuthenticatedUser = { userId: "u1", email: "u1@example.com", orgId: "org-a", principalType: "user" };

function makeRes() {
  const written: string[] = [];
  const res = {
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string) => {
      written.push(chunk);
      return true;
    }),
    end: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    on: vi.fn(),
  } as unknown as Response;
  return { res, written };
}

function makeReq(headers: Record<string, string> = {}) {
  const handlers: Record<string, () => void> = {};
  const req = {
    headers,
    on: vi.fn((event: string, fn: () => void) => {
      handlers[event] = fn;
    }),
  } as unknown as Request;
  return { req, handlers };
}

function eventFor(slug: string, conversationId?: string): FeedEvent {
  return { id: `evt-${slug}`, ts: "", instance: { id: `uuid-${slug}`, slug, name: slug }, conversationId } as unknown as FeedEvent;
}

const frames = (written: string[]) => written.filter((w) => w.startsWith("data: "));

/** A feed that replays `history` with its cursors on subscribe, then delivers what `push` sends. */
function fakeFeed(history: Array<[FeedEvent, string]>, cursorTooOld = false) {
  const listeners = new Set<(evt: FeedEvent, cursor: string) => void>();
  const fromCursors: Array<string | undefined> = [];
  const unsubscribe = vi.fn();
  const feed: ActivityFeed = {
    publish: vi.fn(),
    async subscribe(fromCursor, onEvent) {
      fromCursors.push(fromCursor);
      for (const [evt, cursor] of history) onEvent(evt, cursor);
      listeners.add(onEvent);
      return {
        unsubscribe: () => {
          unsubscribe();
          listeners.delete(onEvent);
        },
        cursorTooOld,
      };
    },
  };
  const push = (evt: FeedEvent, cursor: string) => {
    for (const fn of listeners) fn(evt, cursor);
  };
  return { feed, fromCursors, unsubscribe, push };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let pending promise continuations run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("activity stream through its ports", () => {
  let controller: ActivityStreamController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new ActivityStreamController();
    mockResolvePrincipalOrgId.mockResolvedValue("org-a");
    mockListAgentWorkspaceSlugs.mockResolvedValue(new Map([["uuid-agent-a", "ws-1"]]));
    mockGetConversation.mockResolvedValue({ conversationId: "c1", instanceId: "agent-a" });
  });

  afterEach(() => {
    closeActivityStreams();
    settings.sseMaxConnections = 50;
    setActivityFeed(localActivityFeed);
    setConnectionAdmission(localConnectionAdmission);
    setConversationChangeFeed(localConversationChangeFeed);
  });

  it("publishes what the emitters send to the feed", () => {
    const fake = fakeFeed([]);
    setActivityFeed(fake.feed);
    const evt = eventFor("agent-a");

    safeEmit(evt);

    expect(fake.feed.publish).toHaveBeenCalledWith(evt);
  });

  it("forwards the feed's events with their cursor as the SSE id, resuming from Last-Event-ID", async () => {
    const fake = fakeFeed([]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.live(makeReq({ "last-event-id": "c-7" }).req, res, caller, undefined);
    fake.push(eventFor("agent-a"), "c-8");

    expect(fake.fromCursors).toEqual(["c-7"]);
    expect(frames(written)).toHaveLength(1);
    expect(frames(written)[0]).toMatch(/^data: .*"agent-a".*\nid: c-8\n\n$/);
  });

  it("keeps the stream going and forwards the replay when the cursor is too old", async () => {
    // Today's answer to a client that missed more than the feed keeps: it gets
    // everything still kept, as on a fresh connect, and the stream goes on.
    const fake = fakeFeed([[eventFor("agent-a"), "c-50"]], true);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.live(makeReq({ "last-event-id": "c-1" }).req, res, caller, undefined);
    fake.push(eventFor("agent-a"), "c-51");

    expect(frames(written).map((f) => f.split("\n")[1])).toEqual(["id: c-50", "id: c-51"]);
    expect(res.end).not.toHaveBeenCalled();
  });

  it("filters replayed events by what the caller may see", async () => {
    const fake = fakeFeed([
      [eventFor("agent-of-org-b"), "c-1"],
      [eventFor("agent-a"), "c-2"],
    ]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.live(makeReq().req, res, caller, undefined);

    expect(frames(written)).toHaveLength(1);
    expect(frames(written)[0]).toContain("agent-a");
    expect(frames(written)[0]).not.toContain("agent-of-org-b");
  });

  it("filters replayed events to the requested conversation", async () => {
    const fake = fakeFeed([
      [eventFor("agent-a", "other"), "c-1"],
      [eventFor("agent-a", "c1"), "c-2"],
    ]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.conversation(makeReq().req, res, caller, "c1", "agent-a");

    expect(frames(written)).toHaveLength(1);
    expect(frames(written)[0]).toContain("id: c-2");
  });

  it("unsubscribes from the feed when the client leaves", async () => {
    const fake = fakeFeed([]);
    setActivityFeed(fake.feed);
    const { req, handlers } = makeReq();

    await controller.live(req, makeRes().res, caller, undefined);
    handlers.close?.();

    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("answers today's 503 when the admission refuses, without opening a stream", async () => {
    const admission: ConnectionAdmission = { acquire: vi.fn(async () => null) };
    setConnectionAdmission(admission);
    const { res } = makeRes();

    await controller.live(makeReq().req, res, caller, undefined);

    expect(admission.acquire).toHaveBeenCalledWith("u1", 5, expect.any(AbortSignal));
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "60");
    expect(res.json).toHaveBeenCalledWith({
      error: "Too many concurrent activity-stream subscribers for this user",
      limit: 5,
    });
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("releases the admitted slot once when the stream ends", async () => {
    const release = vi.fn();
    setConnectionAdmission({ acquire: async () => release });
    const { req, handlers } = makeReq();

    await controller.live(req, makeRes().res, caller, undefined);
    expect(release).not.toHaveBeenCalled();
    handlers.close?.();
    handlers.error?.();

    expect(release).toHaveBeenCalledTimes(1);
  });

  it("sends persisted from the conversation change feed, and publishes through it", async () => {
    const listeners = new Map<string, () => void>();
    const changes: ConversationChangeFeed = {
      publish: vi.fn(),
      subscribe: vi.fn(async (id: string, onChange: () => void) => {
        listeners.set(id, onChange);
        return () => {
          listeners.delete(id);
        };
      }),
    };
    setConversationChangeFeed(changes);
    const { req, handlers } = makeReq();
    const { res, written } = makeRes();

    await controller.conversation(req, res, caller, "c1", "agent-a");
    listeners.get("c1")?.();
    notifyConversationChanged("c1");
    await settle();

    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(1);
    expect(changes.publish).toHaveBeenCalledWith("c1");
    handlers.close?.();
    expect(listeners.has("c1")).toBe(false);
  });
  it("ignores a Last-Event-ID outside the cursor format, and sends no id for such a cursor", async () => {
    const fake = fakeFeed([[eventFor("agent-a"), "bad cursor"]]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.live(makeReq({ "last-event-id": "two words" }).req, res, caller, undefined);

    expect(fake.fromCursors).toEqual([undefined]);
    expect(frames(written)).toHaveLength(1);
    expect(frames(written)[0]).not.toContain("id:");
  });

  it("does not forward an event whose agent UUID is not the caller's, even under a visible slug", async () => {
    // A slug freed by a deleted agent and taken by another organization's agent:
    // the feed may still hold the old agent's events under the same slug.
    const reused = { ...eventFor("agent-a"), instance: { id: "uuid-of-the-old-agent", slug: "agent-a", name: "a" } };
    const fake = fakeFeed([[reused as FeedEvent, "c-1"]]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.live(makeReq().req, res, caller, undefined);

    expect(frames(written)).toHaveLength(0);
  });

  it("does not forward a conversation event of another agent under the same conversation id", async () => {
    const other = { ...eventFor("agent-a", "c1"), instance: { id: "uuid-of-the-old-agent", slug: "agent-a", name: "a" } };
    const fake = fakeFeed([
      [other as FeedEvent, "c-1"],
      [eventFor("agent-a", "c1"), "c-2"],
    ]);
    setActivityFeed(fake.feed);
    const { res, written } = makeRes();

    await controller.conversation(makeReq().req, res, caller, "c1", "agent-a");

    expect(frames(written)).toHaveLength(1);
    expect(frames(written)[0]).toContain("id: c-2");
  });

  it("releases a slot granted after the client left, and opens nothing", async () => {
    const grant = deferred<(() => void) | null>();
    const release = vi.fn();
    setConnectionAdmission({ acquire: () => grant.promise });
    const fake = fakeFeed([]);
    setActivityFeed(fake.feed);
    const { req, handlers } = makeReq();
    const { res } = makeRes();

    const opening = controller.live(req, res, caller, undefined);
    await settle();
    handlers.close?.();
    grant.resolve(release);
    await opening;

    expect(release).toHaveBeenCalledTimes(1);
    expect(fake.fromCursors).toHaveLength(0);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(closeActivityStreams()).toBe(0);
  });

  it("checks the global cap again right before taking a slot", async () => {
    settings.sseMaxConnections = 1;
    const grants = [deferred<(() => void) | null>(), deferred<(() => void) | null>()];
    let call = 0;
    setConnectionAdmission({ acquire: () => grants[call++].promise });
    setActivityFeed(fakeFeed([]).feed);
    const first = makeRes();
    const second = makeRes();

    const a = controller.live(makeReq().req, first.res, caller, undefined);
    const b = controller.live(makeReq().req, second.res, caller, undefined);
    await settle();
    const releaseSecond = vi.fn();
    grants[0].resolve(() => undefined);
    grants[1].resolve(releaseSecond);
    await Promise.all([a, b]);

    expect(first.res.flushHeaders).toHaveBeenCalled();
    expect(second.res.status).toHaveBeenCalledWith(503);
    expect(second.res.json).toHaveBeenCalledWith(expect.objectContaining({ limit: 1 }));
    expect(releaseSecond).toHaveBeenCalledTimes(1);
  });

  it("runs every release even when one of them throws", async () => {
    const release = vi.fn();
    setConnectionAdmission({ acquire: async () => release });
    const unsubscribeChanges = vi.fn();
    setConversationChangeFeed({ publish: vi.fn(), subscribe: async () => unsubscribeChanges });
    setActivityFeed({
      publish: vi.fn(),
      subscribe: async () => ({
        unsubscribe: () => {
          throw new Error("feed gone");
        },
        cursorTooOld: false,
      }),
    });
    const { req, handlers } = makeReq();
    const { res } = makeRes();

    await controller.conversation(req, res, caller, "c1", "agent-a");
    handlers.close?.();

    expect(unsubscribeChanges).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it("answers 503 and releases what setup held when a subscription fails", async () => {
    const release = vi.fn();
    setConnectionAdmission({ acquire: async () => release });
    const unsubscribeChanges = vi.fn();
    setConversationChangeFeed({ publish: vi.fn(), subscribe: async () => unsubscribeChanges });
    setActivityFeed({
      publish: vi.fn(),
      subscribe: async () => {
        throw new Error("feed down");
      },
    });
    const { res } = makeRes();

    await controller.conversation(makeReq().req, res, caller, "c1", "agent-a");

    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(unsubscribeChanges).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(closeActivityStreams()).toBe(0);
  });

  it("aborts a pending feed subscription when the client leaves, and drops it if it lands", async () => {
    const pending = deferred<{ unsubscribe: () => void; cursorTooOld: boolean }>();
    let signal: AbortSignal | undefined;
    setActivityFeed({
      publish: vi.fn(),
      subscribe: (_cursor, _onEvent, s) => {
        signal = s;
        return pending.promise;
      },
    });
    const release = vi.fn();
    setConnectionAdmission({ acquire: async () => release });
    const { req, handlers } = makeReq();
    const { res } = makeRes();

    const opening = controller.live(req, res, caller, undefined);
    await settle();
    handlers.close?.();
    expect(signal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);

    const unsubscribe = vi.fn();
    pending.resolve({ unsubscribe, cursorTooOld: false });
    await opening;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("opens the stream only once the conversation change subscription is live", async () => {
    const live = deferred<() => void>();
    setConversationChangeFeed({ publish: vi.fn(), subscribe: () => live.promise });
    const { res } = makeRes();

    const opening = controller.conversation(makeReq().req, res, caller, "c1", "agent-a");
    await settle();
    expect(res.flushHeaders).not.toHaveBeenCalled();

    live.resolve(() => undefined);
    await opening;
    expect(res.flushHeaders).toHaveBeenCalled();
  });
});
