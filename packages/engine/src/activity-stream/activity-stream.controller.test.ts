// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Tenancy tests for the live activity-stream SSE endpoint.
 *
 * `activityBus` is process-global. Its events carry an agent slug and name, tool
 * summaries, a channel type with its chat id and sender display name, and up to
 * 600 characters of handoff prompt. The only filter used to be the
 * CLIENT-SUPPLIED `?instance=`, so a caller holding `analytics:read` — a
 * permission Viewer holds — could open this socket and watch every tenant's
 * traffic in real time.
 *
 * These tests drive the real controller against the real bus and a fake Express
 * response, and assert on what was actually written to the wire.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockListAgentWorkspaceSlugs, mockResolvePrincipalOrgId, mockGetConversation, mockFindInstanceBySlug } = vi.hoisted(() => ({
  mockFindInstanceBySlug: vi.fn(),
  mockListAgentWorkspaceSlugs: vi.fn(),
  mockResolvePrincipalOrgId: vi.fn(),
  mockGetConversation: vi.fn(),
}));

vi.mock("../conversations/store.js", () => ({
  conversationStore: { findConversationAgent: mockGetConversation },
}));

vi.mock("../server/utils/caller-tenant-scope.js", () => ({
  callerTenantScope: async (user?: { orgId?: string }) => ({ kind: "org", orgId: user?.orgId }),
}));

vi.mock("../instances/store.js", () => ({
  listAgentWorkspaceSlugsById: mockListAgentWorkspaceSlugs,
  findInstanceBySlug: mockFindInstanceBySlug,
  resolvePrincipalOrgId: mockResolvePrincipalOrgId,
}));

import { ActivityStreamController, closeActivityStreams } from "./activity-stream.controller.js";
import { orgScope } from "../authz/scope-filter.js";
import { activityBus } from "./activity-bus.js";
import type { FeedEvent } from "./activity-stream.types.js";
import { notifyConversationChanged } from "../conversations/live-updates.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import type { Request, Response } from "express";

const ORG_A = "org-a";

/** Let pending promise continuations run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

const callerOfOrgA: AuthenticatedUser = {
  userId: "u1",
  email: "u1@example.com",
  orgId: ORG_A,
  principalType: "user",
};

/** Captures everything written, and the close handler the controller registers. */
function makeRes() {
  const written: string[] = [];
  const closeHandlers: Array<() => void> = [];
  const res = {
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string) => {
      written.push(chunk);
      return true;
    }),
    // A healthy socket closes once the end is flushed; the controller frees
    // the stream's connection slots on that close.
    end: vi.fn(() => {
      for (const fn of closeHandlers.splice(0)) fn();
    }),
    destroy: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    // The controller listens for the response's `error` and `close` alongside
    // the request's; without this the handler throws before it ever subscribes.
    on: vi.fn((event: string, fn: () => void) => {
      if (event === "close") closeHandlers.push(fn);
    }),
  } as unknown as Response;
  return { res, written };
}

function makeReq() {
  const handlers: Record<string, () => void> = {};
  const req = {
    headers: {},
    on: vi.fn((event: string, fn: () => void) => {
      handlers[event] = fn;
    }),
  } as unknown as Request;
  return { req, handlers };
}

/** A minimal feed event attributed to `slug`. */
function eventFor(slug: string): FeedEvent {
  return {
    id: `evt-${slug}`,
    type: "conversation_started",
    at: new Date().toISOString(),
    instance: { id: `uuid-${slug}`, slug, name: slug },
  } as unknown as FeedEvent;
}

/** The event frames (not heartbeats/comments) that reached the socket. */
function dataEvents(written: string[]): string[] {
  return written.filter((w) => w.startsWith("data: "));
}

/** The JSON payload of one event frame, without its `id:` line. */
function payloadOf(frame: string) {
  return JSON.parse(frame.split("\n")[0].replace(/^data: /, ""));
}

