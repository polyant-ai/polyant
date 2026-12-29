// SPDX-License-Identifier: AGPL-3.0-or-later

import "reflect-metadata";
import { installFileLogger, shutdownFileLogger } from "./utils/file-logger.js";
import { setLogContactKey } from "./utils/redact-log-contacts.js";
import { config, placeholderSecretWarnings } from "./config.js";

setLogContactKey(config.encryption.key);
installFileLogger();

import { retiredEnvironmentWarnings } from "./config-retired.js";
import { db } from "./database/client.js";
import { initAIGateway, shutdown as shutdownGateway } from "./ai-gateway/index.js";
import { initMemory } from "./memory/index.js";
import { startStuckDocumentSweep } from "./knowledge/stuck-document-sweep.js";
import { handleMessage } from "./message-handler.js";
import { handleMessageStream } from "./message-handler.stream.js";
import { channelManager } from "./channels/channel-manager.js";
import { listAllInstances } from "./instances/store.js";
import { isAgentActive } from "./instances/agent-status.js";
import { startServer } from "./server/main.js";
import { closeHttpServer, runShutdownSteps, HTTP_SHUTDOWN_GRACE_MS } from "./server/graceful-close.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import { closeActivityStreams } from "./activity-stream/activity-stream.controller.js";
import { loadAllTools, getToolRegistry } from "./agents/tools/registry.js";
import { loadAllHooks } from "./hooks/hook-loader.js";
import { syncToolsToDb } from "./agents/tools/tools-sync.js";
import { initializeBufferedInsertQueues, shutdownBufferedInsertQueues } from "./utils/buffered-insert-queue.js";
import { seedInitialAdmin } from "./users/seed.js";
import { schedulerService } from "./scheduled-tasks/scheduler.service.js";
import { roomScheduler } from "./room/room-scheduler.js";
import { closeMcpClientPool } from "./agents/tools/mcp/mcp-client-pool.js";
import { createLogger } from "./utils/create-logger.js";

const log = createLogger();

/**
 * Format `postgresql://user:password@host:port/db` as `db @ host:port (user)`
 * for the boot summary. The password is NEVER included. Falls back to the
 * raw URL with the password masked if parsing fails.
 */
function formatDbTarget(databaseUrl: string): string {
  try {
    const u = new URL(databaseUrl);
    const dbName = u.pathname.replace(/^\//, "") || "(default)";
    const port = u.port || "5432";
    const user = u.username ? ` (${decodeURIComponent(u.username)})` : "";
    return `${dbName} @ ${u.hostname}:${port}${user}`;
  } catch {
    // Last-resort masking — never let a raw password reach stdout.
    return databaseUrl.replace(/:\/\/([^:]+):[^@]+@/, "://$1:****@");
  }
}

/** Run a boot step whose failure must not stop the boot: log it and carry on. */
async function nonFatal(label: string, run: () => Promise<unknown>, withStack = false): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (withStack) console.error(label, fatalDetail(err));
    else log.error("boot", label, err);
  }
}

// ---------------------------------------------------------------------------
// main()
// ---------------------------------------------------------------------------

