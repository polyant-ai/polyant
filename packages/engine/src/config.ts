// SPDX-License-Identifier: AGPL-3.0-or-later

import dotenv from "dotenv";
import { existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// .env: first in package root (packages/engine/), then in monorepo root
const packageEnv = resolve(__dirname, "../.env");
const monorepoEnv = resolve(__dirname, "../../../.env");

if (existsSync(packageEnv)) {
  dotenv.config({ path: packageEnv, quiet: true });
} else if (existsSync(monorepoEnv)) {
  dotenv.config({ path: monorepoEnv, quiet: true });
} else {
  dotenv.config({ quiet: true });
}

/**
 * `VAR=` in a `.env` file arrives as `""`, never `undefined` — and Zod's
 * `.optional()` accepts only `undefined`, while `.default()` fires only on
 * `undefined`. So an input the sample documents as skippable ("Leave empty for
 * no promotion") was either rejected outright or silently coerced to a wrong
 * value: `Number("")` is `0`, so `THROTTLE_TTL_MS=` meant a zero-length window,
 * and an empty string where a URL was expected made its parser throw.
 *
 * Mapping `""` → `undefined` across the WHOLE input is the fix, not a per-field
 * whitelist: a whitelist has to be extended by whoever adds the next optional
 * var, and that is precisely the person who does not know the trap exists.
 *
 * Arrays pass through untouched — `plugins.dirs` is already split and filtered
 * before it reaches here, and an empty entry there is a different question.
 */
function stripEmptyStrings(value: unknown): unknown {
  if (value === "") return undefined;
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        stripEmptyStrings(entry),
      ]),
    );
  }
  return value;
}

/**
 * The value `infra/` seeds the secret with until an operator sets one. It is
 * published, so it authenticates nobody. The panel keeps its own copy in
 * `packages/web/src/lib/internal-secret.ts`.
 */
const PLACEHOLDER_INTERNAL_SECRET = "REPLACE_ME_OPTIONAL_FOR_LOCAL_ACCOUNTS";

