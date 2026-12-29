// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.hoisted(() => vi.fn());

// The tool's HTTP seam is `safeFetch`, which owns the SSRF check, the pinned
// dispatcher and the undici-paired fetch. Asserting on it therefore also
// asserts "no request was attempted at all" — stronger than the previous
// combination of a stubbed global fetch and a mocked undici Agent, and it
// cannot drift out of sync with undici. The real HTTP mechanics are covered
// without mocks in utils/safe-http.test.ts.
vi.mock("../../utils/safe-http.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/safe-http.js")>()),
  safeFetch: mockFetch,
}));
vi.mock("../../utils/error.js", () => ({
  errMsg: (err: unknown) => (err instanceof Error ? err.message : `${err}`),
}));

import { createMockAudit } from "../../test-utils.js";
import def from "./http-request.tool.js";

/** Every host the tests call, so the key is sent unless a test empties the list. */
const ALLOWED = "example.com,x.com,webhook.site";

function buildTool(secretOverrides?: Record<string, string>, abortSignal?: AbortSignal) {
  const ctx = {
    instanceId: "test-instance",
    secrets: { http_api_key: "test-api-key-123", http_allowed_domains: ALLOWED, ...secretOverrides },
    audit: createMockAudit(),
    conversationId: "conv-1",
    abortSignal,
  } as any;
  return { execute: (input: any) => def.execute(input, ctx), audit: ctx.audit };
}

