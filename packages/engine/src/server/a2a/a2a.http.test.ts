// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

/**
 * Integration test that drives REAL HTTP requests through the REAL @a2a-js SDK
 * Express middleware (agentCardHandler / jsonRpcHandler) — NOT a mock. This is
 * the only test that can catch the "SDK router matches only '/'" hang: the
 * controller must rewrite req.url to "/" before delegating, or the SDK router
 * falls through to the controller's no-op `next` and the request never gets a
 * response. The wrapper below turns that fall-through into an immediate 599, so
 * the regression fails on the response itself instead of on a client timer
 * that a busy CI worker can outrun.
 *
 * @nestjs/testing is not a dependency, so instead of Test.createTestingModule we
 * wire the two controller methods into a bare express() app with real req/res
 * (the controller is a thin @Res() bridge — same code path either way).
 *
 * Message/response shapes match the installed @a2a-js/sdk@1.0.0 v1 protobuf JSON
 * form: JSON-RPC method is "SendMessage" (not the legacy "message/send"), a text
 * part is `{ text }`, and the SDK requires the `A2A-Version: 1.0` header.
 */

// The agent card carries the engine's public address, which is a row now; this
// suite has no database, so the shipped bootstrap value stands in for it.
vi.mock("../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ baseUrl: "http://localhost:4000" }),
}));

// The real SDK middlewares, with one change: when their router matches no path
// it calls the `next` it was given, which in the controller is a no-op that
// leaves the response open. Here that call answers 599 at once.
const FELL_THROUGH = 599;
vi.mock("@a2a-js/sdk/server/express", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@a2a-js/sdk/server/express")>();
  type Middleware = (req: express.Request, res: express.Response, next: express.NextFunction) => unknown;
  const answerFallThrough =
    (middleware: Middleware): Middleware =>
    (req, res) =>
      middleware(req, res, () => {
        if (!res.headersSent) res.status(FELL_THROUGH).end();
      });
  return {
    ...sdk,
    agentCardHandler: (...args: Parameters<typeof sdk.agentCardHandler>) =>
      answerFallThrough(sdk.agentCardHandler(...args) as unknown as Middleware),
    jsonRpcHandler: (...args: Parameters<typeof sdk.jsonRpcHandler>) =>
      answerFallThrough(sdk.jsonRpcHandler(...args) as unknown as Middleware),
  };
});

// The task store is a table; this suite has no database. The SDK's in-memory
// store stands in for it, one per agent slug as the real store scopes them.
vi.mock("./postgres-task.store.js", async (importOriginal) => {
  const { InMemoryTaskStore } = await import("@a2a-js/sdk/server");
  const { listTasksRefused, refuseMessageToRunningTask, TASK_LEASE_MS } = await importOriginal<typeof import("./postgres-task.store.js")>();
  return {
    listTasksRefused,
    refuseMessageToRunningTask,
    TASK_LEASE_MS,
    PostgresTaskStore: class {
      private readonly views = new Map<string, InstanceType<typeof InMemoryTaskStore>>();
      viewFor(slug: string) {
        if (!this.views.has(slug)) this.views.set(slug, new InMemoryTaskStore());
        return this.views.get(slug)!;
      }
    },
  };
});

vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(),
}));
vi.mock("../../instances/store.js", () => ({
  findInstanceBySlug: vi.fn(),
}));

import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { findInstanceBySlug } from "../../instances/store.js";
import { A2aController } from "./a2a.controller.js";
import { A2aHandlerRegistry } from "./a2a-handler.registry.js";
import type { StreamMessageHandler } from "../../channels/types.js";

const FAKE_INSTANCE = { id: "u1", slug: "acme", name: "Acme", description: "d", status: "active", authEnabled: false };