// The per-user cap is the installation's policy now, read from
// `platform_settings`. Mocked so this suite stays about the guard's arithmetic
// rather than standing up a database to learn one number.
vi.mock("../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ analyticsRetentionDays: 90, sseMaxConnectionsPerUser: 5 }),
}));

describe("GET /api/activity-stream/live — organization scoping", () => {
  let controller: ActivityStreamController;
  const openConnections: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new ActivityStreamController();
    activityBus.__clearBuffer();
    mockResolvePrincipalOrgId.mockResolvedValue(ORG_A);
    mockListAgentWorkspaceSlugs.mockResolvedValue(
      new Map([
        ["uuid-agent-a", "ws-1"],
        ["uuid-agent-a2", "ws-2"],
      ]),
    );
  });

  afterEach(() => {
    // Close every stream so the module-scoped connection counters do not leak
    // into the next test (the global cap would eventually reject).
    for (const close of openConnections.splice(0)) close();
  });

  async function connect(user: AuthenticatedUser | undefined, instance?: string) {
    const { res, written } = makeRes();
    const { req, handlers } = makeReq();
    await controller.live(req, res, user, instance);
    openConnections.push(() => handlers.close?.());
    return { written, close: () => handlers.close?.() };
  }

  it("forwards an event for an agent of the caller's organization", async () => {
    const { written } = await connect(callerOfOrgA);

    activityBus.emitEvent(eventFor("agent-a"));

    expect(dataEvents(written)).toHaveLength(1);
    expect(dataEvents(written)[0]).toContain("agent-a");
  });

  it("stamps each forwarded event with its agent's own workspace slug", async () => {
    const { written } = await connect(callerOfOrgA);

    activityBus.emitEvent(eventFor("agent-a"));
    activityBus.emitEvent(eventFor("agent-a2"));

    const [first, second] = dataEvents(written).map(payloadOf);
    expect(first.instance.workspaceSlug).toBe("ws-1");
    expect(second.instance.workspaceSlug).toBe("ws-2");
  });

  it("does NOT forward an event for an agent of another organization", async () => {
    const { written } = await connect(callerOfOrgA);

    activityBus.emitEvent(eventFor("agent-of-org-b"));

    // The whole point: nothing about the foreign agent reaches the socket.
    expect(dataEvents(written)).toHaveLength(0);
  });

  it("ignores the client's ?instance when it names a foreign agent", async () => {
    // The client asking for another tenant's agent must not widen what it sees —
    // the tenancy filter runs first and is independent of this parameter.
    const { written } = await connect(callerOfOrgA, "agent-of-org-b");

    activityBus.emitEvent(eventFor("agent-of-org-b"));

    expect(dataEvents(written)).toHaveLength(0);
  });

  it("still applies the ?instance narrowing inside the caller's own organization", async () => {
    const { written } = await connect(callerOfOrgA, "agent-a");

    activityBus.emitEvent(eventFor("agent-a2"));
    activityBus.emitEvent(eventFor("agent-a"));

    expect(dataEvents(written)).toHaveLength(1);
    expect(dataEvents(written)[0]).toContain("agent-a");
  });

  it("forwards nothing when the caller's organization cannot be resolved", async () => {
    mockResolvePrincipalOrgId.mockResolvedValue(null);
    const { written } = await connect({ ...callerOfOrgA, orgId: undefined });

    activityBus.emitEvent(eventFor("agent-a"));

    // Fail closed: ownership is unprovable, so nothing is provably visible.
    expect(dataEvents(written)).toHaveLength(0);
    expect(mockListAgentWorkspaceSlugs).not.toHaveBeenCalled();
  });

  it("drops an event that names no agent, since it cannot be attributed", async () => {
    const { written } = await connect(callerOfOrgA);

    activityBus.emitEvent({ id: "e", type: "conversation_started", at: "" } as unknown as FeedEvent);

    expect(dataEvents(written)).toHaveLength(0);
  });

  it("scopes the agent lookup to the resolved organization", async () => {
    await connect(callerOfOrgA);

    expect(mockListAgentWorkspaceSlugs).toHaveBeenCalledWith(orgScope(ORG_A));
  });
});

