// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsyncLocalStorage } from "node:async_hooks";
import type { DbTransaction } from "../database/client.js";
import { markOperatorSafe } from "../utils/operator-safe-error.js";

/**
 * What a turn does that another process could not take back or repeat safely:
 * the effects a turn must be allowed to start.
 *
 * - `open`: create the conversation row and its opening records.
 * - `hook`: run a lifecycle hook that can write or call out.
 * - `tool`: execute a tool.
 * - `reply-direct`: send a reply that does not come from a saved turn (an
 *   adapter's error reply, an opt-out confirmation).
 * - `room`: hand the message to a Room.
 */
export type TurnEffect = "open" | "hook" | "tool" | "reply-direct" | "room";

/**
 * Thrown where a turn finds it no longer has the authority to act: the turn
 * stops there, writes and sends nothing more, and no fallback reply is sent.
 * Catch blocks that turn errors into a reply must rethrow it.
 */
export class AuthorityLostError extends Error {
  constructor(where: string) {
    super(`turn authority lost (${where})`);
    this.name = "AuthorityLostError";
  }
}
markOperatorSafe(AuthorityLostError.prototype);

/**
 * How a run ended (`TurnAuthority.finish`):
 * - `saved`: its save committed (the completing fence passed);
 * - `replied`: a reply went out with nothing saved (an adapter's error reply,
 *   a halted turn that keeps nothing, a warning instead of an answer);
 * - `silent`: nothing saved and nothing sent (an opted-out contact, no reply);
 * - `handed-off`: its message was queued for a Room;
 * - `failed`: an error that is not a lost authority, nothing saved.
 *
 * A run cancelled by a newer fragment does not end: its deliveries go on into
 * the run that replaces it, which tells how it ended.
 */
export type RunOutcome = "saved" | "replied" | "silent" | "handed-off" | "failed";

/** See `TurnAuthority.fence`. */
export interface FenceOptions {
  /** False: the write does not complete the run's deliveries. Default true. */
  completes?: boolean;
  /**
   * On a completing save: the reply the run will send, exactly as saved. Absent
   * when the run sends nothing.
   */
  reply?: string;
  /**
   * On a completing save: the turn was refused instead of answered, and the reply
   * is the refusal's text for the reader; the value says why, in the engine's own
   * words. An authority that completes deliveries may ignore it; a scheduled run
   * records it so its recovery ends it as an error and sends nothing.
   */
  refusal?: string;
}

/** One chunk of a reply as the channel sends it. */
export interface ReplyChunk {
  index: number;
  text: string;
}

/**
 * The right of a turn to act, when more than one engine process could act on
 * its conversation. Set by the ingress that owns the conversation; absent on a
 * single process, where every check below passes.
 *
 * The contract is checked at the boundary of each effect: right before it
 * starts, after any wait that preceded it.
 */
export interface TurnAuthority {
  /** Fires when the authority is lost for good. Long work listens to it. */
  readonly signal: AbortSignal;
  /** Synchronous: false once the authority is lost. Checked at dispatch points. */
  valid(): boolean;
  /** Records, durably, that the effect is about to start; false: do not start it. */
  admit(effect: TurnEffect): Promise<boolean>;
  /**
   * Called inside a transaction that writes for the turn, before anything is
   * written in it. False: roll the transaction back, nothing was saved.
   *
   * By default the transaction is the run's own save, which completes the
   * deliveries the run answers. `{ completes: false }` marks a write that only
   * needs the authority to still hold (state written after the save): it never
   * completes the deliveries. A save also calls it with `{ completes: false }`
   * once more at the end of its transaction, after the waits for its row locks:
   * false then rolls the whole save back.
   */
  fence(tx: DbTransaction, opts?: FenceOptions): Promise<boolean>;
  /**
   * The authority the turn of another agent runs under when this run hands it
   * a question (`ask_*`): the same lease, so its effects are admitted and its
   * writes fenced, but its save never completes this run's deliveries; only
   * this run's own save does.
   */
  forCallee(): TurnAuthority;
  /**
   * How the run ended, told once, at its end, by whoever began it (the message
   * coordinator, an adapter's direct reply), so the ingress can complete or
   * retry the deliveries it answers. Not called when the authority was lost:
   * the ingress recovers those deliveries itself. Not called for a run a newer
   * fragment cancelled (its deliveries go on into the next run), nor on a
   * callee's authority.
   */
  finish(outcome: RunOutcome): Promise<void>;
  /**
   * Sends the reply through `send`, which calls `attempt` right before sending each
   * chunk: the attempt is recorded before the chunk leaves, so a process that dies
   * mid-send leaves a known state behind.
   */
  deliver<T>(send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>): Promise<T>;
}

