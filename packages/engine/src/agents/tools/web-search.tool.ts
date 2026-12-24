// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import type { ToolContext } from "./registry.js";
import { auditFailure } from "./shared/audit-failure.js";
import { auditPreview } from "../../audit/audit-logger.js";
import { requestSignal, safeFetch } from "../../utils/safe-http.js";

const SUPPORTED_PROVIDERS = ["tavily", "serpapi", "duckduckgo"] as const;
type SearchProvider = (typeof SUPPORTED_PROVIDERS)[number];

const DEFAULT_PROVIDER: SearchProvider = "tavily";
const FETCH_TIMEOUT_MS = 10_000;
/** An advanced Tavily search reads the pages it finds and can take tens of seconds. */
const TAVILY_TIMEOUT_MS = 60_000;

interface SearchResult {
  title: string;
  url: string;
  content: string;
  score?: number;
}

interface SearchInput {
  query: string;
  maxResults: number | null;
  searchDepth: "basic" | "advanced" | null;
}

interface ProviderOutput {
  results: SearchResult[];
  error?: string;
}

export default defineTool({
  name: "webSearch",
  description:
    "Search for up-to-date information on the web via a configurable search engine.\n" +
    "Use when information is not present in the knowledge base or memories: recent news, public data, technical documentation, market prices.\n" +
    "Do NOT use to search information already in the knowledge base — use searchKnowledge first.\n" +
    "Do NOT use to access specific URLs — use curl.\n" +
    "Returns title, URL, snippet, and (when available) a relevance score for each result.\n" +
    "The search backend is configured per-instance (Tavily, SerpAPI, or DuckDuckGo) — you do not choose it.\n" +
    "Caveat: searchDepth 'advanced' is slower but more accurate; 'basic' is sufficient for simple queries. Some providers ignore searchDepth.",
  summary: {
    "en-US": "Searches the web for up-to-date information.",
    "it-IT": "Cerca sul web informazioni aggiornate.",
  },
  category: "research",
  requiredSecrets: [
    {
      key: "search_provider",
      type: "select",
      choices: [...SUPPORTED_PROVIDERS],
      label: { "en-US": "Search provider", "it-IT": "Motore di ricerca" },
      description: {
        "en-US":
          "Search backend used by webSearch for this agent. Tavily/SerpAPI need the matching API key; DuckDuckGo is free but limited (Instant Answers only).",
        "it-IT":
          "Il servizio di ricerca usato da webSearch per questo agente. Tavily e SerpAPI richiedono la loro chiave API; DuckDuckGo è gratuito ma limitato (solo Instant Answers).",
      },
      optional: true,
    },
    {
      key: "tavily_api_key",
      type: "text",
      label: { "en-US": "Tavily API key", "it-IT": "Chiave API Tavily" },
      description: { "en-US": "Required only when the provider is 'tavily'.", "it-IT": "Serve solo se il motore è 'tavily'." },
      optional: true,
    },
    {
      key: "serpapi_api_key",
      type: "text",
      label: { "en-US": "SerpAPI API key", "it-IT": "Chiave API SerpAPI" },
      description: { "en-US": "Required only when the provider is 'serpapi'.", "it-IT": "Serve solo se il motore è 'serpapi'." },
      optional: true,
    },
  ],
  inputExamples: [
    {
      label: "Deep search",
      input: { query: "GDPR regulation updates 2026", maxResults: 10, searchDepth: "advanced" },
    },
  ],
  parameters: z.object({
    query: z.string().describe("The search query"),
    maxResults: z
      .number()
      .nullable()
      .describe("Maximum number of results (default: 5). Pass null for default."),
    searchDepth: z
      .enum(["basic", "advanced"])
      .nullable()
      .describe("Search depth: 'basic' for fast results, 'advanced' for deep search. Pass null for default. Honored only by Tavily."),
  }),
  execute: async (input: SearchInput, ctx: ToolContext) => {
      const provider = resolveProvider(ctx.secrets?.search_provider);
      try {
        const { results, error } = await dispatchSearch(provider, ctx, input);
        ctx.audit.log({
          action: "web.search",
          details: {
            provider,
            query: auditPreview(input.query),
            resultCount: results.length,
            topDomains: topDomainsOf(results),
            ...(error ? { providerError: auditPreview(error) } : {}),
          },
          success: !error,
          ...(error ? { error } : {}),
        });
        return error
          ? { query: input.query, provider, results, error }
          : { query: input.query, provider, results };
      } catch (err) {
        const message = auditFailure(ctx, "web.search", { provider, query: auditPreview(input.query) }, err, `webSearch tool (${provider})`);
        return { query: input.query, provider, results: [], error: message };
      }
    },
});

function resolveProvider(raw: string | undefined): SearchProvider {
  if (!raw) return DEFAULT_PROVIDER;
  const normalized = raw.toLowerCase().trim();
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as SearchProvider)
    : DEFAULT_PROVIDER;
}

function topDomainsOf(results: SearchResult[]): string[] {
  return results.slice(0, 5).map((r) => {
    try {
      return new URL(r.url).hostname;
    } catch {
      return r.url;
    }
  });
}

