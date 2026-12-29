// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { defineTool } from "@polyant-ai/plugin-sdk";
import { safeFetch, truncateBody, pickHeaders, readTextCapped, requestSignal } from "../../utils/safe-http.js";
import { createLogger } from "../../utils/create-logger.js";

const log = createLogger();

const KEY_WITHHELD =
  "The API key was not sent because no allowed domains are configured for this agent.";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_SIZE = 16_384;

const INTERESTING_HEADERS = [
  "content-type",
  "content-length",
  "x-request-id",
  "x-ratelimit-remaining",
  "location",
];

/**
 * Walk an error's `cause` chain (Node 22 fetch nests the real failure inside
 * a generic `TypeError: fetch failed`) and produce a flat description.
 *
 * Returns:
 *  - message: the deepest cause's message — the actionable one to surface
 *  - code: error code from outer or deepest level (e.g. ENOTFOUND, ECONNREFUSED)
 *  - trace: full chain "OuterName: outer msg -> inner msg [code] -> ..."
 */
function describeFetchError(err: unknown): {
  message: string;
  code?: string;
  trace: string;
} {
  const top = err instanceof Error ? err : new Error(String(err));
  const formatNode = (e: Error): string => {
    const code = (e as { code?: string }).code;
    const head = e.name && e.name !== "Error" ? `${e.name}: ${e.message}` : e.message;
    return code ? `${head} [${code}]` : head;
  };

  const chain: string[] = [formatNode(top)];
  let current: unknown = (top as { cause?: unknown }).cause;
  let depth = 0;
  while (current && depth < 5) {
    if (current instanceof Error) {
      chain.push(formatNode(current));
      current = (current as { cause?: unknown }).cause;
    } else {
      chain.push(String(current));
      break;
    }
    depth += 1;
  }

  const deepest = chain[chain.length - 1];
  const message = deepest.replace(/\s*\[[A-Z_]+\]$/, "");
  const codeMatch = deepest.match(/\[([A-Z_]+)\]$/);
  const code = (top as { code?: string }).code ?? codeMatch?.[1];

  return {
    message,
    code,
    trace: chain.join(" -> "),
  };
}

