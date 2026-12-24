// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";
import { asInstanceUuid, asInstanceSlug } from "../../../instances/identifiers.js";
// Skips are announced through createLogger, not `console.warn`: the lines
// interpolate remote-controlled text, so they go through its sanitizing
// formatter. The logger is replaced by a mock so the tests can assert on it.
const mcpLog = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../../utils/create-logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/create-logger.js")>()),
  createLogger: () => mcpLog,
}));

class FakeUnauthorized extends Error {}
const createMCPClient = vi.fn();
vi.mock("@ai-sdk/mcp", () => ({ createMCPClient, UnauthorizedError: FakeUnauthorized }));
const servers: any[] = [];
vi.mock("../../../instances/mcp-servers.store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../instances/mcp-servers.store.js")>()),
  listEnabledMcpServers: vi.fn(async () => servers),
  getMcpSharedTokens: vi.fn(async () => JSON.stringify({ access_token: "shared-at", token_type: "Bearer" })),
}));
vi.mock("./mcp-oauth-provider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-oauth-provider.js")>()),
  makeMcpOAuthProvider: () => ({ pendingAuthorizeUrl: "https://gh.test/authorize" }),
}));
// The real guard, observed: a turn served by a pooled connection must not resolve the host again.
const urlGuard = vi.hoisted(() => ({ resolved: vi.fn() }));
vi.mock("./mcp-url-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mcp-url-guard.js")>();
  urlGuard.resolved.mockImplementation(actual.assertSafeMcpUrlResolved);
  return { ...actual, assertSafeMcpUrlResolved: urlGuard.resolved };
});
// Keep the real config: registry.ts, imported transitively via this module,
// depends on it for postgres/etc.
vi.mock("../../../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../config.js")>();
  return { ...actual, config: { ...actual.config } };
});

// The connect budget is a platform policy now, and this suite has no database.
// Shrunk so the timeout-path tests below stay fast — not 0, which must stay
// clearly slower than the mocked promises' microtask resolution.
vi.mock("../../../platform/platform-settings.store.js", () => ({
  resolvePlatformSettings: async () => ({ mcpConnectTimeoutMs: 30, baseUrl: "http://localhost:4000" }),
}));

const { buildMcpTools, mcpModelToolName, maxMcpToolNameLength } = await import("./mcp-tools.js");
const { providerConfigs, registerProviderConfig } = await import("../../../ai-gateway/model-catalog.js");
const { closeMcpClientPool, mcpPoolSize } = await import("./mcp-client-pool.js");
const IID = asInstanceUuid("iid");
const SLUG = asInstanceSlug("my-instance");
const okClient = (execute: () => Promise<unknown> = async () => "ok") => ({
  tools: async () => ({ create_issue: { description: "d", inputSchema: {}, execute } }),
  close: vi.fn().mockResolvedValue(undefined),
});

