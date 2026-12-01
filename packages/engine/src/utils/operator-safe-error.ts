// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Errors whose message the engine wrote itself, with nothing a provider, a
 * driver or a person sent in it: safe to show operators where a run's error is
 * read (the run log, the Monitor). Any other error is shown by its class, code
 * and status only (scheduled-tasks/safe-error.ts).
 *
 * An error class is marked by extending `OperatorSafeError`, or, when it
 * already extends another class, with `markOperatorSafe` on its prototype.
 */
const SAFE = Symbol.for("polyant.operatorSafeError");

/** An error whose message is the engine's own words. */
export class OperatorSafeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OperatorSafeError";
  }
}
(OperatorSafeError.prototype as unknown as Record<symbol, boolean>)[SAFE] = true;

/** Mark an error class (by its prototype) as carrying only the engine's own words. */
export function markOperatorSafe(proto: object): void {
  (proto as Record<symbol, boolean>)[SAFE] = true;
}

/**
 * Whether `err`'s message is the engine's own words: a marked class, or a
 * timeout or abort the runtime raised (a DOMException's message is never a
 * provider's text).
 */
export function isOperatorSafe(err: unknown): err is Error {
  if (!(err instanceof Error) || typeof err.message !== "string") return false;
  if ((err as unknown as Record<symbol, unknown>)[SAFE] === true) return true;
  return typeof DOMException !== "undefined" && err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
}