export default defineTool({
  name: "httpRequest",
  description:
    "Execute an HTTP POST, PUT, PATCH or DELETE request to an external URL.\n" +
    "Use to integrate external systems via HTTP: webhooks, REST APIs, third-party services.\n" +
    "Auth is optional: pass authStyle 'bearer' or 'api-key' to inject the 'http_api_key' secret configured on the instance; it is sent only to the domains in the instance's allowlist. " +
    "If authStyle is omitted or the secret is missing, the request is sent without auth (useful for public webhooks).\n" +
    "Do NOT pass credentials in the body or URL — auth is managed by instance secrets.\n" +
    "Internal/private URLs are blocked (SSRF protection). Timeout 15s.\n" +
    "For GET requests use the `curl` tool. Returns HTTP status, body, and relevant headers.",
  summary: {
    "en-US": "Sends POST, PUT, PATCH or DELETE requests to external services.",
    "it-IT": "Invia richieste POST, PUT, PATCH o DELETE a servizi esterni.",
  },
  category: "integration",
  requiredSecrets: [
    {
      key: "http_api_key",
      type: "text",
      label: { "en-US": "HTTP API key", "it-IT": "Chiave API HTTP" },
      description: {
        "en-US": "Optional API key injected when 'authStyle' is set to 'bearer' or 'api-key'. Sent only when the allowed domains below are set. Leave empty for unauthenticated calls.",
        "it-IT": "Chiave API facoltativa, inviata quando 'authStyle' vale 'bearer' o 'api-key'. Inviata solo se i domini consentiti qui sotto sono impostati. Lasciala vuota per le chiamate senza autenticazione.",
      },
      optional: true,
    },
    {
      key: "http_allowed_domains",
      type: "text",
      sensitive: false,
      label: { "en-US": "HTTP allowed domains (allowlist)", "it-IT": "Domini HTTP consentiti (allowlist)" },
      description: {
        "en-US":
          "Optional comma-separated FQDN allowlist (e.g. 'api.example.com,hooks.partner.io'). When set, requests to any other hostname are blocked. Subdomains are allowed: an entry 'example.com' matches 'api.example.com' but NOT 'badexample.com'. Leave empty to allow any public host (SSRF gates still apply); the API key is then never sent.",
        "it-IT":
          "Elenco facoltativo di domini separati da virgola (es. 'api.example.com,hooks.partner.io'). Se impostato, le richieste verso qualsiasi altro host sono bloccate. I sottodomini sono ammessi: 'example.com' copre 'api.example.com' ma NON 'badexample.com'. Lascialo vuoto per consentire qualsiasi host pubblico (le protezioni SSRF restano attive); in quel caso la chiave API non viene mai inviata.",
      },
      optional: true,
    },
  ],
  inputExamples: [
    {
      label: "POST JSON to a webhook with bearer auth",
      input: {
        url: "https://hooks.example.com/trigger",
        method: "POST",
        body: '{"event":"new_lead","name":"Jane Doe"}',
        authStyle: "bearer",
      },
    },
    {
      label: "PATCH partial update with api-key",
      input: {
        url: "https://api.example.com/items/123",
        method: "PATCH",
        body: '{"status":"completed"}',
        authStyle: "api-key",
      },
    },
    {
      label: "POST to a public webhook (no auth)",
      input: {
        url: "https://webhook.site/abc-123",
        method: "POST",
        body: '{"test":true}',
        authStyle: null,
      },
    },
  ],
  parameters: z.object({
    // NOTE: we don't use z.string().url() because Zod emits `"format": "uri"`
    // in the JSON Schema, and OpenAI strict-mode tool calling rejects the tool
    // before invoking it (InputValidationError on the LLM side). The
    // http://|https:// prefix is validated at runtime in execute().
    // See CLAUDE.md → "Important Caveats".
    url: z
      .string()
      .describe("Destination URL. Must start with http:// or https:// (validated at runtime)."),
    method: z
      .enum(["POST", "PUT", "PATCH", "DELETE"])
      .describe("HTTP method: POST, PUT, PATCH, or DELETE"),
    // NOTE: body is a SERIALIZED JSON STRING, not a Zod object. Reason:
    // OpenAI strict-mode rejects `additionalProperties: {}` (unbounded)
    // emitted by z.record(z.string(), z.unknown()). Parsed at runtime in execute().
    // See CLAUDE.md → "Important Caveats" and strict-mode.test.ts.
    body: z
      .string()
      .describe(
        'JSON body to send, as a serialized string (e.g. \'{"event":"new_lead"}\'). Parsed at runtime.',
      ),
    // NOTE: authStyle is a plain nullable enum here (static, serializable). The
    // lenient coalescing ("" / "none" → null) that used to live in a
    // `z.preprocess` runs in execute() instead — a live-schema construct isn't
    // representable as static JSON Schema for serialized tools.
    authStyle: z
      .enum(["bearer", "api-key"])
      .nullable()
      .describe(
        "Optional auth style. 'bearer' adds 'Authorization: Bearer <key>', " +
        "'api-key' adds 'X-API-Key: <key>'. Leave null/omitted (or 'none') for no authentication.",
      ),
  }),
  execute: async (
    {
      url,
      method,
      body,
      authStyle: rawAuthStyle,
    }: {
      url: string;
      method: "POST" | "PUT" | "PATCH" | "DELETE";
      body: string;
      authStyle?: "bearer" | "api-key" | "none" | "" | null;
    },
    ctx,
  ) => {
      // Coalesce lenient auth-style inputs (moved from the former z.preprocess):
      // "", "none" (any case/whitespace) → null (no auth).
      const authStyle: "bearer" | "api-key" | null = (() => {
        if (typeof rawAuthStyle !== "string") return rawAuthStyle ?? null;
        const normalized = rawAuthStyle.trim().toLowerCase();
        return normalized === "" || normalized === "none"
          ? null
          : (rawAuthStyle as "bearer" | "api-key");
      })();
      const apiKey = ctx.secrets?.["http_api_key"];
      const start = Date.now();
      // Set when a key that was asked for stays behind: the result says why.
      let notice: { authNotice?: string } = {};

      // Runtime URL-prefix check (replaces Zod .url() — see note above).
      // Tools must not throw to the LLM: return a structured error object
      // consistent with the other error paths so the LLM can degrade/retry.
      if (!/^https?:\/\//i.test(url)) {
        return {
          error: "Invalid URL: must start with http:// or https://",
        };
      }

      // Runtime body parse (replaces z.record(z.string(), z.unknown()) — see schema note).
      let requestBody: unknown;
      try {
        requestBody = JSON.parse(body);
      } catch {
        return {
          error: "Invalid body: not a valid JSON string",
        };
      }

      try {
        const targetUrl = new URL(url);

        // Per-instance domain allowlist (opt-in). If the secret is set,
        // the request hostname must match an entry. Matching is case-insensitive
        // and allows subdomain suffix match with a leading-dot guard:
        //   entry "example.com" matches "example.com" and "api.example.com",
        //   but NOT "badexample.com".
        // The same allowlist decides every redirect hop.
        const rawAllowedDomains = ctx.secrets?.["http_allowed_domains"]?.trim();
        const allowed = rawAllowedDomains
          ? rawAllowedDomains.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0)
          : undefined;
        const hostAllowed = (u: URL): boolean => {
          const host = u.hostname.toLowerCase();
          return !allowed || allowed.some((entry) => host === entry || host.endsWith(`.${entry}`));
        };
        if (allowed) {
          if (!hostAllowed(targetUrl)) {
            ctx.audit.log({
              action: "integration.httpRequest",
              details: {
                url: targetUrl.toString(),
                method,
                decision: "blocked_by_allowlist",
              },
              success: false,
              error: "Hostname not in instance allowlist",
            });
            return { success: false, error: "Hostname not in instance allowlist" };
          }
        }

        // Build headers. The auth header is injected only when authStyle and the
        // secret are present and there is an allowlist: the model chooses the
        // URL, so without one the key could be sent to any host. Past the check
        // above the host is in the list, and safeFetch drops the header on a
        // redirect to another origin.
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        let authApplied: "bearer" | "api-key" | "none" = "none";
        if (authStyle && apiKey && !allowed) {
          notice = { authNotice: KEY_WITHHELD };
        } else if (authStyle === "api-key" && apiKey) {
          headers["X-API-Key"] = apiKey;
          authApplied = "api-key";
        } else if (authStyle === "bearer" && apiKey) {
          headers["Authorization"] = `Bearer ${apiKey}`;
          authApplied = "bearer";
        }

        // SSRF protection (block private/internal IPs, pin DNS) is applied by safeFetch.
        const response = await safeFetch(targetUrl, {
          method,
          headers,
          body: JSON.stringify(requestBody),
          signal: requestSignal(DEFAULT_TIMEOUT_MS, ctx.abortSignal),
        }, { allowRedirect: hostAllowed });

        // UTF-8 needs at most 4 bytes a character: this reads enough for
        // MAX_BODY_SIZE characters and never buffers the rest.
        const { text: rawBody, complete } = await readTextCapped(response, 4 * MAX_BODY_SIZE);
        const { body: trimmedBody, truncated: cut } = truncateBody(rawBody, MAX_BODY_SIZE);
        const truncated = cut || !complete;

        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(trimmedBody);
        } catch {
          parsedBody = trimmedBody;
        }

        const responseHeaders = pickHeaders(response.headers, INTERESTING_HEADERS);
        const durationMs = Date.now() - start;

        ctx.audit.log({
          action: "integration.httpRequest",
          details: {
            url: targetUrl.toString(),
            method,
            statusCode: response.status,
            authApplied,
            durationMs,
          },
          success: response.ok,
          ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
        });

        return {
          status: response.status,
          body: parsedBody,
          headers: responseHeaders,
          truncated,
          durationMs,
          ...notice,
        };
      } catch (err) {
        const durationMs = Date.now() - start;
        // Node 22 fetch wraps the real failure in `err.cause` — extract the
        // actionable cause + full trace for observability (DNS, ECONNREFUSED,
        // TLS, AbortError, ...).
        const detail = describeFetchError(err);
        log.error("http-request", `tool error [${method} ${url}]: ${detail.trace}`);
        ctx.audit.log({
          action: "integration.httpRequest",
          details: {
            url,
            method,
            durationMs,
            errorCode: detail.code,
            trace: detail.trace,
          },
          success: false,
          error: detail.message,
        });
        return {
          error: detail.message,
          ...(detail.code ? { errorCode: detail.code } : {}),
          cause: detail.trace,
          ...notice,
        };
      }
  },
});
