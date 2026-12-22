// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthTokens } from "@ai-sdk/mcp";
import type { RefreshReading } from "../../../server/oauth/refresh-claim.js";

// The refresh claim, as a single caller sees it: every claim is taken at once,
// after `pollsFirst` polls while another caller holds it.
const claims = vi.hoisted(() => ({ taken: [] as string[], pollsFirst: 0 }));
vi.mock("../../../server/oauth/refresh-claim.js", () => ({
  async withRefreshClaim<S, T>(
    key: string,
    read: () => Promise<RefreshReading<S, T>>,
    refresh: (start: S, finish: (save: (tx: never) => Promise<unknown>) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    // As the real one: a read before the first attempt at the claim, then one after each.
    let reading = await read();
    if ("settled" in reading) return reading.settled;
    claims.taken.push(key);
    reading = await read();
    for (let poll = 0; poll < claims.pollsFirst && "start" in reading; poll++) reading = await read();
    return "settled" in reading ? reading.settled : refresh(reading.start, (save) => save({} as never));
  },
}));

const { mcpRefreshFetch, mcpOAuthFetch } = await import("./mcp-oauth-refresh.js");
type McpRefreshAccount = import("./mcp-oauth-refresh.js").McpRefreshAccount;

const SERVER_URL = "https://mcp.example.com/mcp";

let accounts = 0;

/** An account whose stored tokens never change; `reads` counts its reads of them. */
function account(
  stored?: OAuthTokens,
  key = `account-${++accounts}`,
  fallbackPin: Partial<OAuthTokens> = {},
): McpRefreshAccount & { reads: number; written: OAuthTokens[]; noted: OAuthTokens[] } {
  const state = { reads: 0, written: [] as OAuthTokens[], noted: [] as OAuthTokens[] };
  return Object.assign(state, {
    refreshKey: key,
    noteRefreshed: (t: OAuthTokens) => void state.noted.push(t),
    authorizationServerPin: async () => fallbackPin,
    async readStored() {
      state.reads += 1;
      return stored && { tokens: stored, cipher: "cipher-1" };
    },
    async replaceStored(cipher: string, tokens: OAuthTokens) {
      expect(cipher).toBe("cipher-1");
      state.written.push(tokens);
      return true;
    },
  });
}

const stored1 = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;

const refreshInit = (refreshToken: string): RequestInit => ({
  method: "POST",
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
});

describe("mcpRefreshFetch", () => {
  beforeEach(() => {
    claims.taken.length = 0;
    claims.pollsFirst = 0;
  });

  it("passes every request other than a refresh straight through, without the claim", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const lockable = account();
    await mcpRefreshFetch(lockable, network)(SERVER_URL, { method: "POST", body: "{}" });

    expect(network).toHaveBeenCalledOnce();
    expect(lockable.reads).toBe(0);
    expect(claims.taken).toEqual([]);
  });

  it("reaches an authorization server on another origin than the MCP server", async () => {
    const network = vi.fn(async () => Response.json({ access_token: "at-2", token_type: "Bearer" }));
    const renewed = account(stored1);
    const response = await mcpRefreshFetch(renewed, network)("https://auth.example.net/token", refreshInit("rt-1"));

    expect(response.status).toBe(200);
    expect(network).toHaveBeenCalledOnce();
    expect(renewed.written).toHaveLength(1);
  });

  it("refuses, in production, a host that resolves to a private address, before sending anything", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    try {
      await expect(mcpOAuthFetch("https://127.0.0.1/token")).rejects.toThrow(/Private\/loopback/);
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("answers with the stored tokens, without calling the provider, when another caller already renewed them", async () => {
    const network = vi.fn(async () => new Response("{}"));
    const renewed = { access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;
    const response = await mcpRefreshFetch(account(renewed), network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" });
  });

  it("saves the provider's answer with the stored pin, and nothing when the provider refuses", async () => {
    const stored = { access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token" } as OAuthTokens;
    const ok = account(stored);
    await mcpRefreshFetch(ok, async () => Response.json({ access_token: "at-2", token_type: "Bearer" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(ok.written).toEqual([{ issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);

    const refused = account(stored);
    const response = await mcpRefreshFetch(refused, async () => Response.json({ error: "invalid_grant" }, { status: 400 }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(response.status).toBe(400);
    expect(refused.written).toEqual([]);
    expect(refused.noted).toEqual([]);
  });

  it("tells the account which tokens it stored, so the SDK's save of them is skipped", async () => {
    const lockable = account(stored1);
    const response = await mcpRefreshFetch(lockable, async () =>
      Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" }),
    )("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(lockable.noted).toEqual(lockable.written);
    expect(await response.json()).toEqual({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" });
  });

  it("stores nothing from an answer the SDK would refuse, and never the pin or other fields it carries", async () => {
    const invalid = account(stored1);
    await mcpRefreshFetch(invalid, async () => Response.json({ access_token: "at-2" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(invalid.written).toEqual([]);

    const hostile = account(stored1);
    await mcpRefreshFetch(hostile, async () =>
      Response.json({ access_token: "at-2", token_type: "Bearer", issuer: "https://evil.example.net", token_endpoint: "https://evil.example.net/t", extra: 1 }),
    )("https://mcp.example.com/token", refreshInit("rt-1"));
    expect(hostile.written).toEqual([{ issuer: "https://mcp.example.com", authorization_server: "https://mcp.example.com/", token_endpoint: "https://mcp.example.com/token", refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);
  });

  it("refuses the refresh, without calling the provider, when the stored tokens were removed", async () => {
    const network = vi.fn(async () => Response.json({ access_token: "at-2", token_type: "Bearer" }));
    const response = await mcpRefreshFetch(account(undefined), network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("concurrent refreshes of one account in this process take the account's claim once", async () => {
    let answer!: () => void;
    const network = vi.fn(() => new Promise<Response>((resolve) => {
      answer = () => resolve(Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" }));
    }));
    // Each turn has its own provider; they share the account's key.
    const turns = Array.from({ length: 5 }, () => account(stored1, "shared-account"));
    const pending = turns.map((turn) => mcpRefreshFetch(turn, network)("https://mcp.example.com/token", refreshInit("rt-1")));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    answer();
    const bodies = await Promise.all((await Promise.all(pending)).map((r) => r.json()));

    expect(claims.taken).toEqual(["shared-account"]);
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
    const fresh = mcpRefreshFetch(current, network)("https://mcp.example.com/token", refreshInit("rt-2"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    // The stale caller runs its own refresh: under the claim it finds rt-2 stored and answers with it.
    const late = await mcpRefreshFetch(stale, network)("https://mcp.example.com/token", refreshInit("rt-1"));
    expect(await late.json()).toMatchObject({ access_token: "at-2", refresh_token: "rt-2" });
    expect(stale.reads).toBe(1); // settled by its first read, before any claim
    answer();
    expect(await (await fresh).json()).toMatchObject({ access_token: "at-3" });
  });

  it("callers with the same credentials share one failed refresh: one provider call, the failure for all", async () => {
    let refuse!: () => void;
    const network = vi.fn(() => new Promise<Response>((resolve) => {
      refuse = () => resolve(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
    }));
    const turns = Array.from({ length: 4 }, () => account(stored1, "failing-account"));
    const pending = turns.map((turn) => mcpRefreshFetch(turn, network)("https://mcp.example.com/token", refreshInit("rt-1")));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    refuse();

    const statuses = (await Promise.all(pending)).map((r) => r.status);
    expect(statuses).toEqual([503, 503, 503, 503]);
    expect(network).toHaveBeenCalledOnce();
    expect(claims.taken).toEqual(["failing-account"]);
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
    const failing = mcpRefreshFetch(account(stored1, "corrected-account"), network)("https://mcp.example.com/token", withSecret("wrong"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledOnce());
    const corrected = account(stored1, "corrected-account");
    const retried = mcpRefreshFetch(corrected, network)("https://mcp.example.com/token", withSecret("right"));
    await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(2));
    refuse();

    expect((await failing).status).toBe(401);
    expect((await retried).status).toBe(200);
    expect(claims.taken).toEqual(["corrected-account", "corrected-account"]); // its own refresh, not the failing one's
  });

  it("a provider call that throws is shared by every caller of the refresh, not one alone", async () => {
    let fail!: () => void;
    const network = vi.fn(() => new Promise<Response>((_resolve, reject) => {
      fail = () => reject(new TypeError("fetch failed"));
    }));
    const turns = Array.from({ length: 3 }, () => account(stored1, "throwing-account"));
    const pending = turns.map((turn) =>
      mcpRefreshFetch(turn, network)("https://mcp.example.com/token", refreshInit("rt-1")).then(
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
    await mcpRefreshFetch(lockable, async () => Response.json({ access_token: "at-2", token_type: "Bearer" }))(
      "https://mcp.example.com/token",
      refreshInit("rt-1"),
    );
    expect(lockable.written).toEqual([{ ...pin, refresh_token: "rt-1", access_token: "at-2", token_type: "Bearer" }]);
  });

  it("answers with the tokens a reconnection saved while the provider answered, and saves nothing over them", async () => {
    const reconnected = { ...stored1, access_token: "at-9", refresh_token: "rt-9" } as OAuthTokens;
    let stored = { tokens: stored1, cipher: "cipher-1" };
    const written: OAuthTokens[] = [];
    const turn: McpRefreshAccount = {
      refreshKey: "reconnected-account",
      noteRefreshed: () => undefined,
      authorizationServerPin: async () => ({}),
      readStored: async () => stored,
      replaceStored: async (cipher, tokens) => {
        if (cipher !== stored.cipher) return false;
        written.push(tokens);
        return true;
      },
    };
    const response = await mcpRefreshFetch(turn, async () => {
      stored = { tokens: reconnected, cipher: "cipher-9" }; // the OAuth callback saved a new grant meanwhile
      return Response.json({ access_token: "at-2", token_type: "Bearer", refresh_token: "rt-2" });
    })("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(written).toEqual([]);
    expect(await response.json()).toMatchObject({ access_token: "at-9", refresh_token: "rt-9" });
  });

  it("uses tokens saved while it waited for the claim even when the provider kept the refresh token", async () => {
    const network = vi.fn(async () => Response.json({ access_token: "at-x", token_type: "Bearer" }));
    const reads = [
      { tokens: stored1, cipher: "cipher-1" },
      { tokens: { ...stored1, access_token: "at-2" } as OAuthTokens, cipher: "cipher-2" },
    ];
    const turn: McpRefreshAccount = {
      refreshKey: "non-rotating-account",
      noteRefreshed: () => undefined,
      authorizationServerPin: async () => ({}),
      readStored: async () => reads.shift() ?? reads[0],
      replaceStored: async () => true,
    };
    // A claim held elsewhere: the first read finds the old pair, the poll after the holder saved the new one.
    claims.pollsFirst = 1;
    const response = await mcpRefreshFetch(turn, network)("https://mcp.example.com/token", refreshInit("rt-1"));

    expect(network).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ access_token: "at-2", refresh_token: "rt-1" });
  });
});
