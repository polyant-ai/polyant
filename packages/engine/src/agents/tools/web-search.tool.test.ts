// SPDX-License-Identifier: AGPL-3.0-or-later

import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

// ── Mocks ──────────────────────────────────────────────────────────────

// Mock `ai` so registerTool doesn't try to materialize a real Vercel AI SDK tool.
vi.mock("ai", () => ({
  tool: vi.fn((opts: any) => ({ _type: "mock-tool", ...opts })),
}));

// Mock `fs` so the registry's auto-loader doesn't scan the real filesystem
// when other tests import it transitively.
vi.mock("fs", () => ({
  readdirSync: vi.fn(() => []),
}));

// Tavily is a local HTTP server: the real request goes out through the real
// `safeFetch`, which only has its destination swapped for the server's address.
const tavilyUrls: string[] = [];
vi.mock("../../utils/safe-http.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/safe-http.js")>();
  return {
    ...actual,
    safeFetch: (url: URL, init?: RequestInit) => {
      tavilyUrls.push(url.href);
      return actual.safeFetch(new URL(`http://tavily.invalid:${tavilyPort}${url.pathname}`), init, {
        resolve: async () => ({ address: "127.0.0.1", family: 4 }),
      });
    },
  };
});

interface TavilyRequest {
  method?: string;
  authorization?: string;
  contentType?: string;
  body: unknown;
}
/** What the fake Tavily answers, given the parsed request; undefined leaves the request open. */
const tavilyAnswer = vi.fn<(req: TavilyRequest) => { status: number; body: string } | undefined>();
const tavilyResults = (results: unknown[]) => ({ status: 200, body: JSON.stringify({ query: "q", images: [], results }) });
let tavilyPort: number;
const tavilyServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const answer = tavilyAnswer({
      method: req.method,
      authorization: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: JSON.parse(Buffer.concat(chunks).toString()),
    });
    if (answer) res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body);
  });
});

import { type ToolContext } from "./registry.js";
import { asInstanceSlug } from "../../instances/identifiers.js";

import webSearchTool from "./web-search.tool.js";

// ── Helpers ────────────────────────────────────────────────────────────

const auditLog = vi.fn();
const noopAudit = { log: auditLog };

function makeCtx(secrets: Record<string, string>): ToolContext {
  return {
    instanceId: asInstanceSlug("test-instance"),
    secrets,
    audit: noopAudit as any,
    // Web search hands nothing over: a store that answers nothing is enough.
    artifacts: { put: vi.fn(), take: vi.fn() },
  };
}

function getWebSearch() {
  return webSearchTool;
}

const INPUT_QUERY = "polyant framework";