async function dispatchSearch(
  provider: SearchProvider,
  ctx: ToolContext,
  input: SearchInput,
): Promise<ProviderOutput> {
  switch (provider) {
    case "tavily":
      return searchTavily(ctx, input);
    case "serpapi":
      return searchSerpapi(ctx, input);
    case "duckduckgo":
      return searchDuckduckgo(ctx, input);
  }
}

interface TavilyResponse {
  results: SearchResult[];
}

async function searchTavily(ctx: ToolContext, input: SearchInput): Promise<ProviderOutput> {
  const apiKey = ctx.secrets?.tavily_api_key;
  if (!apiKey) {
    return {
      results: [],
      error: "Tavily provider selected but 'tavily_api_key' is not configured for this instance.",
    };
  }
  try {
    const res = await safeFetch(new URL("https://api.tavily.com/search"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query: input.query,
        max_results: input.maxResults ?? 5,
        search_depth: input.searchDepth ?? "basic",
      }),
      signal: requestSignal(TAVILY_TIMEOUT_MS, ctx.abortSignal),
    });
    if (!res.ok) throw new Error(tavilyError(res.status, await res.text()));
    const { results } = (await res.json()) as TavilyResponse;
    return { results: results.map(({ title, url, content, score }) => ({ title, url, content, score })) };
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`Request timed out after ${TAVILY_TIMEOUT_MS / 1000} seconds.`, { cause: err });
    }
    throw err;
  }
}

/** The reason Tavily gives in the body, or the status and the body when it gives none. */
function tavilyError(status: number, body: string): string {
  try {
    const reason = (JSON.parse(body) as { detail?: { error?: unknown } } | null)?.detail?.error;
    if (typeof reason === "string" && reason) return reason;
  } catch {
    // Not JSON: a proxy or gateway answered instead of Tavily.
  }
  return `${status} Error: ${body}`;
}

interface SerpapiResponse {
  organic_results?: Array<{ title?: string; link?: string; snippet?: string }>;
  error?: string;
}

async function searchSerpapi(ctx: ToolContext, input: SearchInput): Promise<ProviderOutput> {
  const apiKey = ctx.secrets?.serpapi_api_key;
  if (!apiKey) {
    return {
      results: [],
      error: "SerpAPI provider selected but 'serpapi_api_key' is not configured for this instance.",
    };
  }
  const params = new URLSearchParams({
    engine: "google",
    q: input.query,
    api_key: apiKey,
    num: String(input.maxResults ?? 5),
  });
  const res = await fetch(`https://serpapi.com/search?${params}`, {
    signal: requestSignal(FETCH_TIMEOUT_MS, ctx.abortSignal),
  });
  if (!res.ok) {
    return { results: [], error: `SerpAPI HTTP ${res.status}: ${res.statusText}` };
  }
  const data = (await res.json()) as SerpapiResponse;
  if (data.error) {
    return { results: [], error: `SerpAPI error: ${data.error}` };
  }
  const organic = data.organic_results ?? [];
  return {
    results: organic
      .filter((r) => r.link && r.title)
      .map((r) => ({
        title: r.title ?? "",
        url: r.link ?? "",
        content: r.snippet ?? "",
      })),
  };
}

interface DuckduckgoResponse {
  Abstract?: string;
  AbstractText?: string;
  AbstractURL?: string;
  Heading?: string;
  RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Topics?: unknown[] }>;
}

/**
 * DuckDuckGo Instant Answer API — free, no API key. Returns only curated "instant
 * answers" (Wikipedia infoboxes, disambiguations, calculators) — NOT a full web
 * search. Use only as a budget fallback; expect very limited result sets.
 */
async function searchDuckduckgo(ctx: ToolContext, input: SearchInput): Promise<ProviderOutput> {
  const params = new URLSearchParams({
    q: input.query,
    format: "json",
    no_html: "1",
    skip_disambig: "1",
  });
  const res = await fetch(`https://api.duckduckgo.com/?${params}`, {
    signal: requestSignal(FETCH_TIMEOUT_MS, ctx.abortSignal),
  });
  if (!res.ok) {
    return { results: [], error: `DuckDuckGo HTTP ${res.status}: ${res.statusText}` };
  }
  const data = (await res.json()) as DuckduckgoResponse;
  const results: SearchResult[] = [];

  const abstractText = data.AbstractText ?? data.Abstract;
  if (abstractText && data.AbstractURL) {
    results.push({
      title: data.Heading ?? abstractText.slice(0, 80),
      url: data.AbstractURL,
      content: abstractText,
    });
  }

  for (const topic of data.RelatedTopics ?? []) {
    if (topic.FirstURL && topic.Text) {
      results.push({
        title: topic.Text.slice(0, 80),
        url: topic.FirstURL,
        content: topic.Text,
      });
    }
    if (results.length >= (input.maxResults ?? 5)) break;
  }

  return { results: results.slice(0, input.maxResults ?? 5) };
}
