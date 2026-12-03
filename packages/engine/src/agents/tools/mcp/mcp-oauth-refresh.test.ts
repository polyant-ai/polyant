// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import type { OAuthTokens } from "@ai-sdk/mcp";
import { mcpRefreshFetch, type LockedMcpTokens, type McpRefreshLockable } from "./mcp-oauth-refresh.js";

const SERVER_URL = "https://mcp.example.com/mcp";

let accounts = 0;

function account(
  stored?: OAuthTokens,
  key = `account-${++accounts}`,
  fallbackPin: Partial<OAuthTokens> = {},
): McpRefreshLockable & { locked: number; written: OAuthTokens[]; noted: OAuthTokens[] } {
  const state = { locked: 0, written: [] as OAuthTokens[], noted: [] as OAuthTokens[] };
  return Object.assign(state, {
    refreshKey: key,
    noteRefreshed: (t: OAuthTokens) => void state.noted.push(t),
    authorizationServerPin: async () => fallbackPin,
    async withRefreshLock<T>(work: (tokens: LockedMcpTokens) => Promise<T>): Promise<T> {
      state.locked += 1;
      return work({ read: async () => stored, write: async (t) => (state.written.push(t), true) });
    },
  });
}

const stored1 = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;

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
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;
    const ok = account(stored);
    await mcpRefreshFetch(ok, SERVER_URL, async () => Response.json({ access_token: "at-2", token_type: "Bearer" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(ok.written).toEqual([{ issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);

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
    expect(hostile.written).toEqual([{ issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);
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

  it("a caller holding an older refresh token does not get the answer of a refresh of a newer one", async () => {
    let answer!: () => void;
    const network = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const sent = new URLSearchParams(String(init?.body)).get("refresh_token");
      if (sent === "rt-2") {
        await new Promise<void>((resolve) => { answer = resolve; });
        return Response.json({ access_token: "at-3", token_type: "Bearer", refresh_token: "rt-3" });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    });
    const stored2 = { ...stored1, access_token: "at-2", refresh_token: "rt-2" } as OAuthTokens;
    const current = account(stored2, "rotating-account");
    const stale = account(stored2, "rotating-account");
    const fresh = mcpRefreshFetch(current, SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-2"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    // The stale caller runs its own refresh: under the lock it finds rt-2 stored and answers with it.
    const late = await mcpRefreshFetch(stale, SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1"));
    expect(await late.json()).toMatchObject({ access_token: "at-2", refresh_token: "rt-2" });
    expect(stale.locked).toBe(1);
    answer();
    expect(await (await fresh).json()).toMatchObject({ access_token: "at-3" });
  });

  it("callers with the same credentials share one failed refresh: one provider call, the failure for all", async () => {
    let refuse!: () => void;
    const network = vi.fn(() => new Promise<Response>((resolve) => {
      refuse = () => resolve(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
    }));
    const turns = Array.from({ length: 4 }, () => account(stored1, "failing-account"));
    const pending = turns.map((turn) => mcpRefreshFetch(turn, SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1")));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    refuse();

    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([503, 503, 503, 503]);
    expect(network).toHaveBeenCalledOnce();
    expect(turns.reduce((sum, turn) => sum + turn.locked, 0)).toBe(1);
  });

  it("a caller with corrected client credentials does not join a failing refresh", async () => {
    let refuse!: () => void;
    const network = vi
      .fn<(input: unknown, init?: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(() => new Promise((resolve) => {
        refuse = () => resolve(Response.json({ error: "invalid_client" }, { status: 401 }));
      }))
      .mockResolvedValueOnce(Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" }));
    const withSecret = (secret: string): RequestInit => ({
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt-1", client_id: "cid", client_secret: secret }),
    });
    const failing = mcpRefreshFetch(account(stored1, "corrected-account"), SERVER_URL, network)("https://mcp.example.com/token", withSecret("wrong"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    const corrected = account(stored1, "corrected-account");
    const retried = mcpRefreshFetch(corrected, SERVER_URL, network)("https://mcp.example.com/token", withSecret("right"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(2));
    refuse();

    expect((await failing).status).toBe(401);
    expect((await retried).status).toBe(200);
    expect(corrected.locked).toBe(1);
  });

  it("a provider call that throws is shared by every caller of the refresh, not one alone", async () => {
    let fail!: () => void;
    const network = vi.fn(() => new Promise<Response>((_resolve, reject) => {
      fail = () => reject(new TypeError("fetch failed"));
    }));
    const turns = Array.from({ length: 3 }, () => account(stored1, "throwing-account"));
    const pending = turns.map((turn) =>
      mcpRefreshFetch(turn, SERVER_URL, network)("https://mcp.example.com/token", refreshInit("rt-1")).then(
        () => "answered",
        (err: unknown) => (err as Error).message,
      ),
    );
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    fail();

    expect(await Promise.all(pending)).toEqual(["fetch failed", "fetch failed", "fetch failed"]);
    expect(network).toHaveBeenCalledOnce();
  });

  it("pins refreshed tokens stored without a pin to the authorization server the SDK checked", async () => {
    const legacy = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1" } as OAuthTokens;
    const pin = { issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token" };
    const lockable = account(legacy, undefined, pin);
    await mcpRefreshFetch(lockable, SERVER_URL, async () => Response.json({ access_token: "at-2", token_type: "Bearer" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(lockable.written).toEqual([{ ...pin, refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);
  });
});