const configSchema = z.preprocess(stripEmptyStrings, z.object({
  // Database
  postgres: z.object({
    databaseUrl: z.string(),
    /**
     * TLS to Postgres. Only the literal `"true"` enables it.
     *
     * NOT `z.coerce.boolean()`, which is `Boolean(value)` and so treats
     * `"false"`, `"0"` and `"no"` as TRUE — the natural way to switch this off
     * used to switch it on, contradicting `.env.example`. The `trustProxy`
     * comment below already documents the same trap.
     *
     * CAVEAT: enabling this gives TLS WITHOUT certificate verification
     * (`database/client.ts` passes `rejectUnauthorized: false`), so it defeats a
     * passive listener but not an active MITM. Noted in `.env.example`;
     * verifying the chain needs a CA bundle this config does not take yet.
     */
    ssl: z
      .enum(["true", "false"])
      .default("false")
      .transform((v): boolean => v === "true"),
    /**
     * Connections of the main pool: the message pipeline, the API, the jobs.
     * 10 is what postgres.js defaults to, and what this pool always used.
     */
    poolMax: z.coerce.number().int().min(1).default(10),
    /**
     * A separate, smaller pool for analytics and dashboard reads, so heavy
     * aggregates queue among themselves instead of taking the connections a
     * conversation turn waits for. Measured: 50 panel users on the shared pool
     * raised a turn's p95 overhead from 270 ms to 1 s.
     *
     * 6, not 3: one opening of the organization dashboard runs about twenty
     * reads on this pool, and on 3 connections they queued for seconds although
     * none took more than half a second. Still well under the main pool, so a
     * crowd of dashboards waits among itself before it competes with the turns
     * for the database.
     */
    analyticsPoolMax: z.coerce.number().int().min(1).default(6),
    /** Per-statement cap on that pool, so one runaway aggregate cannot hold a connection. */
    analyticsStatementTimeoutMs: z.coerce.number().int().min(1000).default(15_000),
    /**
     * Per-statement cap on the main pool, generous so no turn or job statement
     * meets it, and there so a stuck statement gives its connection back. 0
     * turns it off. Migrations run on their own connection, without it.
     */
    statementTimeoutMs: z.coerce.number().int().min(0).default(60_000),
    /**
     * How long a transaction on the main pool may sit idle before Postgres ends
     * it and frees the connection: one left open by an application error holds
     * its locks until then. 0 turns it off.
     */
    idleInTransactionTimeoutMs: z.coerce.number().int().min(0).default(60_000),
    /**
     * How long a connection of either pool may sit unused before the engine
     * closes it; the pool opens it again on demand. 0, the default, keeps every
     * connection a burst opened, as before: set it to keep the connections open
     * within a server's `max_connections`. Capped at what a Node timer can wait.
     */
    idleTimeoutMs: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
    /**
     * How long opening a new connection may take, retries included: postgres.js
     * retries a server that refuses for too many connections (53300) until this
     * runs out, and a server restarting is waited for the same way. 20 s rides
     * out a restart of an Aurora writer (about 17 s measured) and still fails a
     * turn on a full server in about 20 s, where the driver default took 40.
     */
    connectTimeoutMs: z.coerce.number().int().min(1000).max(2_147_483_647).default(20_000),
    /**
     * How long a migration waits for a table lock before it gives up and is
     * tried again (`database/run-migrations.ts`). Short, so an `ALTER TABLE`
     * queued behind a long query does not hold up every query after it.
     */
    migrationLockTimeoutMs: z.coerce.number().int().min(100).default(3_000),
  }),

  // HTTP Server (NestJS)
  server: z.object({
    port: z.coerce.number().default(4000),
    /**
     * Public origin of the engine, as the DEPLOYMENT declares it: `BASE_URL`
     * when set, otherwise `http://localhost:<port>` from the transform below, so
     * consumers read a string and never a fallback.
     *
     * It is the BOOTSTRAP value, not the last word. `platform_settings.base_url`
     * wins where an administrator has set one, which is how a wrong public URL
     * is corrected without a redeploy — see `platform-settings.store.ts`, the
     * one place the two are combined. Nothing outside that resolver should read
     * this field. The four callers that build a public URL from
     * it (webhook callbacks, the two OAuth redirect builders, the A2A agent card)
     * each used to write that fallback themselves — four chances to disagree
     * about what an unset BASE_URL means.
     */
    baseUrl: z.string().optional(),
    /**
     * Express `trust proxy` setting. Controls whether `X-Forwarded-*` headers
     * are honored (e.g. for Twilio webhook URL reconstruction).
     *
     * Accepts:
     *   - a non-negative integer = number of trusted proxy hops between this
     *     process and the public internet (typical: `1` behind Render/Railway)
     *   - `"true"` / `"false"` to enable/disable globally
     *
     * Default `0` = trust nothing. Anyone can otherwise spoof
     * `X-Forwarded-Host`/`-Proto` and bypass the Twilio HMAC check.
     */
    trustProxy: z
      .union([z.coerce.number().int().min(0), z.enum(["true", "false"])])
      .default(0)
      .transform((v): number | boolean => {
        if (typeof v === "number") return v;
        return v === "true";
      }),
    // Per-IP rate limiting (@nestjs/throttler): whether it runs at all. The
    // WINDOW and the LIMIT are platform settings, edited in the panel; this
    // switch is not, because it exists for parallel dev/eval runs that would
    // otherwise trip the limits from a single IP, and because a limiter that can
    // be turned off from inside the product is no use to a locked-out
    // administrator. THROTTLE_ENABLED=false disables ALL throttling, the global
    // default and every per-route @Throttle override alike. Only the literal
    // "false" disables (z.coerce.boolean() would treat "false" as true).
    /**
     * How long requests still in flight when shutdown starts (a chat turn
     * streaming its reply) and background turns already started get to finish
     * before they are cut. Keep it under the stop timeout of the platform the
     * engine runs on, so the rest of the shutdown runs before the process is
     * killed.
     */
    shutdownGraceMs: z.coerce.number().int().min(0).max(2_147_483_647).default(10_000),
    throttle: z.object({
      enabled: z
        .string()
        .optional()
        .transform((v) => v !== "false"),
    }),
  }).transform((server) => ({
    ...server,
    baseUrl: server.baseUrl ?? `http://localhost:${server.port}`,
  })),

  // Encryption (AES-256-GCM requires a 32-byte key = 64 hex characters)
  encryption: z.object({
    key: z.string().regex(
      /^[0-9a-fA-F]{64}$/,
      "ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes for AES-256-GCM)",
    ),
  }),

  // Auth (Auth.js JWT decryption + credentials provider)
  auth: z.object({
    secret: z.string().min(32, "AUTH_SECRET must be at least 32 characters"),
    /** Shared secret between web and engine for the internal credentials endpoint.
     *  When unset, /api/auth/credentials/verify is disabled (only Google login works).
     *  The published placeholder counts as unset. */
    internalSecret: z.preprocess(
      (value) => (value === PLACEHOLDER_INTERNAL_SECRET ? undefined : value),
      z.string().min(16).optional(),
    ),
    /** RBAC: the user with this email is promoted to Platform Admin on boot by
     *  the OrganizationsModule bootstrap. It sets `is_platform_admin = true` and
     *  nothing else — that flag is the sole authority for platform-admin
     *  standing, read from the database on every request, and the panel renders
     *  the account from the same flag. Idempotent; unset = no promotion
     *  (migration 0076 reconciles any pre-existing platform-admin user before
     *  the old `users.role` column is dropped). */
  }),

  // NOTE: there is no `authz.enforce`. RBAC is enforced unconditionally — see the
  // class docblock in `authz/permission.guard.ts` for why the `AUTHZ_ENFORCE`
  // escape hatch was deleted rather than defaulted.

  // Initial admin user — created on first boot if the users table is empty.
  // INITIAL_ADMIN_PASSWORD is REQUIRED to seed: `users/seed.ts` skips seeding
  // when it is absent rather than auto-generating a password, because boot logs
  // are tee'd to disk by `utils/file-logger.ts` and a printed secret is a
  // persisted secret. Only the email defaults (administrator@local).
  initialAdmin: z.object({
    email: z.string().email().optional(),
    password: z.string().optional(),
  }),


  // Bounds on the model calls the AI gateway makes (milliseconds). The AI SDK
  // sets no timeout of its own, so a provider that stopped answering held the
  // turn until the socket died. A call that runs tools over several steps (a
  // conversation turn, a sub-agent) gets no total bound: its tools may
  // legitimately run for minutes. Each of its model requests is bounded instead.
  llm: z.object({
    // Each model request of a call with no total bound, until the provider starts
    // answering: the whole answer when it is not streamed, its first bytes when
    // it is. Each retry gets its own; tool execution is not counted.
    modelRequestTimeoutMs: z.coerce.number().int().min(1000).default(300_000),
    // Streamed answers: the wait for the first chunk of each model response once
    // the provider has started answering.
    streamFirstChunkTimeoutMs: z.coerce.number().int().min(1000).default(300_000),
    // Streamed answers: the longest silence between two chunks of one model
    // response, once it has started (tool execution between steps not counted).
    streamChunkTimeoutMs: z.coerce.number().int().min(1000).default(120_000),
    // Single-call service jobs (titles, summaries, memory, matchers, a tool's or a
    // hook's own model call): the whole call.
    serviceCallTimeoutMs: z.coerce.number().int().min(1000).default(300_000),
    // Retries of a failed model request. 2 is the AI SDK's own default; each retry is logged.
    maxRetries: z.coerce.number().int().min(0).max(10).default(2),
  }),

  // The work that follows a saved turn, per process: how many jobs of each kind
  // run at once while the rest wait in their own queue. Titles and summaries are
  // one model call each, and the summary decides how much history the next turn
  // sends; a memory extraction adds embeddings and upserts.
  backgroundJobs: z.object({
    turnConcurrency: z.coerce.number().int().min(1).max(64).default(4),
    memoryConcurrency: z.coerce.number().int().min(1).max(64).default(2),
  }),

  // Speech-to-text of voice notes.
  stt: z.object({
    /** Where Deepgram processes the audio: inside the EU, or on its default endpoint, which guarantees no region. */
    deepgramRegion: z.enum(["eu", "global"]).default("eu"),
  }),

  // Channel providers.
  channels: z.object({
    /**
     * Sends every Twilio request (messages, typing indicator, Content API) to
     * this origin instead of Twilio's hosts, path kept. It exists so the
     * end-to-end suite can stand in for Twilio with a local server; a real
     * deployment leaves it unset. Whoever sets it receives the channel's
     * Twilio credentials, so it is process configuration, never an agent setting.
     */
    twilioApiBaseUrl: z
      .string()
      .url()
      .refine((v) => /^https?:$/.test(new URL(v).protocol), "TWILIO_API_BASE_URL must be an http(s) URL")
      .optional(),
  }),

  // Plugin roots. `dirs` are absolute paths (from PLUGIN_DIRS, comma-separated)
  // the tool loader scans for external plugins in addition to the convention
  // dir (src/plugins/*). Primarily local dev / explicit override.
  plugins: z.object({
    dirs: z.array(z.string()).default([]),
  }),
}));