/**
 * Teardown must release the heartbeat interval AND the bus subscription on every
 * path — including the one where `closed` was already flipped by a failed write.
 * That branch used to only decrement the counters, leaking a 25 s timer plus a live
 * subscription (holding `visibleSlugs` and `res`) for the process lifetime, and
 * making the bus invoke one dead handler per dropped client on every event.
 */
describe("GET /api/activity-stream/live — teardown releases resources", () => {
  let controller: ActivityStreamController;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    controller = new ActivityStreamController();
    activityBus.__clearBuffer();
    mockResolvePrincipalOrgId.mockResolvedValue(ORG_A);
    mockListAgentWorkspaceSlugs.mockResolvedValue(new Map([["uuid-agent-a", "ws-1"]]));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("releases the interval and the subscription when a failed write already closed the stream", async () => {
    const listenersBefore = activityBus.listenerCount();
    const { res, written } = makeRes();
    const { req, handlers } = makeReq();
    await controller.live(req, res, callerOfOrgA, undefined);

    expect(activityBus.listenerCount()).toBe(listenersBefore + 1);
    // The heartbeat and the lifetime bound.
    expect(vi.getTimerCount()).toBe(2);

    // A broken socket: the next write throws inside flush(), which flips `closed`.
    vi.mocked(res.write).mockImplementation(() => {
      throw new Error("EPIPE");
    });
    activityBus.emitEvent(eventFor("agent-a"));
    expect(dataEvents(written)).toHaveLength(0);

    // Express then fires `close` — the path that used to return early.
    handlers.close?.();

    expect(activityBus.listenerCount()).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is idempotent when both close and error fire", async () => {
    const listenersBefore = activityBus.listenerCount();
    const { res } = makeRes();
    const { req, handlers } = makeReq();
    await controller.live(req, res, callerOfOrgA, undefined);

    handlers.close?.();
    handlers.error?.();

    expect(activityBus.listenerCount()).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(0);
    // `res.end()` only on the first (still-open) teardown.
    expect(res.end).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/activity-stream/live — a client that stops reading", () => {
  let controller: ActivityStreamController;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    controller = new ActivityStreamController();
    activityBus.__clearBuffer();
    mockResolvePrincipalOrgId.mockResolvedValue(ORG_A);
    mockListAgentWorkspaceSlugs.mockResolvedValue(new Map([["uuid-agent-a", "ws-1"]]));
  });

  afterEach(() => {
    closeActivityStreams();
    vi.useRealTimers();
  });

  /** A socket whose kernel buffer is full: `write()` answers false until `drain`. */
  async function connectStalled() {
    const { res, written } = makeRes();
    const drainHandlers: Array<() => void> = [];
    let full = false;
    vi.mocked(res.write).mockImplementation(((chunk: string) => {
      written.push(chunk);
      return !full;
    }) as never);
    (res as unknown as { once: unknown }).once = vi.fn((event: string, fn: () => void) => {
      if (event === "drain") drainHandlers.push(fn);
    });
    const { req } = makeReq();
    await controller.live(req, res, callerOfOrgA, undefined);
    return {
      res,
      written,
      stall: () => { full = true; },
      drain: () => { full = false; for (const fn of drainHandlers.splice(0)) fn(); },
    };
  }

  it("stops writing once the socket says its buffer is full, and resumes on drain", async () => {
    const client = await connectStalled();
    client.stall();
    activityBus.emitEvent(eventFor("agent-a")); // this write answers false
    activityBus.emitEvent(eventFor("agent-a"));
    activityBus.emitEvent(eventFor("agent-a"));
    expect(dataEvents(client.written)).toHaveLength(1);

    client.drain();
    expect(dataEvents(client.written)).toHaveLength(3);
    expect(client.res.end).not.toHaveBeenCalled();
  });

  it("ends the stream once the frames waiting for a stalled client pass the cap", async () => {
    const client = await connectStalled();
    client.stall();
    for (let i = 0; i < 202; i++) activityBus.emitEvent(eventFor("agent-a"));

    expect(dataEvents(client.written)).toHaveLength(1);
    // A write still waits on the blocked socket, so ending it would never finish.
    expect(client.res.destroy).toHaveBeenCalled();
    expect(client.res.end).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends the stream after its maximum lifetime, so the client reconnects and is authorized again", async () => {
    const listenersBefore = activityBus.listenerCount();
    const { res } = makeRes();
    const { req } = makeReq();
    await controller.live(req, res, callerOfOrgA, undefined);

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(res.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(res.end).toHaveBeenCalled();
    expect(activityBus.listenerCount()).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("closeActivityStreams — shutdown ends every open stream", () => {
  let controller: ActivityStreamController;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    controller = new ActivityStreamController();
    activityBus.__clearBuffer();
    mockResolvePrincipalOrgId.mockResolvedValue(ORG_A);
    mockListAgentWorkspaceSlugs.mockResolvedValue(new Map([["uuid-agent-a", "ws-1"]]));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends each open response and releases its timer and subscription", async () => {
    const listenersBefore = activityBus.listenerCount();
    const first = makeRes();
    const second = makeRes();
    await controller.live(makeReq().req, first.res, callerOfOrgA, undefined);
    await controller.live(makeReq().req, second.res, callerOfOrgA, undefined);

    expect(closeActivityStreams()).toBe(2);

    expect(first.res.end).toHaveBeenCalledTimes(1);
    expect(second.res.end).toHaveBeenCalledTimes(1);
    expect(activityBus.listenerCount()).toBe(listenersBefore);
    expect(vi.getTimerCount()).toBe(0);
    activityBus.emitEvent(eventFor("agent-a"));
    expect(dataEvents(first.written)).toHaveLength(0);
  });

  it("does not count or end a stream the client already closed", async () => {
    const { res } = makeRes();
    const { req, handlers } = makeReq();
    await controller.live(req, res, callerOfOrgA, undefined);
    handlers.close?.();

    expect(closeActivityStreams()).toBe(0);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it("frees the connection slots, so the per-user cap admits the caller again", async () => {
    for (let i = 0; i < 5; i++) await controller.live(makeReq().req, makeRes().res, callerOfOrgA, undefined);
    const rejected = makeRes();
    await controller.live(makeReq().req, rejected.res, callerOfOrgA, undefined);
    expect(rejected.res.status).toHaveBeenCalledWith(503);

    closeActivityStreams();

    const admitted = makeRes();
    await controller.live(makeReq().req, admitted.res, callerOfOrgA, undefined);
    expect(admitted.res.status).not.toHaveBeenCalled();
    closeActivityStreams();
  });
});

describe("GET /api/activity-stream/conversation — one conversation, live", () => {
  const CONVERSATION = "agent-a:whatsapp:39333";
  let controller: ActivityStreamController;
  const openConnections: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new ActivityStreamController();
    activityBus.__clearBuffer();
    mockFindInstanceBySlug.mockImplementation(async (slug: string) => ({ id: `uuid-${slug}`, slug }));
    mockGetConversation.mockResolvedValue({ slug: "agent-a", agentId: "uuid-agent-a" });
  });

  afterEach(() => {
    for (const close of openConnections.splice(0)) close();
  });

  async function connect(conversationId: string | undefined, instanceId: string | undefined) {
    const { res, written } = makeRes();
    const { req, handlers } = makeReq();
    await controller.conversation(req, res, callerOfOrgA, conversationId, instanceId);
    openConnections.push(() => handlers.close?.());
    return { res, written };
  }

  function eventIn(conversationId: string): FeedEvent {
    return { ...eventFor("agent-a"), id: `evt-${conversationId}`, conversationId };
  }

  it("forwards only the events of the requested conversation", async () => {
    const { written } = await connect(CONVERSATION, "agent-a");

    activityBus.emitEvent(eventIn("agent-a:whatsapp:other"));
    activityBus.emitEvent(eventIn(CONVERSATION));

    expect(dataEvents(written)).toHaveLength(1);
    expect(dataEvents(written)[0]).toContain(CONVERSATION);
  });

  it("sends a persisted signal after a stored write to the conversation, and only to it", async () => {
    const { written } = await connect(CONVERSATION, "agent-a");

    notifyConversationChanged("agent-a:whatsapp:other");
    notifyConversationChanged(CONVERSATION);
    await settle();

    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(1);
  });

  it("follows the agent the tenant-checked read returned, not the one its slug names a moment later", async () => {
    // The slug passed to an agent of another organization right after the read.
    mockFindInstanceBySlug.mockResolvedValue({ id: "uuid-of-the-new-owner", slug: "agent-a" });
    const { written } = await connect(CONVERSATION, "agent-a");

    activityBus.emitEvent({ ...eventIn(CONVERSATION), id: "evt-new-owner", instance: { id: "uuid-of-the-new-owner", slug: "agent-a", name: "x" } } as FeedEvent);
    activityBus.emitEvent(eventIn(CONVERSATION));

    expect(dataEvents(written)).toHaveLength(1);
    expect(dataEvents(written)[0]).toContain("uuid-agent-a");
  });

  it("ends the stream instead of sending persisted once the slug belongs to another agent", async () => {
    const { res, written } = await connect(CONVERSATION, "agent-a");
    mockFindInstanceBySlug.mockResolvedValue({ id: "uuid-of-the-new-owner", slug: "agent-a" });

    notifyConversationChanged(CONVERSATION);
    await settle();

    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(0);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it("ends the stream when the agent no longer exists", async () => {
    const { res, written } = await connect(CONVERSATION, "agent-a");
    mockFindInstanceBySlug.mockResolvedValue(undefined);

    notifyConversationChanged(CONVERSATION);
    await settle();

    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(0);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it("runs one ownership check at a time and answers signals that arrive meanwhile with one more", async () => {
    const { written } = await connect(CONVERSATION, "agent-a");
    let release!: (v: { id: string }) => void;
    mockFindInstanceBySlug.mockClear();
    mockFindInstanceBySlug.mockImplementationOnce(() => new Promise((r) => (release = r)));

    notifyConversationChanged(CONVERSATION);
    notifyConversationChanged(CONVERSATION);
    notifyConversationChanged(CONVERSATION);
    expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(1);
    release({ id: "uuid-agent-a" });
    await settle();

    expect(mockFindInstanceBySlug).toHaveBeenCalledTimes(2);
    expect(written.filter((w) => w.startsWith("event: persisted"))).toHaveLength(2);
  });

  it("answers 404 without opening a stream for a conversation outside the caller's organization", async () => {
    mockGetConversation.mockResolvedValue(null);
    const { res, written } = await connect(CONVERSATION, "agent-a");

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(mockGetConversation).toHaveBeenCalledWith(CONVERSATION, { kind: "org", orgId: ORG_A });

    activityBus.emitEvent(eventIn(CONVERSATION));
    expect(dataEvents(written)).toHaveLength(0);
  });

  it("answers 404 when the conversation belongs to a different agent than the one named", async () => {
    const { res } = await connect(CONVERSATION, "agent-a2");

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("answers 400 when the conversation or the agent is missing", async () => {
    const { res } = await connect(CONVERSATION, undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockGetConversation).not.toHaveBeenCalled();
  });
});
