// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";

import { createLogger } from "../../utils/create-logger.js";

const log = createLogger();

/** The Postgres notification channel that carries A2A cancel requests between engine processes. */
export const A2A_CANCEL_CHANNEL = "polyant_a2a_cancel";

/** How long a cancel request waits for the process running the task to answer. */
const HELD_ANSWER_TIMEOUT_MS = 3_000;

/** The part of a postgres.js client the relay uses: `LISTEN` on a dedicated connection, and `NOTIFY`. */
export interface A2aCancelBus {
  listen(channel: string, onNotify: (payload: string) => void): Promise<{ unlisten(): Promise<void> }>;
  notify(channel: string, payload: string): PromiseLike<unknown>;
}

type Signal =
  | { kind: "cancel"; requestId: string; instanceId: string; taskId: string }
  | { kind: "held"; requestId: string };

/**
 * Carries `tasks/cancel` to the process whose turn holds the task's abort.
 *
 * The abort of a running turn exists only in the process running it, so a
 * cancel that another process answered used to mark the task canceled while
 * the turn went on. Now that process asks every process; the one holding the
 * abort fires it and answers that it held the task. Silence proves nothing: the
 * holder's listening connection may be down, so the caller decides what no
 * answer means from the task's lease, never from the silence itself.
 */
export class A2aCancelRelay {
  /** requestId -> settles that request's wait: true when a process held the task. */
  private readonly waiting = new Map<string, (held: boolean) => void>();
  private subscription: { unlisten(): Promise<void> } | null = null;

  constructor(
    private readonly bus: A2aCancelBus,
    /** The abort of a turn running in this process, for one agent's task. */
    private readonly abortOf: (instanceId: string, taskId: string) => AbortController | undefined,
    private readonly heldAnswerTimeoutMs: number = HELD_ANSWER_TIMEOUT_MS,
  ) {}

  /** Start answering other processes. Call it before the process serves A2A requests. */
  async start(): Promise<void> {
    if (this.subscription) return;
    this.subscription = await this.bus.listen(A2A_CANCEL_CHANNEL, (payload) => this.onSignal(payload));
  }

  async stop(): Promise<void> {
    const current = this.subscription;
    this.subscription = null;
    await current?.unlisten();
  }

  /**
   * Ask the process running `taskId` to abort it. True once a process answered
   * that it held the task and aborted it; false when none answered in time.
   */
  async requestCancel(instanceId: string, taskId: string): Promise<boolean> {
    const requestId = randomUUID();
    const held = new Promise<boolean>((resolve) => {
      const settle = (value: boolean) => {
        clearTimeout(timer);
        this.waiting.delete(requestId);
        resolve(value);
      };
      const timer = setTimeout(() => settle(false), this.heldAnswerTimeoutMs);
      this.waiting.set(requestId, settle);
    });
    try {
      await this.send({ kind: "cancel", requestId, instanceId, taskId });
    } catch (err) {
      this.waiting.get(requestId)?.(false);
      throw err;
    }
    return held;
  }

  private onSignal(payload: string): void {
    let signal: Signal;
    try {
      signal = JSON.parse(payload) as Signal;
    } catch {
      return;
    }
    if (signal.kind === "held") {
      this.waiting.get(signal.requestId)?.(true);
      return;
    }
    if (signal.kind !== "cancel") return;
    const abort = this.abortOf(signal.instanceId, signal.taskId);
    if (!abort) return;
    abort.abort();
    this.send({ kind: "held", requestId: signal.requestId }).catch((err: unknown) =>
      log.error("A2A", `could not answer a cancel request for task "${signal.taskId}"`, err),
    );
  }

  private async send(signal: Signal): Promise<void> {
    await this.bus.notify(A2A_CANCEL_CHANNEL, JSON.stringify(signal));
  }
}
