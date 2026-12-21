// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnResult } from "./types.js";
import type { DbTransaction } from "../database/client.js";

/**
 * What a turn is about to do that it cannot take back: run a tool, run a
 * lifecycle hook, or send a reply to the contact.
 */
export type TurnEffect = "tool" | "hook" | "send";

/**
 * How a run ended, told once to `TurnAuthority.finish` by whoever began it:
 * it sent a reply (`answered`), it ended with nothing to send (`silent`), or it
 * failed. A run cancelled by a newer message does not end: its messages go on
 * into the run that replaces it.
 */
export type RunOutcome = "answered" | "silent" | "failed";

/** A delivered warning is still a failed run. Silence is meaningful only on success. */
export function runOutcome(result: TurnResult): RunOutcome {
  if (result.outcome.kind !== "answered") return "failed";
  return result.text ? "answered" : "silent";
}

/** One piece of a reply as the channel sends it. */
export interface ReplyChunk {
  index: number;
  text: string;
}

/**
 * Thrown where a turn finds it may no longer act on its conversation: the turn
 * stops there, saves and sends nothing more, and no fallback reply is sent.
 * Code that turns an error into a reply rethrows it.
 */
export class AuthorityLostError extends Error {
  constructor(where: string) {
    super(`turn authority lost (${where})`);
    this.name = "AuthorityLostError";
  }
}

/**
 * The right of a turn to act on its conversation, checked at the boundary of
 * each effect: right before a tool, a hook or a send starts, and inside the
 * transaction that saves the turn. Set by the conversation ingress that hands
 * the turn its messages; absent by default, and then every check passes.
 */
export interface TurnAuthority {
  /** Aborts when the authority is lost for good; long work listens to it. */
  readonly signal: AbortSignal;
  /** Synchronous, from memory: false once the authority is lost. */
  valid(): boolean;
  /** Called right before `effect` starts; false: do not start it. */
  admit(effect: TurnEffect): Promise<boolean>;
  /** Called inside the transaction that saves the turn; false: roll it back, nothing is saved. */
  fence(tx: DbTransaction): Promise<boolean>;
  /** Sends a reply through `send`, which calls `attempt` right before each chunk leaves. */
  deliver<T>(send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>): Promise<T>;
  /** How the run ended; not called when the authority was lost. */
  finish(outcome: RunOutcome): Promise<void>;
}

const current = new AsyncLocalStorage<TurnAuthority>();

/** Runs `work` with `authority` as the authority of the turns it starts; without one, just runs it. */
export function runWithTurnAuthority<T>(authority: TurnAuthority | undefined, work: () => T): T {
  return authority ? current.run(authority, work) : work();
}

/** The authority of the turn this code runs for, if any. */
export function currentTurnAuthority(): TurnAuthority | undefined {
  return current.getStore();
}

/** Admits `effect` or throws `AuthorityLostError`. */
export async function admitOrThrow(authority: TurnAuthority, effect: TurnEffect): Promise<void> {
  if (!authority.valid() || !(await authority.admit(effect)) || !authority.valid()) {
    throw new AuthorityLostError(effect);
  }
}

/**
 * Sends a reply under `authority`: admitted as a `send`, then through its
 * `deliver`, each chunk checked against the authority right before it leaves.
 * Without an authority it just sends, and every attempt passes.
 */
export async function deliverUnder<T>(
  authority: TurnAuthority | undefined,
  send: (attempt: (chunk: ReplyChunk) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (!authority) return send(async () => undefined);
  await admitOrThrow(authority, "send");
  return authority.deliver((attempt) =>
    send(async (chunk) => {
      if (!authority.valid()) throw new AuthorityLostError("send");
      await attempt(chunk);
      if (!authority.valid()) throw new AuthorityLostError("send");
    }),
  );
}

/** Tells `authority` how its run ended; a failure to record it is the authority's to recover. */
export async function finishRun(authority: TurnAuthority | undefined, outcome: RunOutcome): Promise<void> {
  if (!authority) return;
  await authority.finish(outcome);
}