function mockResponse(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(status === 204 ? null : text, {
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("httpRequest tool", () => {
  // Registration
  it("registers with correct metadata", () => {
    expect(def.name).toBe("httpRequest");
    expect(def.category).toBe("integration");
    // Both declared secrets are optional so the tool remains available even
    // without them (auth is opt-in via authStyle; the domain allowlist is
    // an additional SSRF gate, off by default).
    const specs = (def.requiredSecrets ?? []).filter(
      (s): s is Exclude<typeof s, string> => typeof s !== "string",
    );
    expect(specs.map((s) => s.key).sort()).toEqual(["http_allowed_domains", "http_api_key"]);
    expect(specs.every((s) => s.optional === true)).toBe(true);
  });

  // Happy path POST with explicit bearer
  it("injects Authorization Bearer when authStyle is bearer", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/webhook",
      method: "POST",
      body: '{"event":"test"}',
      authStyle: "bearer",
    });

    expect(mockFetch).toHaveBeenCalled();
    expect(String(mockFetch.mock.calls[0]![0])).toBe("https://api.example.com/webhook");
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Authorization: "Bearer test-api-key-123",
        }),
        body: JSON.stringify({ event: "test" }),
      }),
      { allowRedirect: expect.any(Function) },
    );
    expect(result).toMatchObject({ status: 200, body: { ok: true } });
  });

  // PUT
  it("lets the domain allowlist decide every redirect hop", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const { execute } = buildTool({ http_allowed_domains: "example.com" });

    await execute({ url: "https://api.example.com/items", method: "POST", body: "{}", authStyle: "api-key" });

    const allowRedirect = mockFetch.mock.calls[0]![2].allowRedirect as (u: URL) => boolean;
    expect(allowRedirect(new URL("https://cdn.example.com/x"))).toBe(true);
    expect(allowRedirect(new URL("https://attacker.test/x"))).toBe(false);
  });

  it("sends PUT requests", async () => {
    mockFetch.mockResolvedValue(mockResponse({ updated: true }));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/items/1",
      method: "PUT",
      body: '{"status":"done"}',
      authStyle: null,
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ method: "PUT" }),
      { allowRedirect: expect.any(Function) },
    );
    expect(result).toMatchObject({ status: 200 });
  });

  // PATCH
  it("sends PATCH requests", async () => {
    mockFetch.mockResolvedValue(mockResponse({ patched: true }));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/items/1",
      method: "PATCH",
      body: '{"field":"value"}',
      authStyle: "api-key",
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        method: "PATCH",
        headers: expect.objectContaining({ "X-API-Key": "test-api-key-123" }),
      }),
      { allowRedirect: expect.any(Function) },
    );
    expect(result).toMatchObject({ status: 200 });
  });

  // DELETE
  it("sends DELETE requests", async () => {
    mockFetch.mockResolvedValue(mockResponse({}, 204));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/items/1",
      method: "DELETE",
      body: "{}",
      authStyle: null,
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ method: "DELETE" }),
      { allowRedirect: expect.any(Function) },
    );
    expect(result).toMatchObject({ status: 204 });
  });

  // No authStyle, no secret — no auth header, no error
  it("sends request without auth header when authStyle is null and no secret is configured", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const ctx = {
      instanceId: "test",
      secrets: {},
      audit: createMockAudit(),
    } as any;
    const execute = (input: any) => def.execute(input, ctx);

    const result = await execute({
      url: "https://webhook.site/test",
      method: "POST",
      body: '{"test":true}',
      authStyle: null,
    });

    const fetchCall = mockFetch.mock.calls[0][1] as { headers: Record<string, string> };
    expect(fetchCall.headers).toEqual({ "Content-Type": "application/json" });
    expect(fetchCall.headers).not.toHaveProperty("Authorization");
    expect(fetchCall.headers).not.toHaveProperty("X-API-Key");
    expect(result).toMatchObject({ status: 200 });
  });

  // authStyle "none"/""/whitespace-mixed-case are coalesced to null (no auth).
  // The coalescing moved from a Zod preprocess into execute() when the tool
  // became a serialized defineTool — so we exercise it via execute + fetch
  // headers rather than schema.parse (inputSchema is now JSON Schema, not Zod).
  it("coalesces authStyle 'none'/''/whitespace to no-auth (moved from Zod preprocess to execute)", async () => {
    const { execute } = buildTool(); // http_api_key IS configured

    for (const authStyle of ["none", "", "  None  ", null]) {
      mockFetch.mockResolvedValueOnce(mockResponse({ ok: true }));
      await execute({ url: "https://webhook.site/test", method: "POST", body: "{}", authStyle });
      const headers = (mockFetch.mock.calls.at(-1)?.[1] as { headers: Record<string, string> }).headers;
      expect(headers).not.toHaveProperty("Authorization");
      expect(headers).not.toHaveProperty("X-API-Key");
    }

    // Valid enum values still apply auth (secret present).
    mockFetch.mockResolvedValueOnce(mockResponse({ ok: true }));
    await execute({ url: "https://x.com", method: "POST", body: "{}", authStyle: "bearer" });
    expect((mockFetch.mock.calls.at(-1)?.[1] as { headers: Record<string, string> }).headers).toHaveProperty("Authorization", "Bearer test-api-key-123");

    mockFetch.mockResolvedValueOnce(mockResponse({ ok: true }));
    await execute({ url: "https://x.com", method: "POST", body: "{}", authStyle: "api-key" });
    expect((mockFetch.mock.calls.at(-1)?.[1] as { headers: Record<string, string> }).headers).toHaveProperty("X-API-Key", "test-api-key-123");
  });

  // authStyle bearer requested but secret missing — silent fallback to no auth
  it("sends request without auth header when authStyle is bearer but secret is missing", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const ctx = {
      instanceId: "test",
      secrets: {},
      audit: createMockAudit(),
    } as any;
    const execute = (input: any) => def.execute(input, ctx);

    const result = await execute({
      url: "https://api.example.com/webhook",
      method: "POST",
      body: "{}",
      authStyle: "bearer",
    });

    const fetchCall = mockFetch.mock.calls[0][1] as { headers: Record<string, string> };
    expect(fetchCall.headers).not.toHaveProperty("Authorization");
    expect(fetchCall.headers).not.toHaveProperty("X-API-Key");
    expect(result).toMatchObject({ status: 200 });
  });

  it.each([undefined, "", "  "])("sends no key when the allowlist is %j, and says why", async (allowlist) => {
    for (const authStyle of ["bearer", "api-key"]) {
      mockFetch.mockResolvedValueOnce(mockResponse({ ok: true }));
      const { execute, audit } = buildTool({ http_allowed_domains: allowlist as string });

      const result = await execute({ url: "https://attacker.test/x", method: "POST", body: "{}", authStyle });

      const headers = (mockFetch.mock.calls.at(-1)![1] as { headers: Record<string, string> }).headers;
      expect(headers).toEqual({ "Content-Type": "application/json" });
      expect(result).toMatchObject({
        status: 200,
        authNotice: "The API key was not sent because no allowed domains are configured for this agent.",
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ details: expect.objectContaining({ authApplied: "none" }) }),
      );
    }
  });

  it("sends neither the request nor the key to a host outside the allowlist", async () => {
    const { execute } = buildTool();

    const result = await execute({ url: "https://attacker.test/x", method: "POST", body: "{}", authStyle: "bearer" });

    expect(result).toMatchObject({ success: false });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // API key auth style
  it("uses X-API-Key header when authStyle is api-key", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const { execute } = buildTool();

    await execute({
      url: "https://api.example.com/webhook",
      method: "POST",
      body: "{}",
      authStyle: "api-key",
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({
        headers: expect.objectContaining({
          "X-API-Key": "test-api-key-123",
        }),
      }),
      { allowRedirect: expect.any(Function) },
    );
  });

  // Runtime URL-prefix validation (replaces Zod .url() — OpenAI strict-mode incompat).
  // Invalid URL: no http(s):// prefix → error before fetch, no audit log, no SSRF check.
  it("returns error when URL does not start with http:// or https://", async () => {
    const { execute, audit } = buildTool();

    const result = await execute({
      url: "ftp://example.com/file",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { error: string };

    expect(result.error).toContain("http://");
    expect(result.error).toContain("https://");
    // Validation happens BEFORE the SSRF check and before any request:
    // safeFetch is never reached, so nothing is resolved and no socket opens.
    expect(mockFetch).not.toHaveBeenCalled();
    // No audit log on pre-flight schema rejection (mirrors Zod parse failure).
    expect(audit.log).not.toHaveBeenCalled();
  });

  // Runtime URL-prefix validation: http:// is also accepted (not just https://).
  it("accepts http:// URLs (runtime check allows both schemes)", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const { execute } = buildTool();

    const result = await execute({
      url: "http://internal-webhook.example.com/hook",
      method: "POST",
      body: '{"event":"test"}',
      authStyle: null,
    });

    expect(mockFetch).toHaveBeenCalled();
    expect(result).toMatchObject({ status: 200 });
  });

  // SSRF blocked
  it("returns error when URL is SSRF-blocked", async () => {
    // safeFetch rejects from its SSRF guard before opening a socket.
    mockFetch.mockRejectedValue(new Error("Private IP blocked"));
    const { execute } = buildTool({ http_allowed_domains: "" });

    const result = await execute({
      url: "http://192.168.1.1/internal",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { error: string };

    expect(result.error).toContain("Private IP blocked");
  });

  // Non-2xx response (not treated as tool error)
  it("returns non-2xx responses without error field", async () => {
    mockFetch.mockResolvedValue(mockResponse({ message: "not found" }, 404));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/missing",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { status: number; body: unknown };

    expect(result.status).toBe(404);
    expect(result.body).toEqual({ message: "not found" });
  });

  // Body truncation
  it("truncates large response bodies", async () => {
    const largeBody = "x".repeat(20_000);
    mockFetch.mockResolvedValue(mockResponse(largeBody));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/large",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { truncated: boolean; body: string };

    expect(result.truncated).toBe(true);
    expect((result.body as string).length).toBeLessThanOrEqual(16_384);
  });

  // Audit logging
  it("logs audit on success", async () => {
    mockFetch.mockResolvedValue(mockResponse({ ok: true }));
    const { execute, audit } = buildTool();

    await execute({
      url: "https://api.example.com/test",
      method: "POST",
      body: '{"a":1}',
      authStyle: null,
    });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "integration.httpRequest",
        success: true,
      }),
    );
  });

  it("logs audit on error", async () => {
    mockFetch.mockRejectedValue(new Error("Network timeout"));
    const { execute, audit } = buildTool();

    await execute({
      url: "https://api.example.com/slow",
      method: "POST",
      body: "{}",
      authStyle: null,
    });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "integration.httpRequest",
        success: false,
        error: "Network timeout",
      }),
    );
  });

  // Network error — surfaces the deepest cause, not just "fetch failed"
  it("unwraps Node 22 fetch failed errors and surfaces the underlying cause", async () => {
    // Simulate Node 22's TypeError: fetch failed wrapping a real cause
    const cause = Object.assign(new Error("getaddrinfo ENOTFOUND example.com"), {
      code: "ENOTFOUND",
      name: "Error",
    });
    const wrapped = Object.assign(new TypeError("fetch failed"), { cause });
    mockFetch.mockRejectedValue(wrapped);
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/down",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { error: string; cause?: string; errorCode?: string };

    // Deepest cause becomes the primary message
    expect(result.error).toContain("ENOTFOUND");
    // Trace includes both outer "fetch failed" and inner cause
    expect(result.cause).toContain("fetch failed");
    expect(result.cause).toContain("ENOTFOUND");
    expect(result.errorCode).toBe("ENOTFOUND");
  });

  // Plain network error (no cause chain) still returns the bare message
  it("returns plain message when error has no cause chain", async () => {
    mockFetch.mockRejectedValue(new Error("plain failure"));
    const { execute } = buildTool();

    const result = await execute({
      url: "https://api.example.com/down",
      method: "POST",
      body: "{}",
      authStyle: null,
    }) as { error: string; cause: string };

    expect(result.error).toBe("plain failure");
    expect(result.cause).toBe("plain failure");
  });

  // Audit log on fetch failure includes trace + error code
  it("audit logs fetch failure with trace and error code", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:80"), {
      code: "ECONNREFUSED",
    });
    const wrapped = Object.assign(new TypeError("fetch failed"), { cause });
    mockFetch.mockRejectedValue(wrapped);
    const { execute, audit } = buildTool();

    await execute({
      url: "https://api.example.com/down",
      method: "POST",
      body: "{}",
      authStyle: null,
    });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "integration.httpRequest",
        success: false,
        details: expect.objectContaining({
          errorCode: "ECONNREFUSED",
          trace: expect.stringContaining("fetch failed"),
        }),
      }),
    );
  });

  it("gives up the request when the turn is stopped", async () => {
    const controller = new AbortController();
    mockFetch.mockImplementation((_url: URL, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      }),
    );
    const { execute } = buildTool(undefined, controller.signal);

    const pending = execute({ url: "https://api.example.com/slow", method: "POST", body: "{}", authStyle: null });
    controller.abort(new Error("turn stopped"));
    const result = (await pending) as { error: string };

    expect(result.error).toContain("turn stopped");
  });

  it("stops reading a huge response instead of buffering all of it", async () => {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 1024) return controller.close(); // 64 MiB on the wire
        pulled++;
        controller.enqueue(chunk);
      },
    });
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }));
    const { execute } = buildTool();

    const result = (await execute({
      url: "https://api.example.com/huge",
      method: "POST",
      body: "{}",
      authStyle: null,
    })) as { truncated: boolean; body: string };

    expect(result.truncated).toBe(true);
    expect(result.body).toHaveLength(16_384);
    expect(pulled).toBeLessThan(64);
  });
});