export type Config = z.infer<typeof configSchema>;

/**
 * Assemble the connection string from whichever form the deployment provides.
 * Both are first-class: `DATABASE_URL` is what a managed provider hands you,
 * while the individual `POSTGRES_*` are what a deployment gets — the CDK wires
 * each one from a separate field of the Aurora secret and cannot read a secret's
 * value at synth time to build a URL.
 *
 * The credentials are percent-encoded: interpolated raw, a password containing
 * `@`, `/` or `:` produced a URL that parses as a different host.
 */
export function buildDatabaseUrl(env: Record<string, string | undefined> = process.env): string {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const user = encodeURIComponent(env.POSTGRES_USER ?? "polyant");
  const password = encodeURIComponent(env.POSTGRES_PASSWORD ?? "");
  const host = env.POSTGRES_HOST ?? "localhost";
  const port = env.POSTGRES_PORT ?? "5432";
  const database = env.POSTGRES_DB ?? "polyant";
  return `postgresql://${user}:${password}@${host}:${port}/${database}`;
}

/** The boot warning for an AUTH_INTERNAL_SECRET left at its placeholder. */
export function placeholderSecretWarnings(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return env.AUTH_INTERNAL_SECRET === PLACEHOLDER_INTERNAL_SECRET
    ? ["[config] AUTH_INTERNAL_SECRET still holds its placeholder: local email/password login stays off until a real value is set"]
    : [];
}

