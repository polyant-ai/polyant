// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import type { OAuthTokens } from "@ai-sdk/mcp";
import { mcpRefreshFetch, type LockedMcpTokens, type McpRefreshLockable } from "./mcp-oauth-refresh.js";

const SERVER_URL = "https://mcp.example.com/mcp";

function account(stored?: OAuthTokens, seen?: OAuthTokens): McpRefreshLockable & { locked: number; written: OAuthTokens[] } {
  const state = { locked: 0, written: [] as OAuthTokens[] };
  return Object.assign(state, {
    tokensSeenBySdk: () => seen,
    async withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T> {
      state.locked += 1;
      return work({ read: async () => stored, write: async (t) => void state.written.push(t) });
    },
  });
}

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
  });

  it("treats only localhost and literal loopback addresses as loopback", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const local = mcpRefreshFetch(account(), "http://127.0.0.1:3000/mcp", network);

    await expect(local("http://localhost:4000/token", { method: "GET" })).resolves.toBeInstanceOf(Response);
    await expect(local("http://127.evil.example/token", { method: "GET" })).rejects.toThrow(/refused/);
  });

  it("saves nothing when the provider's answer is not a token response the SDK accepts", async () => {
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" } as OAuthTokens;
    const lockable = account(stored);
    await mcpRefreshFetch(lockable, SERVER_URL, async () => Response.json({ access_token: "at-2" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );

    expect(lockable.written).toEqual([]);
  });

  it("keeps the stored authorization-server pin whatever the response says", async () => {
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;
    const lockable = account(stored);
    await mcpRefreshFetch(lockable, SERVER_URL, async () =>
      Response.json({ access_token: "at-2", token_type: "Bearer", token_endpoint: "https://evil.example/token", issuer: "https://evil.example" }),
    )("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(lockable.written).toEqual([{ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-1", token_endpoint: "https://mcp.example.com/token" }]);
  });

  it("reuses an access token renewed meanwhile even when the refresh token did not rotate", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const renewed = { access_token: "at-2", token_type: "Bearer", refresh_token: "rt-1" } as OAuthTokens;
    const seenBefore = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" } as OAuthTokens;

    const response = await mcpRefreshFetch(account(renewed, seenBefore), SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(((await response.json()) as OAuthTokens).access_token).toBe("at-2");
  });
});
