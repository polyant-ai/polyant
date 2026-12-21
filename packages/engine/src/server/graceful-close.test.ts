// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shutdown must finish even while a client holds a response open. Over real
 * HTTP, because the bug lives in how Node's `server.close()` waits: it stops
 * accepting connections and then waits for every open one, and an SSE stream
 * never ends on its own. `app.close()` hung on it, so nothing after it in the
 * shutdown sequence (audit flush, channel shutdown) ever ran until SIGKILL.
 */

import "reflect-metadata";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Controller, Get, Module, Res, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Response } from "express";
import { closeHttpServer, runShutdownSteps } from "./graceful-close.js";

let requestStarted: () => void;
let requestCanFinish: Promise<void>;

@Controller()
class HeldController {
  /** Like the activity stream: headers out, then silence, never ends. */
  @Get("held")
  held(@Res() res: Response): void {
    res.setHeader("Content-Type", "text/event-stream");
    res.flushHeaders();
    res.write(": connected\n\n");
  }

  /** Like a chat turn: in flight for a while, then completes. */
  @Get("slow")
  async slow(@Res() res: Response): Promise<void> {
    requestStarted();
    await requestCanFinish;
    res.json({ done: true });
  }
}

@Module({ controllers: [HeldController] })
class HeldModule {}

let app: INestApplication | undefined;

async function start(): Promise<number> {
  app = await NestFactory.create(HeldModule, { logger: false });
  await app.listen(0, "127.0.0.1");
  return Number(new URL(await app.getUrl()).port);
}

afterEach(async () => {
  app?.getHttpServer().closeAllConnections();
  app = undefined;
});

/** Open a request and resolve once response headers arrive; `ended` settles when the socket closes. */
function open(port: number, path: string) {
  let body = "";
  let resolveEnded: (value: { status: number; body: string }) => void = () => {};
  const ended = new Promise<{ status: number; body: string }>((resolve) => { resolveEnded = resolve; });
  const headers = new Promise<void>((resolve) => {
    // `agent: false` sends `Connection: close`. With the default keep-alive
    // agent, the finished request left an idle socket that server.close()
    // waited out for about the keep-alive timeout (5 s): 4 s of this file's
    // run, and close enough to the 5 s grace below to race it under load.
    const req = http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("close", () => resolveEnded({ status: res.statusCode ?? 0, body }));
      resolve();
    });
    req.on("error", () => resolveEnded({ status: 0, body }));
  });
  return { headers, ended };
}

describe("closeHttpServer", () => {
  it("returns within the grace period while a stream is still open, and drops the stream", async () => {
    const port = await start();
    const stream = open(port, "/held");
    await stream.headers;

    // Waiting on the stream would never return; the grace is what ends it.
    const outcome = await closeHttpServer(app!, 200);

    expect(outcome.forced).toBe(true);
    await expect(stream.ended).resolves.toMatchObject({ status: 200 });
  });

  it("lets a request already in flight finish inside the grace period", async () => {
    const port = await start();
    const started = new Promise<void>((resolve) => { requestStarted = resolve; });
    let finish!: () => void;
    requestCanFinish = new Promise<void>((resolve) => { finish = resolve; });
    const turn = open(port, "/slow");
    await started;

    const closing = closeHttpServer(app!, 5_000);
    try {
      await vi.waitFor(() => expect(app!.getHttpServer().listening).toBe(false));
    } finally {
      finish();
    }
    await expect(closing).resolves.toEqual({ forced: false });
    await expect(turn.ended).resolves.toEqual({ status: 200, body: '{"done":true}' });
  });

  it("returns at once when nothing is connected", async () => {
    await start();

    // A grace far longer than the test timeout: waiting it out would fail the test.
    const outcome = await closeHttpServer(app!, 60_000);

    expect(outcome.forced).toBe(false);
  });
});

describe("runShutdownSteps", () => {
  it("runs every later step when one rejects, and names the one that failed", async () => {
    const ran: string[] = [];
    const errors: unknown[][] = [];
    const failed = await runShutdownSteps(
      [
        { name: "schedulers", run: () => void ran.push("schedulers") },
        {
          name: "trace store",
          run: async () => {
            ran.push("trace store");
            throw new Error("connection terminated");
          },
        },
        { name: "sync throw", run: () => { ran.push("sync throw"); throw new Error("boom"); } },
        { name: "file logger", run: () => void ran.push("file logger") },
      ],
      { error: (...args: unknown[]) => void errors.push(args) },
    );

    expect(ran).toEqual(["schedulers", "trace store", "sync throw", "file logger"]);
    expect(failed).toEqual(["trace store", "sync throw"]);
    expect(errors.map((e) => String(e[0]))).toEqual([
      expect.stringContaining("trace store"),
      expect.stringContaining("sync throw"),
    ]);
  });

  it("waits for each step before starting the next", async () => {
    const ran: string[] = [];
    await runShutdownSteps([
      { name: "slow", run: () => new Promise<void>((resolve) => setTimeout(() => { ran.push("slow"); resolve(); }, 20)) },
      { name: "after", run: () => void ran.push("after") },
    ]);
    expect(ran).toEqual(["slow", "after"]);
  });
});
