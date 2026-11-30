// SPDX-License-Identifier: AGPL-3.0-or-later

import { errMsg } from "../utils/error.js";

/**
 * An error's message as the scheduler stores it on a run or a delivery. A failed
 * Drizzle query carries "Failed query: <sql>\nparams: <values>", and the values
 * here are a run's saved text and a recipient: only the parameterised SQL is kept.
 * Logs never interpolate a message: they pass the error to the logger, which
 * applies the same rule.
 */
export function storedErrorText(err: unknown): string {
  if (err instanceof Error && err.message.startsWith("Failed query:") && "params" in err) {
    const query = (err as { query?: unknown }).query;
    return typeof query === "string" ? `Failed query: ${query}` : err.message.split("\nparams:")[0];
  }
  return errMsg(err);
}

/** What a log line may say of an error without its message: its name and code. */
export function errorKind(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? `${name} [${String(code)}]` : name;
}
