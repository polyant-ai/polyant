// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The answers below are the ones LangSmith gave on 2026-12-23 to one key of each
 * kind, all of an organization in the EU region.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupLangSmithKey } from "./langsmith-key.js";

const EU = "https://eu.api.smith.langchain.com";
const WS = { id: "05d1d6ad-f36f-4dbc-bd56-6ffb78cebecc", name: "Workspace 1" };

interface Call { origin: string; path: string; cursor: string | null; workspace: string | null }
type Reply = { status: number; body?: unknown } | Error;

const calls: Call[] = [];
let reply: (call: Call) => Reply;

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const call = {
      origin: url.origin,
      path: url.pathname,
      cursor: url.searchParams.get("cursor"),
      workspace: new Headers(init.headers).get("x-tenant-id"),
    };
    calls.push(call);
    const answer = reply(call);
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
  });
});
afterEach(() => vi.unstubAllGlobals());

const page = (items: { id: string; name: string; deleted?: boolean }[], next: string | null = null): Reply => ({
  status: 200,
  body: { items: items.map((w) => ({ id: w.id, display_name: w.name, is_deleted: w.deleted ?? false })), next_cursor: next },
});
const FORBIDDEN: Reply = { status: 403 };
const EMPTY_BATCH: Reply = { status: 422 };
const inEu = (answer: (call: Call) => Reply) => (call: Call) => (call.origin === EU ? answer(call) : FORBIDDEN);

describe("lookupLangSmithKey", () => {
  it("finds the region and the workspace of a key tied to one workspace", async () => {
    reply = inEu((c) => (c.path === "/runs/batch" ? EMPTY_BATCH : page([WS])));
    expect(await lookupLangSmithKey("k")).toEqual({ status: "found", region: "eu", workspaces: [WS], canTrace: true });
  });

  it("says an organization key cannot trace until the workspace is named", async () => {
    reply = inEu((c) => (c.path === "/runs/batch" ? (c.workspace === WS.id ? EMPTY_BATCH : FORBIDDEN) : page([WS])));
    expect(await lookupLangSmithKey("k")).toMatchObject({ status: "found", region: "eu", workspaces: [WS], canTrace: false });
    expect(await lookupLangSmithKey("k", WS.id)).toMatchObject({ status: "found", canTrace: true });
  });

  it("finds the region of a tracing-only key, which may not list workspaces", async () => {
    reply = inEu((c) => (c.path === "/runs/batch" ? EMPTY_BATCH : FORBIDDEN));
    expect(await lookupLangSmithKey("k")).toEqual({ status: "found", region: "eu", workspaces: [], canTrace: true });
  });

  it("reads every page of workspaces and leaves out the deleted ones", async () => {
    const second = { id: "7d3c1f0a-5b1e-4c55-9a53-0c1f6f1e2b3d", name: "Second" };
    reply = inEu((c) => {
      if (c.path === "/runs/batch") return FORBIDDEN;
      return c.cursor === "p2" ? page([second]) : page([WS, { id: "x", name: "Old", deleted: true }], "p2");
    });
    expect(await lookupLangSmithKey("k")).toMatchObject({ workspaces: [WS, second] });
  });

  it("calls a key rejected only when every region refused it", async () => {
    reply = () => FORBIDDEN;
    expect(await lookupLangSmithKey("k")).toEqual({ status: "rejected" });

    reply = (c) => (c.origin === EU ? new Error("connect ETIMEDOUT") : FORBIDDEN);
    expect(await lookupLangSmithKey("k")).toEqual({ status: "unreachable" });
    reply = (c) => (c.origin === EU ? { status: 503 } : FORBIDDEN);
    expect(await lookupLangSmithKey("k")).toEqual({ status: "unreachable" });
  });

  it("does not read a half answer of the key's own region as a refusal", async () => {
    reply = inEu((c) => (c.path === "/runs/batch" ? { status: 500 } : page([WS])));
    expect(await lookupLangSmithKey("k")).toEqual({ status: "unreachable" });
  });

  it("still finds the region while another one is down", async () => {
    reply = (c) => (c.origin === EU ? (c.path === "/runs/batch" ? EMPTY_BATCH : page([WS])) : new Error("down"));
    expect(await lookupLangSmithKey("k")).toMatchObject({ status: "found", region: "eu" });
  });
});
