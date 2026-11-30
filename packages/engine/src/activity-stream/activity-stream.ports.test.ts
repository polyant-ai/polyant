// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The activity stream works through its ports only: the activity feed, the
 * conversation change feed and the connection admission. Each test sets a fake
 * port and asserts on what reached the wire.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockListAgentWorkspaceSlugs, mockResolvePrincipalOrgId, mockGetConversation } = vi.hoisted(() => ({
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
  listAgentWorkspaceSlugs: mockListAgentWorkspaceSlugs,
  resolvePrincipalOrgId: mockResolvePrincipalOrgId,
}));
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ sseMaxConnections: 50, sseMaxConnectionsPerUser: 5 }),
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
  return { id: `evt-${slug}`, ts: "", instance: { slug, name: slug }, conversationId } as unknown as FeedEvent;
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

describe("activity stream through its ports", () => {
  let controller: ActivityStreamController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new ActivityStreamController();
    mockResolvePrincipalOrgId.mockResolvedValue("org-a");
    mockListAgentWorkspaceSlugs.mockResolvedValue(new Map([["agent-a", "ws-1"]]));
    mockGetConversation.mockResolvedValue({ conversationId: "c1", instanceId: "agent-a" });
  });

  afterEach(() => {
    closeActivityStreams();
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

    expect(admission.acquire).toHaveBeenCalledWith("u1", 5);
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
      subscribe: vi.fn((id: string, onChange: () => void) => {
        listeners.set(id, onChange);
        return () => listeners.delete(id);
      }),
    };
    setConversationChangeFeed(changes);
    const { req, handlers } = makeReq();
    const { res, written } = makeRes();

    await controller.conversation(req, res, caller, "c1", "agent-a");
    listeners.get("c1")?.();
    notifyConversationChanged("c1");

    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(1);
    expect(changes.publish).toHaveBeenCalledWith("c1");
    handlers.close?.();
    expect(listeners.has("c1")).toBe(false);
  });
});