async function main() {
  console.log("Polyant starting...");
  for (const warning of [...retiredEnvironmentWarnings(), ...placeholderSecretWarnings()]) log.warn("boot", warning);

  // 1. Initialize AI Gateway (logging + LangSmith) + Trace Store
  initAIGateway(db);
  initializeBufferedInsertQueues(db);

  // 1b. Load tool registry (auto-discover *.tool.ts files)
  await loadAllTools();
  log.info("boot", "Tool registry loaded");

  // 1b-0. Load hook function registry (auto-discover *.hook.ts files)
  await loadAllHooks();
  log.info("boot", "Hook function registry loaded");


  // 1b-ii. Sync tool registry to DB
  await syncToolsToDb();
  log.info("boot", "Tool registry synced to DB");

  // The remaining boot steps touch the database independently of each other and of the
  // tool registry, so they run together.
  const [, pgvectorStatus, stopStuckDocumentSweep] = await Promise.all([
    // Seed initial platform admin if the users table is empty (idempotent), so the
    // system is "ready for first access" the moment the server is up.
    nonFatal("[users] Initial admin seed failed:", () => seedInitialAdmin(), true),
    // Initialize memory layer (pgvector).
    initMemory(),
    // Fail knowledge documents whose ingestion died with its process, now and
    // periodically after.
    startStuckDocumentSweep(),
    // Room events a dead process left in processing have no boot step: a cycle
    // may be running them right now. The room tick requeues them once
    // their lease has expired.
  ]);

  // 4. Start NestJS HTTP server (OpenAI-compatible API)
  const nestApp = await startServer(handleMessage, handleMessageStream);

  // 5. Start per-instance channel adapters from DB.
  channelManager.setMessageHandler(handleMessage);

  const allInstances = await listAllInstances();
  for (const inst of allInstances) {
    if (isAgentActive(inst)) {
      channelManager.startAllForInstance(inst.slug).catch((err) => {
        log.error("boot", `Failed to start channels for instance "${inst.slug}" — skipping`, err);
      });
    }
  }

  // 6. Start scheduled task scheduler
  schedulerService.initialize(handleMessage);
  await schedulerService.start();

  // 7. Start room scheduler
  roomScheduler.start();

  const activeChannels = channelManager.getActiveChannels();

  // Build the boot summary. Keep it compact (5-7 lines) and STRIP any password
  // from the connection string before printing — config.postgres.databaseUrl
  // is the raw form `postgresql://user:password@host:port/db`.
  const dbTarget = formatDbTarget(config.postgres.databaseUrl);
  const allTools = Array.from(getToolRegistry().values());
  const harnessTools = allTools.filter((t) => t.harness).length;

  console.log("\nPolyant ready!");
  console.log(`Database:       ${dbTarget}`);
  console.log(`pgvector:       ${pgvectorStatus}`);
  console.log(`Tools registered: ${allTools.length} (${harnessTools} harness)`);
  console.log(`Active channels: ${activeChannels.length > 0 ? activeChannels.map((c) => `${c.instanceSlug}:${c.channelType}`).join(", ") : "none"}`);
  console.log(`HTTP API:       http://localhost:${config.server.port}/v1`);
  console.log(`Admin panel:    open the web package separately (default :3000)`);

  // Graceful shutdown. The steps run in order and each on its own (see
  // `runShutdownSteps`), so one that fails cannot keep the process alive.
  const shutdown = async () => {
    log.info("boot", "Shutting down...");
    let failed: string[] = [];
    try {
      failed = await runShutdownSteps([
        {
          // First: a tick during the HTTP grace period below would start a turn
          // nothing waits for, cut mid-run by the exit.
          name: "schedulers",
          run: () => {
            schedulerService.shutdown();
            roomScheduler.shutdown();
            stopStuckDocumentSweep();
          },
        },
        {
          // Activity streams never end on their own, so the HTTP server would wait
          // on them for good: end them first. Anything else still open (a turn
          // streaming its reply) gets a bounded grace period, so the flushes and
          // shutdowns below always run before the platform kills the process.
          // Turns a webhook already acknowledged (Telegram, Slack, Twilio, event
          // webhooks) are no longer open requests, and their sender will not retry
          // them; Room cycles and scheduled-task runs already started have no request
          // at all. Wait for those within the same grace period. One still running
          // after it is cut, and its lease lets a later tick take it up.
          name: "HTTP server and background turns",
          run: async () => {
            const streams = closeActivityStreams();
            const [{ forced }, background] = await Promise.all([
              closeHttpServer(nestApp),
              drainBackgroundTurns(HTTP_SHUTDOWN_GRACE_MS),
            ]);
            log.info("boot", `HTTP server closed (${streams} activity stream(s) ended${forced ? ", in-flight requests cut after the grace period" : ""})`);
            if (background.pending > 0) {
              log.warn("boot", `${background.pending} background turn(s) still running after the grace period; they are cut off`);
            }
          },
        },
        { name: "channels", run: () => channelManager.shutdownAll() },
        { name: "MCP client pool", run: () => closeMcpClientPool() },
        { name: "buffered log writers", run: () => shutdownBufferedInsertQueues() },
        { name: "AI gateway", run: () => shutdownGateway() },
        { name: "file logger", run: () => shutdownFileLogger() },
      ]);
    } finally {
      process.exit(failed.length > 0 ? 1 : 0);
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Log an error's message + stack but NOT its custom fields: driver-level errors
// (pg, AWS SDK, fetch) routinely carry the connection string, config or headers on
// the error object, and these two handlers log whatever reaches the top of the process.
function fatalDetail(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

// Prevent unhandled rejections from crashing the process (e.g. async adapter failures)
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (non-fatal):", fatalDetail(reason));
});

main().catch((err) => {
  console.error("Fatal error:", fatalDetail(err));
  process.exit(1);
});