function loadConfig(): Config {
  const result = configSchema.safeParse({
    postgres: {
      databaseUrl: buildDatabaseUrl(),
      ssl: process.env.POSTGRES_SSL,
      poolMax: process.env.POSTGRES_POOL_MAX,
      analyticsPoolMax: process.env.POSTGRES_ANALYTICS_POOL_MAX,
      analyticsStatementTimeoutMs: process.env.POSTGRES_ANALYTICS_STATEMENT_TIMEOUT_MS,
      statementTimeoutMs: process.env.POSTGRES_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: process.env.POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      idleTimeoutMs: process.env.POSTGRES_IDLE_TIMEOUT_MS,
      connectTimeoutMs: process.env.POSTGRES_CONNECT_TIMEOUT_MS,
      migrationLockTimeoutMs: process.env.POSTGRES_MIGRATION_LOCK_TIMEOUT_MS,
    },
    server: {
      port: process.env.API_PORT,
      baseUrl: process.env.BASE_URL,
      trustProxy: process.env.TRUST_PROXY,
      shutdownGraceMs: process.env.SHUTDOWN_GRACE_MS,
      throttle: {
        enabled: process.env.THROTTLE_ENABLED,
      },
    },
    encryption: {
      key: process.env.ENCRYPTION_KEY,
    },
    auth: {
      secret: process.env.AUTH_SECRET,
      internalSecret: process.env.AUTH_INTERNAL_SECRET,
    },
    initialAdmin: {
      email: process.env.INITIAL_ADMIN_EMAIL,
      password: process.env.INITIAL_ADMIN_PASSWORD,
    },
    llm: {
      modelRequestTimeoutMs: process.env.LLM_MODEL_REQUEST_TIMEOUT_MS,
      streamFirstChunkTimeoutMs: process.env.LLM_STREAM_FIRST_CHUNK_TIMEOUT_MS,
      streamChunkTimeoutMs: process.env.LLM_STREAM_CHUNK_TIMEOUT_MS,
      serviceCallTimeoutMs: process.env.LLM_SERVICE_CALL_TIMEOUT_MS,
      maxRetries: process.env.LLM_MAX_RETRIES,
    },
    backgroundJobs: {
      turnConcurrency: process.env.BACKGROUND_TURN_JOB_CONCURRENCY,
      memoryConcurrency: process.env.BACKGROUND_MEMORY_JOB_CONCURRENCY,
    },
    stt: {
      deepgramRegion: process.env.DEEPGRAM_REGION,
    },
    channels: {
      twilioApiBaseUrl: process.env.TWILIO_API_BASE_URL || undefined,
    },
    plugins: {
      // CONVENTION-EXCEPTION: PLUGIN_DIRS is parsed here (split + trim) into the
      // Zod schema; the raw comma-separated string never leaks past config.
      dirs: (process.env.PLUGIN_DIRS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    },
  });

  if (!result.success) {
    console.error("Configuration error:", result.error.format());
    process.exit(1);
  }

  return result.data;
}

export const config = loadConfig();