describe("buildMcpTools", () => {
  beforeEach(async () => {
    servers.length = 0;
    // The pool outlives a turn by design; each test starts without one.
    await closeMcpClientPool();
    createMCPClient.mockReset();
  });

  it("should_namespace_and_wrap_static_server_tools_and_keep_the_pooled_client_past_the_turn", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const close = vi.fn();
    createMCPClient.mockResolvedValue({
      tools: async () => ({ create_issue: { description: "d", inputSchema: {}, execute: async () => "ok" } }),
      close,
    });
    const { tools, close: closeAll } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
    expect(Object.keys(tools)).toContain("mcp__gh__create_issue");
    await closeAll();
    // Pooled: the end of the turn does not close it; shutdown does.
    expect(close).not.toHaveBeenCalled();
    await closeMcpClientPool();
    expect(close).toHaveBeenCalledOnce();
  });

  describe("connection pool", () => {
    const staticServer = (id: string, token = "t") => ({ id, slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token } } });

    it("should_reuse_one_connection_across_turns", async () => {
      servers.push(staticServer("s1"));
      createMCPClient.mockResolvedValue(okClient());

      await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
      await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });
      await Promise.all([1, 2, 3].map((n) => buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: `c${n + 2}` })));

      expect(createMCPClient).toHaveBeenCalledOnce();
      expect(mcpPoolSize()).toBe(1);
    });

    it("should_stop_using_a_pooled_connection_on_the_turn_after_its_url_resolves_to_a_private_address", async () => {
      servers.push(staticServer("s1"));
      const client = okClient();
      createMCPClient.mockResolvedValue(client);
      const first = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
      expect(Object.keys(first.tools)).toContain("mcp__gh__create_issue");
      await first.close();

      // The name behind the server's URL is repointed at an internal host.
      urlGuard.resolved.mockRejectedValueOnce(new Error("resolves to a private address"));
      const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });

      expect(tools).toEqual({});
      expect(mcpPoolSize()).toBe(0);
      await vi.waitFor(() => expect(client.close).toHaveBeenCalledOnce());
    });

    it("should_skip_the_server_when_the_url_check_rejects_the_connect", async () => {
      servers.push(staticServer("s1"));
      createMCPClient.mockResolvedValue(okClient());
      urlGuard.resolved.mockRejectedValueOnce(new Error("resolves to a private address"));

      const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

      expect(tools).toEqual({});
      expect(createMCPClient).not.toHaveBeenCalled();
      expect(mcpPoolSize()).toBe(0);
    });

    it("should_reconnect_when_the_server_record_changes", async () => {
      servers.push(staticServer("s1", "old-token"));
      createMCPClient.mockResolvedValue(okClient());
      await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

      servers[0] = staticServer("s1", "new-token");
      await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });

      expect(createMCPClient).toHaveBeenCalledTimes(2);
    });

    it("should_reconnect_on_the_next_turn_after_a_call_fails", async () => {
      servers.push(staticServer("s1"));
      createMCPClient.mockResolvedValue(okClient(async () => { throw new Error("session expired"); }));
      const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

      await expect((tools["mcp__gh__create_issue"] as any).execute({}, {})).rejects.toThrow("session expired");
      await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });

      expect(createMCPClient).toHaveBeenCalledTimes(2);
    });

    it("should_reconnect_once_the_connection_is_a_minute_old", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        servers.push(staticServer("s1"));
        createMCPClient.mockResolvedValue(okClient());
        await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

        vi.setSystemTime(Date.now() + 59_000);
        await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });
        expect(createMCPClient).toHaveBeenCalledOnce();

        vi.setSystemTime(Date.now() + 2_000);
        await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c3" });
        expect(createMCPClient).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should_renew_an_old_connection_without_making_the_turn_wait_for_the_reconnect", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        servers.push(staticServer("s1"));
        const first = okClient();
        createMCPClient.mockResolvedValueOnce(first);
        await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" })).close();

        // The reconnect hangs: the turn must still get the tools of the current connection.
        let openSecond!: (c: ReturnType<typeof okClient>) => void;
        createMCPClient.mockReturnValueOnce(new Promise((resolve) => { openSecond = resolve; }));
        vi.setSystemTime(Date.now() + 61_000);
        const during = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" });
        expect(Object.keys(during.tools)).toContain("mcp__gh__create_issue");
        expect(createMCPClient).toHaveBeenCalledTimes(2);

        // Once the new connection is open, the old one closes when its last turn ends.
        const second = okClient();
        openSecond(second);
        await new Promise((r) => setImmediate(r));
        expect(first.close).not.toHaveBeenCalled();
        await during.close();
        expect(first.close).toHaveBeenCalledOnce();

        await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c3" })).close();
        expect(createMCPClient).toHaveBeenCalledTimes(2);
        expect(second.close).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("should_keep_a_single_open_client_per_server_across_many_renewals", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        servers.push(staticServer("s1"));
        const clients: ReturnType<typeof okClient>[] = [];
        createMCPClient.mockImplementation(async () => {
          const c = okClient();
          clients.push(c);
          return c;
        });
        for (let minute = 0; minute < 10; minute++) {
          await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: `c${minute}` })).close();
          await new Promise((r) => setImmediate(r));
          vi.setSystemTime(Date.now() + 61_000);
        }
        const open = clients.filter((c) => c.close.mock.calls.length === 0);
        expect(clients.length).toBeGreaterThan(5);
        expect(open).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should_drop_the_connection_when_a_renewal_fails_so_the_next_turn_reconnects_in_line", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        servers.push(staticServer("s1"));
        const first = okClient();
        createMCPClient.mockResolvedValueOnce(first);
        await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" })).close();

        createMCPClient.mockRejectedValueOnce(new Error("server gone"));
        vi.setSystemTime(Date.now() + 61_000);
        await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2" })).close();
        await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce());
        expect(mcpPoolSize()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("should_close_a_dropped_connection_as_soon_as_no_turn_holds_it", async () => {
      servers.push(staticServer("s1"));
      const client = okClient(async () => { throw new Error("session expired"); });
      createMCPClient.mockResolvedValue(client);
      const turn = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

      await expect(turn.tools["mcp__gh__create_issue"]!.execute!({}, {} as never)).rejects.toThrow("session expired");
      // The turn that saw the failure still holds it: another of its calls may be in flight.
      expect(client.close).not.toHaveBeenCalled();
      await turn.close();
      await vi.waitFor(() => expect(client.close).toHaveBeenCalledOnce());
    });

    it("should_close_dropped_connections_still_held_by_a_turn_at_shutdown", async () => {
      servers.push(staticServer("s1"));
      const client = okClient(async () => { throw new Error("session expired"); });
      createMCPClient.mockResolvedValue(client);
      const turn = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
      await expect(turn.tools["mcp__gh__create_issue"]!.execute!({}, {} as never)).rejects.toThrow("session expired");

      await closeMcpClientPool();

      expect(client.close).toHaveBeenCalledOnce();
    });

    it("should_drop_and_close_an_entry_no_turn_has_used_for_a_while", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      try {
        servers.push(staticServer("s1"));
        const client = okClient();
        createMCPClient.mockResolvedValue(client);
        await (await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" })).close();
        expect(mcpPoolSize()).toBe(1);

        // The server was disabled: no turn asks for it again.
        await vi.advanceTimersByTimeAsync(60_000 + 2 * 5 * 60_000);

        expect(mcpPoolSize()).toBe(0);
        expect(client.close).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("should_not_pool_an_oauth_server_and_close_it_at_the_end_of_the_turn", async () => {
      servers.push({ id: "s-oauth", slug: "gh", url: "https://x", authMode: "oauth", config: {} });
      const client = okClient();
      createMCPClient.mockResolvedValue(client);

      const { close } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", allowOAuth: true });
      await close();

      expect(client.close).toHaveBeenCalledOnce();
      expect(mcpPoolSize()).toBe(0);
    });
  });

  describe("the agent's shared account", () => {
    const sharedServer = (sharedAccount: unknown) => ({
      id: "s-shared",
      slug: "linear",
      url: "https://mcp.linear.test/mcp",
      authMode: "oauth",
      config: { account: "shared" },
      sharedAccount,
    });

    it("should_offer_nothing_not_even_a_connect_link_while_no_admin_has_connected_it", async () => {
      servers.push(sharedServer(null));
      createMCPClient.mockResolvedValue(okClient());

      const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", allowOAuth: true });

      expect(tools).toEqual({});
      expect(createMCPClient).not.toHaveBeenCalled();
    });

    it("should_equip_its_tools_through_a_pooled_connection_shared_by_every_conversation", async () => {
      servers.push(sharedServer({ connectedAt: "2026-10-13T10:00:00.000Z", connectedBy: "u1" }));
      const client = okClient();
      createMCPClient.mockResolvedValue(client);

      const first = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", allowOAuth: true });
      await first.close();
      const second = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c2", allowOAuth: true });
      await second.close();

      expect(Object.keys(first.tools).length).toBeGreaterThan(0);
      expect(Object.keys(second.tools)).toEqual(Object.keys(first.tools));
      expect(createMCPClient).toHaveBeenCalledOnce();
      expect(client.close).not.toHaveBeenCalled();
      const transport = createMCPClient.mock.calls[0][0].transport;
      expect(await transport.authProvider.tokens()).toMatchObject({ access_token: "shared-at" });
    });

    it("should_stay_out_of_rooms_and_agent_calls_like_any_oauth_server", async () => {
      servers.push(sharedServer({ connectedAt: "2026-10-13T10:00:00.000Z", connectedBy: "u1" }));
      createMCPClient.mockResolvedValue(okClient());

      const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "room-1" });

      expect(tools).toEqual({});
      expect(createMCPClient).not.toHaveBeenCalled();
    });
  });

  it("should_close_client_when_tools_enumeration_throws", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const close = vi.fn();
    createMCPClient.mockResolvedValue({
      tools: async () => {
        throw new Error("enumeration failed");
      },
      close,
    });
    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
    expect(Object.keys(tools)).toHaveLength(0);
    expect(close).toHaveBeenCalledOnce();
  });

  it("should_synthesize_connect_tool_on_unauthorized", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "oauth", config: {} });
    createMCPClient.mockRejectedValue(new FakeUnauthorized());
    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", allowOAuth: true });
    expect(Object.keys(tools)).toContain("mcp__gh__connect");
    const out = await (tools["mcp__gh__connect"] as any).execute({});
    expect(out).toMatchObject({ status: "action_required", url: "https://gh.test/authorize" });
  });

  it("should_skip_oauth_server_when_no_conversationId", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "oauth", config: {} });
    // allowOAuth granted, but no stable conversation to persist tokens against —
    // the defensive fallback guard must hold on its own, independent of allowOAuth.
    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: undefined, allowOAuth: true });
    expect(Object.keys(tools)).toHaveLength(0);
    expect(createMCPClient).not.toHaveBeenCalled();
  });

  it("should_skip_dead_server_without_throwing", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    createMCPClient.mockRejectedValue(new Error("connection refused"));
    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });
    expect(Object.keys(tools)).toHaveLength(0);
  });

  it("should_skip_server_once_connect_timeout_elapses_and_close_a_late_resolving_client", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const close = vi.fn().mockResolvedValue(undefined);
    let resolveTools!: (v: unknown) => void;
    createMCPClient.mockResolvedValue({
      // Never resolves within the mocked 30ms timeout — simulates a hung server.
      tools: () => new Promise((resolve) => { resolveTools = resolve; }),
      close,
    });
    const warnSpy = vi.spyOn(mcpLog, "warn").mockImplementation(() => undefined);

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

    // Timed out -> treated exactly like a dead server: skipped, not thrown.
    expect(Object.keys(tools)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled(); // tools() is still pending, nothing to close yet

    // The server eventually replies, after buildMcpTools already gave up on it.
    resolveTools({});
    await new Promise((r) => setTimeout(r, 0));
    expect(close).toHaveBeenCalledOnce(); // the late client must not leak

    warnSpy.mockRestore();
  });

  it("should_skip_server_when_the_turn_abortSignal_fires_during_connect", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const close = vi.fn().mockResolvedValue(undefined);
    createMCPClient.mockResolvedValue({
      tools: () => new Promise(() => { /* never resolves */ }),
      close,
    });
    const controller = new AbortController();

    const buildPromise = buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", abortSignal: controller.signal });
    controller.abort(new Error("turn cancelled"));
    const { tools } = await buildPromise;

    expect(Object.keys(tools)).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Defect A: remote tool names are attacker/operator-controlled and only get
  // ':' -> '__' from toModelToolName — a name with '.', '/', spaces, or
  // non-ASCII chars must be SANITIZED (kept, renamed), never dropped, or the
  // provider 400s the whole turn.
  // ---------------------------------------------------------------------------

  it("should_sanitize_remote_tool_names_outside_the_provider_charset", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    createMCPClient.mockResolvedValue({
      tools: async () => ({
        "create.issue": { description: "d", inputSchema: {}, execute: async () => "created" },
        "search files": { description: "d", inputSchema: {}, execute: async () => "found" },
        "wéird!": { description: "d", inputSchema: {}, execute: async () => "weird" },
      }),
      close: vi.fn(),
    });

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

    const keys = Object.keys(tools);
    expect(keys).toHaveLength(3);
    for (const key of keys) {
      expect(key).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
  });

  it("should_still_invoke_the_remote_tool_through_its_sanitized_key", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const execute = vi.fn().mockResolvedValue("created");
    createMCPClient.mockResolvedValue({
      tools: async () => ({ "create.issue": { description: "d", inputSchema: {}, execute } }),
      close: vi.fn(),
    });

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

    expect(Object.keys(tools)).toContain("mcp__gh__create_issue");
    await (tools["mcp__gh__create_issue"] as any).execute({});
    expect(execute).toHaveBeenCalledOnce();
  });

  it("should_skip_a_second_remote_tool_that_sanitizes_to_the_same_key", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
    const firstExecute = vi.fn().mockResolvedValue("first");
    const secondExecute = vi.fn().mockResolvedValue("second");
    createMCPClient.mockResolvedValue({
      // "create.issue" and "create/issue" both sanitize to "create_issue".
      tools: async () => ({
        "create.issue": { description: "first", inputSchema: {}, execute: firstExecute },
        "create/issue": { description: "second", inputSchema: {}, execute: secondExecute },
      }),
      close: vi.fn(),
    });
    const warnSpy = vi.spyOn(mcpLog, "warn").mockImplementation(() => undefined);

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1" });

    expect(Object.keys(tools).filter((k) => k.endsWith("create_issue"))).toHaveLength(1);
    await (tools["mcp__gh__create_issue"] as any).execute({});
    expect(firstExecute).toHaveBeenCalledOnce();
    expect(secondExecute).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("mcp", expect.stringContaining("create/issue"));

    warnSpy.mockRestore();
  });

  describe("tool name length (#424)", () => {
    // AWS's IaC MCP server exposes this 53-char tool; under slug `aws-iac` it is 67 chars.
    const AWS_TOOL = "get_cloudformation_pre_deploy_validation_instructions";
    const build = async (slug: string, remote: Record<string, () => Promise<unknown>>, provider?: string) => {
      servers.push({ slug, url: "https://x", authMode: "static", config: { auth: { type: "bearer", token: "t" } } });
      createMCPClient.mockResolvedValue({
        tools: async () => Object.fromEntries(Object.entries(remote).map(([n, execute]) => [n, { description: "d", inputSchema: {}, execute }])),
        close: vi.fn(),
      });
      return buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", provider });
    };
    const equip = async (slug: string, remote: Record<string, () => Promise<unknown>>, provider?: string) =>
      (await build(slug, remote, provider)).tools;

    it("should_cap_names_at_64_on_bedrock_and_at_128_elsewhere", () => {
      expect(maxMcpToolNameLength("bedrock")).toBe(64);
      expect(maxMcpToolNameLength("anthropic")).toBe(128);
      expect(maxMcpToolNameLength("openai")).toBe(128);
      expect(maxMcpToolNameLength("nebius")).toBe(128);
      // No provider means the gateway default (openai).
      expect(maxMcpToolNameLength(undefined)).toBe(128);
    });

    it("should_cap_by_wire_dialect_so_a_converse_provider_under_another_name_gets_64", () => {
      registerProviderConfig("bedrock-overlay-424", { ...providerConfigs.bedrock });
      try {
        expect(maxMcpToolNameLength("bedrock-overlay-424")).toBe(64);
      } finally {
        delete providerConfigs["bedrock-overlay-424"];
      }
    });

    it("should_leave_a_name_at_the_cap_untouched_and_hash_one_character_over", () => {
      const tool = "a".repeat(64 - "mcp__s__".length);
      expect(mcpModelToolName("s", tool, 64)).toBe(`mcp__s__${tool}`);
      const over = mcpModelToolName("s", `${tool}a`, 64);
      expect(over).toHaveLength(64);
      expect(over).toMatch(/^mcp__s__a{47}_[0-9a-f]{8}$/);
    });

    it("should_shorten_a_long_slug_before_the_tool_name", () => {
      // The slug gives up only what the tool name needs: the whole tool name stays.
      expect(mcpModelToolName("a".repeat(50), "create_issue", 64)).toMatch(/^mcp__a{36}__create_issue_[0-9a-f]{8}$/);
      // Both long: the slug stops at 16 and the tool name takes the rest.
      expect(mcpModelToolName("a".repeat(50), "t".repeat(60), 64)).toMatch(/^mcp__a{16}__t{32}_[0-9a-f]{8}$/);
    });

    it("should_equip_a_67_char_name_within_64_on_bedrock_and_unchanged_elsewhere", async () => {
      const onBedrock = Object.keys(await equip("aws-iac", { [AWS_TOOL]: async () => "ok" }, "bedrock"));
      expect(onBedrock).toHaveLength(1);
      expect(onBedrock[0]).toHaveLength(64);
      expect(onBedrock[0]).toMatch(/^mcp__aws-iac__get_cloudformation_pre_deploy_validation__[0-9a-f]{8}$/);

      servers.length = 0;
      await closeMcpClientPool();
      const onAnthropic = Object.keys(await equip("aws-iac", { [AWS_TOOL]: async () => "ok" }, "anthropic"));
      expect(onAnthropic).toEqual([`mcp__aws-iac__${AWS_TOOL}`]);
    });

    it("should_give_a_capped_name_the_same_key_on_every_turn", async () => {
      const first = Object.keys(await equip("aws-iac", { [AWS_TOOL]: async () => "ok" }, "bedrock"));
      servers.length = 0;
      await closeMcpClientPool();
      const second = Object.keys(await equip("aws-iac", { [AWS_TOOL]: async () => "ok" }, "bedrock"));
      expect(second).toEqual(first);
    });

    it("should_keep_two_long_names_that_share_a_prefix_as_two_tools", async () => {
      const warnSpy = vi.spyOn(mcpLog, "warn").mockImplementation(() => undefined);
      const shared = "x".repeat(70);
      const keys = Object.keys(await equip("gh", { [`${shared}_a`]: async () => "a", [`${shared}_b`]: async () => "b" }, "bedrock"));
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
      for (const key of keys) expect(key.length).toBeLessThanOrEqual(64);
      expect(warnSpy).not.toHaveBeenCalledWith("mcp", expect.stringContaining("already equipped"));
      warnSpy.mockRestore();
    });

    it("should_log_which_remote_tool_a_capped_key_stands_for", async () => {
      const debugSpy = vi.spyOn(mcpLog, "debug").mockImplementation(() => undefined);
      const [key] = Object.keys(await equip("aws-iac", { [AWS_TOOL]: async () => "ok" }, "bedrock"));
      expect(debugSpy).toHaveBeenCalledWith("mcp", expect.stringContaining(`tool '${AWS_TOOL}' equipped as '${key}' (provider limit 64)`));
      debugSpy.mockRestore();
    });

    it("should_tell_the_history_the_key_a_tool_had_under_the_other_limit", async () => {
      const onBedrock = await build("aws-iac", { [AWS_TOOL]: async () => "ok", short: async () => "ok" }, "bedrock");
      const [capped] = Object.keys(onBedrock.tools).filter((k) => k !== "mcp__aws-iac__short");
      // A turn stored on a 128 provider holds the whole name; this turn equips the 64 key.
      expect(onBedrock.history).toEqual({ maxNameLength: 64, renamed: { [`mcp__aws-iac__${AWS_TOOL}`]: capped } });

      servers.length = 0;
      await closeMcpClientPool();
      const onAnthropic = await build("aws-iac", { [AWS_TOOL]: async () => "ok" }, "anthropic");
      // Back on a 128 provider the 64 key a Bedrock turn stored still fits, and
      // fitHistoryToolNames leaves a key that fits alone: nothing to record.
      expect(onAnthropic.history).toEqual({ maxNameLength: 128, renamed: {} });
    });

    it("should_tell_the_history_about_the_oauth_connect_tool_too", async () => {
      const slug = "s".repeat(60);
      servers.push({ slug, url: "https://x", authMode: "oauth", config: {} });
      createMCPClient.mockRejectedValue(new FakeUnauthorized());
      const result = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "c1", allowOAuth: true, provider: "bedrock" });
      const [connect] = Object.keys(result.tools);
      expect(connect).toHaveLength(64);
      expect(result.history?.renamed[mcpModelToolName(slug, "connect", 128)]).toBe(connect);
    });

    it("should_keep_a_remote_tool_named_like_an_object_property_a_plain_key", async () => {
      const result = await build("gh", { constructor: async () => "ok" }, "bedrock");
      expect(Object.getPrototypeOf(result.history?.renamed)).toBeNull();
      expect(Object.keys(result.tools)).toEqual(["mcp__gh__constructor"]);
    });

    it("should_still_invoke_the_original_remote_tool_through_its_capped_key", async () => {
      const execute = vi.fn().mockResolvedValue("validated");
      const tools = await equip("aws-iac", { [AWS_TOOL]: execute }, "bedrock");
      const [key] = Object.keys(tools);
      expect(key).not.toBe(`mcp__aws-iac__${AWS_TOOL}`);
      await expect((tools[key] as any).execute({})).resolves.toBe("validated");
      expect(execute).toHaveBeenCalledOnce();
    });
  });

  // ---------------------------------------------------------------------------
  // Defect B: an oauth server must not be attempted just because a (possibly
  // ephemeral) conversationId happens to be truthy — the caller must explicitly
  // grant allowOAuth.
  // ---------------------------------------------------------------------------

  it("should_skip_oauth_server_for_a_room_conversation_when_allowOAuth_is_not_set", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "oauth", config: {} });
    const warnSpy = vi.spyOn(mcpLog, "warn").mockImplementation(() => undefined);

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "room:inst:123" });

    expect(Object.keys(tools)).toHaveLength(0);
    expect(createMCPClient).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("mcp", expect.stringContaining("gh"));

    warnSpy.mockRestore();
  });

  it("should_skip_oauth_server_for_a_webhook_match_when_allowOAuth_is_not_set", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "oauth", config: {} });

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "event-match:def-1" });

    expect(Object.keys(tools)).toHaveLength(0);
    expect(createMCPClient).not.toHaveBeenCalled();
  });

  it("should_still_attempt_oauth_server_for_a_normal_conversational_id_when_allowOAuth_is_true", async () => {
    servers.push({ slug: "gh", url: "https://x", authMode: "oauth", config: {} });
    createMCPClient.mockRejectedValue(new FakeUnauthorized());

    const { tools } = await buildMcpTools({ instanceUuid: IID, instanceSlug: SLUG, conversationId: "inst:web:user1", allowOAuth: true });

    // The attempt happened (createMCPClient was invoked) and synthesized the connect tool.
    expect(createMCPClient).toHaveBeenCalledOnce();
    expect(Object.keys(tools)).toContain("mcp__gh__connect");
  });
});
