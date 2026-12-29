// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// A value that changes under URL and JSON encoding, so an encoded echo is caught too.
const SECRET = 'sk-live a91f/"Q';
const PLACEHOLDER = "{{skill_env.crm.TOKEN}}";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock("../../utils/safe-http.js", async (orig) => ({
  ...(await orig<typeof import("../../utils/safe-http.js")>()),
  safeFetch: (...a: unknown[]) => mockFetch(...a),
}));
vi.mock("../../instances/skill-env.store.js", () => ({
  getSkillEnvEntries: async () => [{ key: "TOKEN", value: SECRET, sensitive: true }],
}));
vi.mock("../../instances/instance-skills.store.js", () => ({
  filterServedSkillSlugs: async (_id: unknown, slugs: string[]) => new Set(slugs),
}));
vi.mock("../../instances/resolve-instance-id.js", () => ({ resolveInstanceId: async () => "uuid-instance" }));

import { buildTool } from "./registry.js";
import curlTool from "./curl.tool.js";
import httpTool from "./http-request.tool.js";
import { createAuditLogger } from "../../audit/audit-logger.js";
import { auditStore } from "../../audit/audit.store.js";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";
import { recordExchanges } from "../../request-path/exchange.store.js";
import { flushBufferedInsertQueues, initializeBufferedInsertQueues } from "../../utils/buffered-insert-queue.js";

const slug = asInstanceSlug("acme");
const rows: unknown[] = [];
let output = "";

beforeEach(() => {
  rows.length = 0;
  output = "";
  mockFetch.mockReset();
  initializeBufferedInsertQueues({ insert: () => ({ values: async (v: unknown[]) => void rows.push(...v) }) } as never);
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk) => ((output += String(chunk)), true));
  }
  vi.spyOn(console, "log").mockImplementation((...a) => void (output += a.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

async function call(def: typeof curlTool, input: Record<string, unknown>): Promise<string> {
  const built = buildTool(def, {
    instanceId: slug,
    audit: createAuditLogger(def.name, asInstanceUuid("uuid-instance")),
    secrets: {},
  } as never);
  const result = await (built.execute as (i: unknown) => Promise<unknown>)(input);
  await auditStore.flush();
  return JSON.stringify(result);
}

function expectNoSecret(...texts: string[]) {
  for (const text of texts) {
    expect(text).not.toContain("sk-live");
    expect(text).not.toContain("a91f");
  }
}

const echo = (url: URL) =>
  new Response(JSON.stringify({ url: url.toString(), token: SECRET }), {
    headers: { "content-type": "application/json", location: url.toString() },
  });

describe("sensitive skill variables never leave a tool call", () => {
  const curlInput = {
    url: `https://api.example.com/x?k=${PLACEHOLDER}`,
    headers: null,
    queryParams: { q: PLACEHOLDER },
    maxBodySize: null,
    timeoutMs: null,
  };
  const httpInput = {
    url: `https://api.example.com/${PLACEHOLDER}`,
    method: "POST",
    body: JSON.stringify({ t: "x" }),
    authStyle: null,
  };

  it.each([
    ["curl", curlTool, curlInput],
    ["httpRequest", httpTool, httpInput],
  ])("%s shows the placeholder in the result and the audit entry", async (_n, def, input) => {
    mockFetch.mockImplementation(async (url: URL) => echo(url));
    const result = await call(def as typeof curlTool, input);
    expect(result).toContain("skill_env.crm.TOKEN");
    expectNoSecret(result, JSON.stringify(rows), output);
    expect(rows).toHaveLength(1);
  });

  it.each([
    ["curl", curlTool, curlInput],
    ["httpRequest", httpTool, httpInput],
  ])("%s shows the placeholder in errors and logs", async (_n, def, input) => {
    mockFetch.mockImplementation(async (url: URL) => {
      throw new TypeError("fetch failed", { cause: new Error(`refused ${url} with ${SECRET}`) });
    });
    const result = await call(def as typeof curlTool, input);
    expect(output).toContain("skill_env.crm.TOKEN");
    expectNoSecret(result, JSON.stringify(rows), output);
  });

  it("keeps the value out of the model requests a tool's own call records", async () => {
    const asking = {
      ...curlTool,
      execute: async ({ url }: { url: string }) => {
        const request = { messages: [{ role: "user", content: `summarise ${url}` }] };
        const exchange = { stepIndex: 0, attempt: 1, status: 200, request, response: { text: url } };
        recordExchanges("log-id", { conversationId: "c" }, [exchange]);
        return { ok: true };
      },
    } as typeof curlTool;
    await call(asking, curlInput);
    await flushBufferedInsertQueues();
    expect(JSON.stringify(rows)).toContain("skill_env.crm.TOKEN");
    expectNoSecret(JSON.stringify(rows));
  });

  it("does not leak part of a value that the size limit cuts", async () => {
    mockFetch.mockImplementation(async () => new Response(`0123456789${SECRET}`));
    const result = await call(curlTool, { ...curlInput, maxBodySize: 10 + SECRET.length - 1 });
    expectNoSecret(result);
  });
});
