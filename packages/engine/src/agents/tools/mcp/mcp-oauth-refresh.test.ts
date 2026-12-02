// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import type { OAuthTokens } from "@ai-sdk/mcp";
import { mcpRefreshFetch, type LockedMcpTokens, type McpRefreshLockable } from "./mcp-oauth-refresh.js";

const SERVER_URL = "https://mcp.example.com/mcp";

let accounts = 0;

function account(
  stored?: OAuthTokens,
  key = `account-${++accounts}`,
): McpRefreshLockable & { locked: number; written: OAuthTokens[]; noted: OAuthTokens[] } {
  const state = { locked: 0, written: [] as OAuthTokens[], noted: [] as OAuthTokens[] };
  return Object.assign(state, {
    refreshKey: key,
    noteRefreshed: (t: OAuthTokens) => void state.noted.push(t),
    async withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T> {
      state.locked += 1;
      return work({ read: async () => stored, write: async (t) => (state.written.push(t), true) });
    },
  });
}

const stored1 = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com" } as OAuthTokens;

const refreshInit = (refreshToken: string): RequestInit => ({
  method: "POST",
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
});

describe("mcpRefreshFetch", () => {
  it("passes every request other than a refresh straight through, without the lock", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const lockable = account();
    await mcpRefreshFetch(lockable, SERVER_URL, network)(SERVER_URL, { method: "POST", body: "{}" });

    expect(network).toHaveBeenCalledOnce();
    expect(lockable.locked).toBe(0);
  });

  it("refuses an origin other than the MCP server's, as the SDK does without a custom fetch", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const fetchFn = mcpRefreshFetch(account(), SERVER_URL, network);

    await expect(fetchFn("https://elsewhere.example.net/token", refreshInit("rt-1"))).rejects.toThrow(/refused/);
    expect(network).not.toHaveBeenCalled();
  });

  it("answers with the stored tokens, without calling the provider, when another caller already renewed them", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const renewed = { access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;
    const response = await mcpRefreshFetch(account(renewed), SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" });
  });

  it("saves the provider's answer with the stored pin, and nothing when the provider refuses", async () => {
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com" } as OAuthTokens;
    const ok = account(stored);
    await mcpRefreshFetch(ok, SERVER_URL, async () => Response.json({ access_token: "at-2", token_type: "Bearer" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(ok.written).toEqual([{ issuer: "https://mcp.example.com", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);

    const refused = account(stored);
    const response = await mcpRefreshFetch(refused, SERVER_URL, async () => Response.json({ error: "invalid_grant" }, { status: 400 }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(response.status).toBe(400);
    expect(refused.written).toEqual([]);
    expect(refused.noted).toEqual([]);
  });

  it("tells the account which tokens it stored, so the SDK's save of them is skipped", async () => {
    const lockable = account(stored1);
    const response = await mcpRefreshFetch(lockable, SERVER_URL, async () =>
      Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" }),
    )("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(lockable.noted).toEqual(lockable.written);
    expect(await response.json()).toEqual({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" });
  });

  it("stores nothing from an answer the SDK would refuse, and never the pin or other fields it carries", async () => {
    const invalid = account(stored1);
    await mcpRefreshFetch(invalid, SERVER_URL, async () => Response.json({ access_token: "at-2" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(invalid.written).toEqual([]);

    const hostile = account(stored1);
    await mcpRefreshFetch(hostile, SERVER_URL, async () =>
      Response.json({ access_token: "at-2", token_type: "Bearer", issuer: "https://evil.example.net", token_endpoint: "https://evil.example.net/t", extra: 1 }),
    )("https://mcp.example.com/token", refreshInit("rt-1"));
    expect(hostile.written).toEqual([{ issuer: "https://mcp.example.com", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);
  });

  it("refuses the refresh, without calling the provider, when the stored tokens were removed", async () => {
    const network = vi.fn(async () => Response.json({ access_token: "at-2", token_type: "Bearer" }));
    const response = await mcpRefreshFetch(account(undefined), SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("concurrent refreshes of one account in this process take the database lock once", async () => {
    let answer!: () => void;
    const network = vi.fn(() => new Promise<Response>((resolve) => {
      answer = () => resolve(Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" }));
    }));
    // Each turn has its own provider; they share the account's key.
    const turns = Array.from({ length: 5 }, () => account(stored1, "shared-account"));
    const pending = turns.map((turn) => mcpRefreshFetch(turn, SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1")));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    answer();
    const bodies = await Promise.all((await Promise.all(pending)).map((r) => r.json()));

    expect(turns.reduce((sum, turn) => sum + turn.locked, 0)).toBe(1);
    expect(bodies.every((b) => (b as OAuthTokens).access_token === "at-2")).toBe(true);
    // Every turn skips the SDK's save of the tokens the one refresh stored.
    expect(turns.every((turn) => turn.noted.length === 1)).toBe(true);
  });
});
