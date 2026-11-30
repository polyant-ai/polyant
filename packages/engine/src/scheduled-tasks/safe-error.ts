// SPDX-License-Identifier: AGPL-3.0-or-later

import { isOperatorSafe } from "../utils/operator-safe-error.js";

/** How much of an engine error's message is kept. */
const MAX_TEXT = 1_000;

/**
 * What the scheduler says of an error where people read it (a run's or a
 * delivery's error, shown by the API and the Monitor). An error the engine
 * worded itself (`isOperatorSafe`) keeps its message; any other keeps its class,
 * its code and its HTTP status, never its message. A provider copies its own text into the
 * message (Twilio's 21211 names the recipient's number), and a failed query's
 * message carries the query's parameters (a saved reply, a recipient). The full
 * error goes to the log, through the logger, which keeps only what is safe.
 */
export function storedErrorText(err: unknown): string {
  // The engine's own words (OperatorSafeError and the classes marked so) explain
  // themselves: a hook that timed out, a provider not configured, a refusal.
  if (isOperatorSafe(err)) return `${err.name || "Error"}: ${err.message.replaceAll("\u0000", "").slice(0, MAX_TEXT)}`;
  if (!(err instanceof Error)) return typeof err === "object" && err !== null ? "non-Error value thrown" : typeof err;
  const parts = [err.name || "Error"];
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") parts.push(String(code));
  const status = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
  if (typeof status === "number") parts.push(`(HTTP ${status})`);
  return parts.join(" ");
}

/** What a log line may say of an error without its message: its name and code. */
export function errorKind(err: unknown): string {
  return storedErrorText(err);
}
