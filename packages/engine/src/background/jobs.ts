// SPDX-License-Identifier: AGPL-3.0-or-later

import { trackBackgroundTurn } from "../channels/background-turns.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

/** What a running job is handed besides its payload. */
export interface JobContext {
  /** Aborts when this process may no longer run the job; stop at the next safe point. */
  readonly signal: AbortSignal;
  /** The bytes enqueued with the job, when it was given any. */
  readonly input?: Buffer;
}

/**
 * One kind of background work: what runs it and how many of it one process
 * runs at once. A handler must be safe to run again for the same payload.
 */
export interface JobKind<P> {
  readonly kind: string;
  /** Jobs of this kind one process runs at once; the rest wait their turn. */
  readonly concurrency: number;
  /** Runs allowed before the job fails, for a backend that runs a job again after a failure. */
  readonly maxAttempts?: number;
  run(payload: P, ctx: JobContext): Promise<void>;
  /** The job will not run again: report the failure where its owner looks. */
  onFailed?(payload: P, err: unknown): Promise<void>;
  /** Called every minute while the job waits for a slot in this process. */
  whileWaiting?(payload: P): Promise<void>;
}

export interface EnqueueOptions {
  /** Work that the same key already describes is not queued twice. A backend may ignore it. */
  readonly dedupeKey?: string;
  /** Bytes the job needs, such as an uploaded file. */
  readonly input?: Buffer;
}

/** Where enqueued work goes. */
export interface JobBackend {
  enqueue(kind: JobKind<unknown>, payload: unknown, opts: EnqueueOptions): Promise<void>;
}

const kinds = new Map<string, JobKind<unknown>>();

/** Make a kind of job known; registering a kind again replaces it. */
export function registerJobKind<P>(definition: JobKind<P>): void {
  kinds.set(definition.kind, definition as JobKind<unknown>);
}

/** The kind registered under `kind`, if any. */
export function jobKind(kind: string): JobKind<unknown> | undefined {
  return kinds.get(kind);
}

/** Every registered kind. */
export function registeredJobKinds(): JobKind<unknown>[] {
  return [...kinds.values()];
}

/** How often a job waiting for a slot reports through `whileWaiting`. */
const WAITING_REPORT_MS = 60_000;

/**
 * The default backend: the job runs in this process as soon as one of its
 * kind's slots is free, and runs once. Shutdown waits for it from the moment
 * it is queued, within its grace period; nothing survives the process.
 */
export function inProcessJobBackend(): JobBackend {
  const running = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();

  async function acquire(kind: JobKind<unknown>, payload: unknown): Promise<() => void> {
    const queue = waiting.get(kind.kind) ?? [];
    waiting.set(kind.kind, queue);
    if ((running.get(kind.kind) ?? 0) < kind.concurrency) {
      running.set(kind.kind, (running.get(kind.kind) ?? 0) + 1);
    } else {
      const report = kind.whileWaiting
        ? setInterval(() => {
            kind.whileWaiting!(payload).catch((err) => log.warn("jobs", `${kind.kind}: waiting report failed`, err));
          }, WAITING_REPORT_MS)
        : undefined;
      // The slot passes straight from the job that ends to this one.
      await new Promise<void>((resolve) => queue.push(resolve));
      clearInterval(report);
    }
    return () => {
      const next = queue.shift();
      if (next) next();
      else running.set(kind.kind, (running.get(kind.kind) ?? 1) - 1);
    };
  }

  async function runOnce(kind: JobKind<unknown>, payload: unknown, input: Buffer | undefined): Promise<void> {
    const release = await acquire(kind, payload);
    try {
      await kind.run(payload, { signal: new AbortController().signal, input });
    } catch (err) {
      log.error("jobs", `${kind.kind} job failed`, err);
      await kind.onFailed?.(payload, err).catch((failErr) =>
        log.error("jobs", `${kind.kind}: could not report a failed job`, failErr),
      );
    } finally {
      release();
    }
  }

  return {
    async enqueue(kind, payload, opts) {
      trackBackgroundTurn(runOnce(kind, payload, opts.input));
    },
  };
}

let backend: JobBackend = inProcessJobBackend();

/** Send every later enqueue to `next`. */
export function setJobBackend(next: JobBackend): void {
  backend = next;
}

/** Queue one job of a registered kind. Resolves once the job is queued, not when it has run. */
export async function enqueueJob(kind: string, payload: unknown, opts: EnqueueOptions = {}): Promise<void> {
  const definition = kinds.get(kind);
  if (!definition) throw new Error(`No job kind "${kind}" is registered`);
  await backend.enqueue(definition, payload, opts);
}
