// SPDX-License-Identifier: AGPL-3.0-or-later

import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isStepCount, simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { buildLangSmithProviderOptions, getClient, tracedGenerateText, tracedStreamText } from "./langsmith.js";

/*
  What LangSmith receives for a traced call, read from the requests the real
  library sends. Only the model and `fetch` are fakes.
*/

const config = { apiKey: "ls-fake-key-for-tests", project: "trace-project", region: "eu", workspaceId: "ws-1" } as const;
const context = { conversationId: "conv-1", instanceId: "agent-1" };

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const toolCall = { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"q":"x"}' } as const;
const finish = (unified: "stop" | "tool-calls") => ({ unified, raw: undefined });

const requests: { url: string; headers: Headers; body: string }[] = [];

async function bodyText(body: RequestInit["body"]): Promise<string> {
  if (body == null) return "";
  const bytes = Buffer.from(await new Response(body).arrayBuffer());
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString("utf8");
}

beforeEach(() => {
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers), body: await bodyText(init?.body) });
    return Response.json({});
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function callParams(model: MockLanguageModelV4) {
  return {
    model,
    messages: [{ role: "user" as const, content: "question-text" }],
    tools: { lookup: tool({ inputSchema: z.object({ q: z.string() }), execute: async () => "tool-answer" }) },
    stopWhen: isStepCount(2),
    providerOptions: {
      openai: { store: false },
      langsmith: buildLangSmithProviderOptions(config, context),
    },
  } as never;
}

async function sentTrace(): Promise<string> {
  await getClient(config).awaitPendingTraceBatches();
  const sent = requests.map((r) => `${r.url}\n${r.body}`).join("\n");
  // The run went out, whole, to the project, region and workspace asked for.
  for (const part of ["trace-project", "question-text", "tool-answer", "final-answer", "lookup", "conv-1", "agent-1"]) {
    expect(sent).toContain(part);
  }
  expect(requests.every((r) => r.url.startsWith("https://eu.api.smith.langchain.com/"))).toBe(true);
  const runs = requests.filter((r) => r.body !== "");
  expect(runs.every((r) => r.headers.get("x-api-key") === config.apiKey)).toBe(true);
  expect(runs.every((r) => r.headers.get("x-tenant-id") === "ws-1")).toBe(true);
  return sent;
}

describe("the trace sent to LangSmith", () => {
  it("records a generated answer without the key or the client", async () => {
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        step++ === 0
          ? { content: [toolCall], finishReason: finish("tool-calls"), usage, warnings: [] }
          : { content: [{ type: "text", text: "final-answer" }], finishReason: finish("stop"), usage, warnings: [] },
    });

    const result = await tracedGenerateText(callParams(model));
    expect(result.text).toBe("final-answer");

    const sent = await sentTrace();
    expect(sent).not.toContain(config.apiKey);
    expect(sent).not.toContain('"langsmith":');
    expect(sent).toContain('"openai":{"store":false}');
  });

  it("records a streamed answer without the key or the client", async () => {
    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream<StreamPart>({
          chunks:
            step++ === 0
              ? [toolCall, { type: "finish", finishReason: finish("tool-calls"), usage }]
              : [
                  { type: "text-start", id: "t" },
                  { type: "text-delta", id: "t", delta: "final-answer" },
                  { type: "text-end", id: "t" },
                  { type: "finish", finishReason: finish("stop"), usage },
                ],
        }),
      }),
    });

    const result = await tracedStreamText(callParams(model));
    expect(await result.text).toBe("final-answer");

    const sent = await sentTrace();
    expect(sent).not.toContain(config.apiKey);
    expect(sent).not.toContain('"langsmith":');
  });
});