const fakeStreamHandler = vi.fn<StreamMessageHandler>();

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const registry = new A2aHandlerRegistry();
  registry.setStreamMessageHandler(fakeStreamHandler);
  const controller = new A2aController(registry);

  const app = express();
  app.get("/a2a/:slug/.well-known/agent-card.json", (req, res, next) => {
    controller.agentCard(req.params.slug, req, res).catch(next);
  });
  app.post("/a2a/:slug/jsonrpc", (req, res, next) => {
    controller.jsonrpc(req.params.slug, req, res).catch(next);
  });
  // Map a thrown NotFoundException (a2a disabled) to its HTTP status.
  app.use((err: { getStatus?: () => number; status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.getStatus?.() ?? err.status ?? 500).json({ error: "handler error" });
  });

  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("A2A HTTP integration (real SDK middleware)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findInstanceBySlug).mockResolvedValue(FAKE_INSTANCE as never);
    // authEnabled:false → the real validateInstanceApiKey is a no-op.
    vi.mocked(resolveInstanceConfig).mockResolvedValue({ a2aEnabled: true, authEnabled: false } as never);
  });

  it("should_serve_the_agent_card_over_a_real_request", async () => {
    const res = await fetch(`${baseUrl}/a2a/acme/.well-known/agent-card.json`);
    expect(res.status).toBe(200);
    const card = (await res.json()) as {
      name: string;
      skills: Array<{ id: string }>;
      supportedInterfaces: Array<{ url: string }>;
    };
    expect(card.name).toBe("Acme");
    expect(card.skills).toHaveLength(1);
    expect(card.skills[0].id).toBe("conversation");
    expect(card.supportedInterfaces[0].url.endsWith("/a2a/acme/jsonrpc")).toBe(true);
  });

  it.each([
    [{ kind: "answered" }, "TASK_STATE_COMPLETED"],
    [{ kind: "refused", reason: "content_filter" }, "TASK_STATE_REJECTED"],
    [{ kind: "failed", reason: "missing_provider_key" }, "TASK_STATE_FAILED"],
  ] as const)("maps %o to %s via SendMessage", async (outcome, state) => {
    fakeStreamHandler.mockResolvedValueOnce({
      textStream: (async function* () { yield "Hello"; })(),
      fullStream: (async function* () { yield { type: "text-delta", text: "Hello" }; })(),
      completed: Promise.resolve({ text: "Hello", outcome }),
    });
    const res = await fetch(`${baseUrl}/a2a/acme/jsonrpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "A2A-Version": "1.0" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "SendMessage",
        params: { message: { messageId: "req-1", role: "ROLE_USER", parts: [{ text: "hi" }] } },
      }),
    });
    expect(res.status).toBe(200);
    const rpc = (await res.json()) as {
      result?: { task?: { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } }; artifacts?: Array<{ parts?: Array<{ text?: string }> }> } };
      error?: unknown;
    };
    expect(rpc.error).toBeUndefined();
    const task = rpc.result?.task;
    expect(task?.status?.state).toBe(state);
    // The reply text lives in the terminal status message and/or the streamed artifact.
    const replyText = [
      ...(task?.status?.message?.parts ?? []),
      ...(task?.artifacts ?? []).flatMap((a) => a.parts ?? []),
    ]
      .map((p) => p.text ?? "")
      .join("");
    expect(replyText).toContain("Hello");
  });

  it("should_refuse_to_list_tasks_as_an_unsupported_operation", async () => {
    const res = await fetch(`${baseUrl}/a2a/acme/jsonrpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "ListTasks", params: {} }),
    });
    const rpc = (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    expect(rpc.result).toBeUndefined();
    // UnsupportedOperationError in the A2A specification.
    expect(rpc.error).toMatchObject({ code: -32004, message: "Listing tasks is not supported." });
  });

  it("should_404_the_card_when_a2a_disabled", async () => {
    vi.mocked(resolveInstanceConfig).mockResolvedValue({ a2aEnabled: false } as never);
    const res = await fetch(`${baseUrl}/a2a/acme/.well-known/agent-card.json`);
    expect(res.status).toBe(404);
  });
});
