// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DbTransaction } from "../database/client.js";
import type { FenceOptions, ReplyChunk, RunOutcome, TurnAuthority, TurnEffect } from "../channels/turn-authority.js";
import { admitRunEffect, fenceRunWrite, renewRunLease } from "./claims.store.js";

/** Why a scheduled run's authority ended in its own process. */
export type LocalAbortCause = "lost" | "unconfirmed" | "deadline";

/**
 * The authority of one scheduled run (`TurnAuthority`), held through the claim on
 * its task (claims.store `taskFence`).
 *
 * - `admit`: the fence, and for a tool or a hook the run's point of no return,
 *   in one transaction.
 * - `fence`: the fence inside the turn's save; a save that completes the run also
 *   records its checkpoint (what it saved) in the same commit.
 * - `signal` / `valid()`: local. Aborted when a renewal is refused, when no
 *   renewal was confirmed for a whole lease, or when the run's deadline passes.
 *   The database fence decides every write regardless.
 */
export class ScheduledRunAuthority implements TurnAuthority {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  /** Why `signal` aborted, when it did. */
  abortCause: LocalAbortCause | undefined;
  /** Local time at which the last confirmed renewal was sent (the claim, at first). */
  private confirmedAt: number;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly runId: string,
    private readonly conversationId: string,
    private readonly leaseTtlMs: number,
    /** Local time the claim was asked for: the lease runs at most from then. */
    claimedAt: number,
    /** Local time past which the run's deadline has passed. */
    private readonly deadlineAt: number,
  ) {
    this.confirmedAt = claimedAt;
  }

  /** Start renewing the lease, every quarter of it, until `stop`. */
  start(): void {
    this.heartbeat = setInterval(() => void this.renew(), this.leaseTtlMs / 4);
    this.heartbeat.unref();
    this.deadlineTimer = setTimeout(() => this.abort("deadline"), Math.max(0, this.deadlineAt - Date.now()));
    this.deadlineTimer.unref();
  }

  stop(): void {
    clearInterval(this.heartbeat);
    clearTimeout(this.deadlineTimer);
  }

  /** One renewal; exposed for tests. */
  async renew(): Promise<void> {
    if (this.signal.aborted) return;
    if (Date.now() - this.confirmedAt >= this.leaseTtlMs) return this.abort("unconfirmed");
    const sentAt = Date.now();
    try {
      if (await renewRunLease(this.runId, this.leaseTtlMs)) this.confirmedAt = Math.max(this.confirmedAt, sentAt);
      else this.abort("lost");
    } catch {
      // Tried again at the next beat; past a whole lease unconfirmed, the run stops.
    }
  }

  private abort(cause: LocalAbortCause): void {
    if (this.signal.aborted) return;
    this.abortCause = cause;
    this.controller.abort(new Error(`scheduled run authority ended (${cause})`));
  }

  valid(): boolean {
    if (this.signal.aborted) return false;
    if (Date.now() - this.confirmedAt >= this.leaseTtlMs) {
      this.abort("unconfirmed");
      return false;
    }
    return true;
  }

  async admit(effect: TurnEffect): Promise<boolean> {
    if (!this.valid()) return false;
    return admitRunEffect(this.runId, effect === "tool" || effect === "hook");
  }

  fence(tx: DbTransaction, opts?: FenceOptions): Promise<boolean> {
    const completes = opts?.completes !== false;
    return fenceRunWrite(
      tx,
      this.runId,
      completes
        ? { reply: opts?.reply ?? "", conversationId: this.conversationId, ...(opts?.refusal ? { refusal: opts.refusal } : {}) }
        : null,
    );
  }

  /** The same claim for the turn of another agent: its writes are fenced, its save completes nothing. */
  forCallee(): TurnAuthority {
    const callee: TurnAuthority = {
      signal: this.signal,
      valid: () => this.valid(),
      admit: (effect) => this.admit(effect),
      fence: (tx) => this.fence(tx, { completes: false }),
      forCallee: () => callee,
      finish: async () => undefined,
      deliver: (send) => this.deliver(send),
    };
    return callee;
  }

  /** The scheduler records the run's outcome itself (claims.store `settleRun`). */
  async finish(_outcome: RunOutcome): Promise<void> {
    // Nothing to tell: no ingress waits on a scheduled run.
  }

  /** A send made by the run (a tool's message): each chunk is checked against `valid()` by `deliverUnder`. */
  deliver<T>(send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>): Promise<T> {
    return send(async () => undefined);
  }
}
