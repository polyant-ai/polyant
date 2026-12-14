// SPDX-License-Identifier: AGPL-3.0-or-later

import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Agent } from "undici";

import { safeFetch } from "./safe-http.js";

/**
 * These tests deliberately do NOT mock undici.
 *
 * The undici 8 upgrade broke the SSRF path in a way no mocked test could see:
 * an Agent from the npm undici passed as `dispatcher` to Node's *global* fetch
 * fails with `invalid onRequestStart method`, because Node 22 bundles undici
 * 6.21.2 and undici 8 removed the legacy handler wrappers. The existing tool
 * tests call `vi.mock("undici", ...)`, so they stayed green through a total
 * breakage of DNS pinning. Hence: real server, real socket, real undici.
 */

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/loop") {
      res.writeHead(302, { location: "/loop" });
      res.end();
      return;
    }
    if (req.url?.startsWith("/redirect/")) {
      const [, , status, destination] = req.url.split("/");
      res.writeHead(Number(status), { location: decodeURIComponent(destination!) });
      res.end();
      return;
    }
    if (req.url === "/inspect") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), authorization: req.headers.authorization, cookie: req.headers.cookie, apiKey: req.headers["x-api-key"] })));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`pinned-ok:${req.headers.host}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("safeFetch", () => {
  it("connects to the pinned address for a hostname that does not resolve", async () => {
    // The hostname is in the reserved .invalid TLD, so it can never resolve.
    // The request can therefore only succeed if the pinned lookup is applied —
    // which makes a false positive impossible.
    const response = await safeFetch(
      new URL(`http://pinned-target.invalid:${port}/`),
      { signal: AbortSignal.timeout(8000) },
      { resolve: async () => ({ address: "127.0.0.1", family: 4 }) },
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(`pinned-ok:pinned-target.invalid:${port}`);
  });

  it("closes the per-request agent once the request is done", async () => {
    const close = vi.spyOn(Agent.prototype, "close");
    const response = await safeFetch(
      new URL(`http://pinned-target.invalid:${port}/`),
      { signal: AbortSignal.timeout(8000) },
      { resolve: async () => ({ address: "127.0.0.1", family: 4 }) },
    );
    await response.text();

    expect(close).toHaveBeenCalled();
    close.mockRestore();
  });

  it("refuses a private address before opening any socket", async () => {
    await expect(
      safeFetch(new URL("http://10.0.0.1/"), { signal: AbortSignal.timeout(8000) }),
    ).rejects.toThrow(/^Blocked: private\/reserved IP/);
  });

  it("rejects a redirect to a private IP before contacting it", async () => {
    const resolve = vi.fn(async (url: URL) => {
      if (url.hostname === "10.0.0.1") throw new Error("Blocked private IP");
      return { address: "127.0.0.1", family: 4 as const };
    });
    await expect(safeFetch(new URL(`http://first.invalid:${port}/redirect/302/${encodeURIComponent("http://10.0.0.1/")}`), {}, { resolve })).rejects.toThrow("Blocked private IP");
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it.each([301, 302, 303, 307, 308])("applies redirect method and credential rules for %i", async (status) => {
    const destination = `http://second.invalid:${port}/inspect`;
    const response = await safeFetch(new URL(`http://first.invalid:${port}/redirect/${status}/${encodeURIComponent(destination)}`), {
      method: "POST", body: "payload", headers: { authorization: "secret", cookie: "session=secret", "x-api-key": "key", "content-type": "text/plain" },
    }, { resolve: async () => ({ address: "127.0.0.1", family: 4 }) });
    expect(await response.json()).toEqual({ method: status < 307 ? "GET" : "POST", body: status < 307 ? "" : "payload" });
  });

  it("refuses a redirect the caller does not allow, before resolving it", async () => {
    const resolve = vi.fn(async () => ({ address: "127.0.0.1", family: 4 as const }));
    const destination = `http://second.invalid:${port}/inspect`;
    await expect(safeFetch(new URL(`http://first.invalid:${port}/redirect/307/${encodeURIComponent(destination)}`),
      { method: "POST", body: "private" }, { resolve, allowRedirect: (u) => u.hostname === "first.invalid" })).rejects.toThrow("Redirect target not allowed");
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("limits redirect loops", async () => {
    await expect(safeFetch(new URL(`http://first.invalid:${port}/loop`), {}, { resolve: async () => ({ address: "127.0.0.1", family: 4 }) })).rejects.toThrow("Too many redirects");
  });
});
