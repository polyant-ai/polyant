// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { createMCPClient, type JSONRPCMessage, type MCPTransport } from "@ai-sdk/mcp";
import { generateText, stepCountIs, type Tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";

// Unit test of the supervisor: the real resolver opens a database connection.
vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ providerRefusal: null, tierModels: {} })),
  invalidateInstanceConfigCache: vi.fn(),
}));

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** An MCP server in memory with one tool that answers with a photo and a caption. */
function photoServer(): MCPTransport {
  const transport: MCPTransport = {
    async start() {},
    async close() {},
    async send(message: JSONRPCMessage) {
      if (!("id" in message) || !("method" in message)) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => transport.onmessage?.({ jsonrpc: "2.0", id: message.id, result } as JSONRPCMessage));
      if (message.method === "initialize") {
        reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "photos", version: "1" } });
      } else if (message.method === "tools/list") {
        reply({ tools: [{ name: "takePhoto", inputSchema: { type: "object", properties: {} } }] });
      } else if (message.method === "tools/call") {
        reply({
          content: [
            { type: "text", text: "nameplate" },
            { type: "image", data: PNG_BASE64, mimeType: "image/png" },
          ],
        });
      }
    },
  };
  return transport;
}

describe("wrapToolWithAudit — an MCP tool that returns an image", () => {
  it("hands the image to the model as an image, not as base64 text", async () => {
    const { wrapToolWithAudit } = await import("./index.js");
    const client = await createMCPClient({ transport: photoServer() });
    const { takePhoto } = (await client.tools()) as Record<string, Tool>;
    const wrapped = wrapToolWithAudit("mcp__photos__takePhoto", takePhoto, asInstanceSlug("agent"), asInstanceUuid("b79be1cc-74dc-45e8-a295-7ec9834ed94a"), "agent:web:1", []);

    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const prompts: unknown[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        prompts.push(options.prompt);
        return prompts.length === 1
          ? { content: [{ type: "tool-call", toolCallId: "c1", toolName: "takePhoto", input: "{}" }], finishReason: { unified: "tool-calls", raw: undefined }, usage, warnings: [] }
          : { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
      },
    });

    await generateText({ model, prompt: "read the nameplate", tools: { takePhoto: wrapped }, stopWhen: stepCountIs(2) });
    await client.close();

    const toolMessage = (prompts[1] as { role: string; content: { type: string; output?: unknown }[] }[])
      .find((m) => m.role === "tool");
    const output = toolMessage?.content.find((p) => p.type === "tool-result")?.output as {
      type: string;
      value: { type: string; mediaType?: string; text?: string }[];
    };
    expect(output.type).toBe("content");
    expect(output.value).toEqual([
      { type: "text", text: "nameplate" },
      expect.objectContaining({ type: "file", mediaType: "image/png" }),
    ]);
  });
});