/**
 * The right to act on one conversation, held by the ingress that owns it and
 * handed to the adapter with each delivery. Every run that answers some of the
 * conversation's deliveries acts under a `TurnAuthority` of its own, begun for
 * exactly those deliveries, so the ingress knows which ones a run's effects,
 * save and reply cover.
 */
export interface ConversationAuthority {
  /** Synchronous: false once the conversation's authority is lost for good. */
  valid(): boolean;
  /** The authority of one run, answering exactly `deliveryRefs` (in order). */
  beginRun(deliveryRefs: string[]): TurnAuthority;
}

const current = new AsyncLocalStorage<TurnAuthority>();

/** Runs `work` with `authority` as the current turn's authority (dispatch points read it). */
export function runWithTurnAuthority<T>(authority: TurnAuthority | undefined, work: () => T): T {
  return authority ? current.run(authority, work) : work();
}

/**
 * Runs `work` with no current authority: work a turn hands off (a Room cycle)
 * that is not the turn's own and must not stop with it.
 */
export function runWithoutTurnAuthority<T>(work: () => T): T {
  return current.exit(work);
}

/** The authority of the turn this code runs for, if any. */
export function currentTurnAuthority(): TurnAuthority | undefined {
  return current.getStore();
}

/**
 * At a dispatch point (an outbound request about to leave): throws when the
 * current turn's authority is lost. No authority, no check.
 */
export function assertTurnAuthority(where: string): void {
  const authority = current.getStore();
  if (authority && !authority.valid()) throw new AuthorityLostError(where);
}

/** Admits `effect` for `authority` or throws; no authority admits everything. */
export async function admitOrThrow(authority: TurnAuthority | undefined, effect: TurnEffect): Promise<void> {
  if (!authority) return;
  if (!authority.valid() || !(await authority.admit(effect)) || !authority.valid()) {
    throw new AuthorityLostError(effect);
  }
}

/**
 * Sends a reply under `authority`: through its `deliver`, each attempt checked
 * against the authority before it is recorded and again right before the chunk
 * leaves. Without an authority every attempt passes.
 */
export function deliverUnder<T>(
  authority: TurnAuthority | undefined,
  send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (!authority) return deliverWithout(send);
  return authority.deliver((attempt) =>
    send(async (chunk) => {
      if (!authority.valid()) throw new AuthorityLostError("send");
      await attempt(chunk);
      if (!authority.valid()) throw new AuthorityLostError("send");
    }),
  );
}

/**
 * A direct reply as a run of its own: admitted (`reply-direct`), sent through
 * `deliverUnder`, and ended with `finish` (`replied`, or `failed` when the send
 * failed for another reason than a lost authority). Without an authority it
 * just sends.
 */
export async function sendDirectReply(
  authority: TurnAuthority | undefined,
  send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<unknown>,
): Promise<void> {
  await admitOrThrow(authority, "reply-direct");
  try {
    await deliverUnder(authority, send);
  } catch (err) {
    if (!(err instanceof AuthorityLostError)) await authority?.finish("failed");
    throw err;
  }
  await authority?.finish("replied");
}

/** Sends without an authority: every attempt passes. */
export function deliverWithout<T>(send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>): Promise<T> {
  return send(async () => undefined);
}