async function runWebSearch(
  secrets: Record<string, string>,
  input: { maxResults: number | null; searchDepth: "basic" | "advanced" | null } = { maxResults: null, searchDepth: null },
  abortSignal?: AbortSignal,
) {
  const def = getWebSearch();
  return (await def.execute(
    { query: INPUT_QUERY, ...input },
    { ...makeCtx(secrets), abortSignal },
  )) as { query: string; provider: string; results: any[]; error?: string };
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("webSearch tool", () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => tavilyServer.listen(0, "127.0.0.1", resolve));
    tavilyPort = (tavilyServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    tavilyServer.closeAllConnections();
    await new Promise<void>((resolve) => tavilyServer.close(() => resolve()));
  });

  beforeEach(() => {
    tavilyAnswer.mockReset();
    tavilyUrls.length = 0;
    auditLog.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── Registration shape ────────────────────────────────────────────────

  it("registers exactly three RequiredSecretSpec fields (provider + 2 keys)", () => {
    const def = getWebSearch();
    expect(def.requiredSecrets).toBeDefined();
    expect(def.requiredSecrets).toHaveLength(3);

    const specs = def.requiredSecrets as readonly any[];
    const providerSpec = specs.find((s) => s.key === "search_provider");
    expect(providerSpec).toMatchObject({
      type: "select",
      choices: ["tavily", "serpapi", "duckduckgo"],
    });

    const tavilySpec = specs.find((s) => s.key === "tavily_api_key");
    expect(tavilySpec).toMatchObject({ type: "text", optional: true });

    const serpapiSpec = specs.find((s) => s.key === "serpapi_api_key");
    expect(serpapiSpec).toMatchObject({ type: "text", optional: true });
  });

  // ── Provider selection ────────────────────────────────────────────────

  describe("provider selection", () => {
    it("defaults to tavily when no search_provider is set (back-compat)", async () => {
      tavilyAnswer.mockReturnValue(tavilyResults([]));

      const out = await runWebSearch({ tavily_api_key: "sk-tav" });

      expect(out.provider).toBe("tavily");
      expect(tavilyAnswer).toHaveBeenCalledTimes(1);
    });

    it("uses tavily when search_provider='tavily'", async () => {
      tavilyAnswer.mockReturnValue(tavilyResults([]));

      const out = await runWebSearch({
        search_provider: "tavily",
        tavily_api_key: "sk-tav",
      });

      expect(out.provider).toBe("tavily");
      expect(tavilyAnswer).toHaveBeenCalledTimes(1);
    });

    it("uses serpapi when search_provider='serpapi'", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ organic_results: [] }), { status: 200 }),
      );

      const out = await runWebSearch({
        search_provider: "serpapi",
        serpapi_api_key: "sk-serp",
      });

      expect(out.provider).toBe("serpapi");
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringMatching(/serpapi\.com\/search\?/),
        expect.any(Object),
      );
      expect(tavilyAnswer).not.toHaveBeenCalled();
    });

    it("uses duckduckgo when search_provider='duckduckgo' (no API key needed)", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ Abstract: "", RelatedTopics: [] }), { status: 200 }),
      );

      const out = await runWebSearch({ search_provider: "duckduckgo" });

      expect(out.provider).toBe("duckduckgo");
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringMatching(/api\.duckduckgo\.com\/\?/),
        expect.any(Object),
      );
      expect(tavilyAnswer).not.toHaveBeenCalled();
    });

    it("falls back to default provider for an unknown value", async () => {
      tavilyAnswer.mockReturnValue(tavilyResults([]));

      const out = await runWebSearch({
        search_provider: "bingerino",
        tavily_api_key: "sk-tav",
      });

      // 'bingerino' is unknown → resolveProvider returns DEFAULT (tavily)
      expect(out.provider).toBe("tavily");
      expect(tavilyAnswer).toHaveBeenCalled();
    });
  });

  // ── Tavily adapter ────────────────────────────────────────────────────

  describe("tavily adapter", () => {
    it("returns mapped results with title/url/content/score", async () => {
      tavilyAnswer.mockReturnValue(tavilyResults([
        { title: "T1", url: "https://example.com/a", content: "snippet a", score: 0.9, raw_content: null },
        { title: "T2", url: "https://example.com/b", content: "snippet b", score: 0.7, raw_content: null },
      ]));

      const out = await runWebSearch({
        search_provider: "tavily",
        tavily_api_key: "sk-tav",
      });

      expect(out.error).toBeUndefined();
      expect(out.results).toEqual([
        { title: "T1", url: "https://example.com/a", content: "snippet a", score: 0.9 },
        { title: "T2", url: "https://example.com/b", content: "snippet b", score: 0.7 },
      ]);
    });

    it("posts the query, the options and the agent's key to the search endpoint", async () => {
      tavilyAnswer.mockReturnValue(tavilyResults([]));

      await runWebSearch({ tavily_api_key: "sk-tav" });
      await runWebSearch({ tavily_api_key: "sk-tav" }, { maxResults: 3, searchDepth: "advanced" });

      expect(tavilyUrls).toEqual(["https://api.tavily.com/search", "https://api.tavily.com/search"]);
      const request = { method: "POST", authorization: "Bearer sk-tav", contentType: "application/json" };
      expect(tavilyAnswer.mock.calls.map(([req]) => req)).toEqual([
        { ...request, body: { query: INPUT_QUERY, max_results: 5, search_depth: "basic" } },
        { ...request, body: { query: INPUT_QUERY, max_results: 3, search_depth: "advanced" } },
      ]);
    });

    it.each([
      ["the reason Tavily gives", 401, JSON.stringify({ detail: { error: "Unauthorized: invalid API key." } }), "Unauthorized: invalid API key."],
      ["the status and body without a reason", 429, JSON.stringify({ message: "slow down" }), '429 Error: {"message":"slow down"}'],
      ["the status and body of an answer that is not JSON", 502, "bad gateway", "502 Error: bad gateway"],
    ])("reports %s when the request is refused", async (_case, status, body, error) => {
      tavilyAnswer.mockReturnValue({ status, body });

      expect(await runWebSearch({ tavily_api_key: "sk-tav" })).toEqual({
        query: INPUT_QUERY, provider: "tavily", results: [], error,
      });
    });

    it("gives up after 60 seconds", async () => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 600));

      const out = await runWebSearch({ tavily_api_key: "sk-tav" });

      expect(out.error).toBe("Request timed out after 60 seconds.");
    });

    it("gives up when the turn is stopped", async () => {
      const controller = new AbortController();
      tavilyAnswer.mockImplementation(() => {
        controller.abort(new Error("turn stopped"));
        return undefined;
      });

      const out = await runWebSearch({ tavily_api_key: "sk-tav" }, undefined, controller.signal);

      expect(out.error).toContain("turn stopped");
    });

    it("returns an explicit error when tavily_api_key is missing", async () => {
      const out = await runWebSearch({ search_provider: "tavily" });

      expect(out.provider).toBe("tavily");
      expect(out.results).toEqual([]);
      expect(out.error).toMatch(/tavily_api_key/);
      expect(tavilyAnswer).not.toHaveBeenCalled();
    });
  });

  // ── SerpAPI adapter ───────────────────────────────────────────────────

  describe("serpapi adapter", () => {
    it("maps organic_results to the normalized shape", async () => {
      const payload = {
        organic_results: [
          { title: "S1", link: "https://example.com/x", snippet: "snip x" },
          { title: "S2", link: "https://example.com/y", snippet: "snip y" },
          // missing link → filtered out
          { title: "no-link" },
        ],
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify(payload), { status: 200 }),
      );

      const out = await runWebSearch({
        search_provider: "serpapi",
        serpapi_api_key: "sk-serp",
      });

      expect(out.error).toBeUndefined();
      expect(out.results).toEqual([
        { title: "S1", url: "https://example.com/x", content: "snip x" },
        { title: "S2", url: "https://example.com/y", content: "snip y" },
      ]);
    });

    it("returns error when serpapi_api_key is missing", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const out = await runWebSearch({ search_provider: "serpapi" });

      expect(out.provider).toBe("serpapi");
      expect(out.results).toEqual([]);
      expect(out.error).toMatch(/serpapi_api_key/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("propagates SerpAPI error payload as a tool-level error", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ error: "Invalid API key" }), { status: 200 }),
      );

      const out = await runWebSearch({
        search_provider: "serpapi",
        serpapi_api_key: "bad",
      });

      expect(out.results).toEqual([]);
      expect(out.error).toMatch(/Invalid API key/);
    });

    it("returns error on HTTP non-2xx", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("rate limit", { status: 429, statusText: "Too Many Requests" }),
      );

      const out = await runWebSearch({
        search_provider: "serpapi",
        serpapi_api_key: "sk-serp",
      });

      expect(out.results).toEqual([]);
      expect(out.error).toMatch(/HTTP 429/);
    });
  });

  // ── DuckDuckGo adapter ────────────────────────────────────────────────

  it("gives up the search request when the turn is stopped", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
      new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
      }),
    );
    const controller = new AbortController();
    const pending = webSearchTool.execute(
      { query: INPUT_QUERY, maxResults: null, searchDepth: null },
      { ...makeCtx({ search_provider: "duckduckgo" }), abortSignal: controller.signal },
    ) as Promise<{ results: unknown[]; error?: string }>;
    controller.abort(new Error("turn stopped"));
    const out = await pending;

    expect(out.results).toEqual([]);
    expect(out.error).toContain("turn stopped");
  });

  describe("duckduckgo adapter", () => {
    it("extracts Abstract + RelatedTopics into normalized results", async () => {
      const payload = {
        Heading: "Polyant",
        AbstractText: "A platform for AI assistants.",
        AbstractURL: "https://example.com/polyant",
        RelatedTopics: [
          { Text: "Topic A", FirstURL: "https://example.com/a" },
          { Text: "Topic B", FirstURL: "https://example.com/b" },
          { Topics: [/* nested group, ignored */] },
        ],
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify(payload), { status: 200 }),
      );

      const out = await runWebSearch({ search_provider: "duckduckgo" });

      expect(out.error).toBeUndefined();
      expect(out.results.length).toBeGreaterThanOrEqual(2);
      const urls = out.results.map((r: any) => r.url);
      expect(urls).toContain("https://example.com/polyant");
      expect(urls).toContain("https://example.com/a");
      expect(urls).toContain("https://example.com/b");
    });

    it("returns empty results without error when DDG has no data", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ Abstract: "", RelatedTopics: [] }), { status: 200 }),
      );

      const out = await runWebSearch({ search_provider: "duckduckgo" });

      expect(out.error).toBeUndefined();
      expect(out.results).toEqual([]);
    });

    it("returns error on HTTP non-2xx from DDG", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("server error", { status: 500, statusText: "Internal Server Error" }),
      );

      const out = await runWebSearch({ search_provider: "duckduckgo" });

      expect(out.results).toEqual([]);
      expect(out.error).toMatch(/HTTP 500/);
    });
  });

  // ── Audit logging ─────────────────────────────────────────────────────

  it("logs the chosen provider in the audit entry", async () => {
    tavilyAnswer.mockReturnValue(tavilyResults([]));

    await runWebSearch({
      search_provider: "tavily",
      tavily_api_key: "sk-tav",
    });

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "web.search",
        success: true,
        details: expect.objectContaining({ provider: "tavily" }),
      }),
    );
  });

  it("marks the audit entry as failed when the provider returns an error", async () => {
    const out = await runWebSearch({ search_provider: "serpapi" }); // missing key

    expect(out.error).toBeDefined();
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "web.search",
        success: false,
        details: expect.objectContaining({ provider: "serpapi" }),
      }),
    );
  });
});
