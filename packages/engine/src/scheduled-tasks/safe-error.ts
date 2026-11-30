// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the scheduler says of an error where people read it (a run's or a
 * delivery's error, shown by the API and the Monitor): its class, its code and
 * its HTTP status, never its message. A provider copies its own text into the
 * message (Twilio's 21211 names the recipient's number), and a failed query's
 * message carries the query's parameters (a saved reply, a recipient). The full
 * error goes to the log, through the logger, which keeps only what is safe.
 */
export function storedErrorText(err: unknown): string {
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
