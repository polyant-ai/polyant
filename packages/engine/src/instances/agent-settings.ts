// SPDX-License-Identifier: AGPL-3.0-or-later

import { createLogger } from "../utils/create-logger.js";
import type { CacheTtl } from "../ai-gateway/types.js";
import type { instances } from "./schema.js";

const log = createLogger();

/** The six per-agent values as they are STORED: null means "use the default". */
type StoredRow = Pick<
  typeof instances.$inferSelect,
  | "datetimeTimezone"
  | "datetimeLocale"
  | "dedupSimilarityThreshold"
  | "messageSoftDebounceMs"
  | "messageTypingDelayMs"
  | "messageMaxRestarts"
>;

/**
 * A row with none of the six set: what an agent that has declared nothing
 * resolves to, and what a caller with no agent at all gets. Named rather than
 * inlined so "the deployment defaults" is one value with one reading.
 */
export const UNSET_AGENT_SETTINGS: StoredRow = {
  datetimeTimezone: null,
  datetimeLocale: null,
  dedupSimilarityThreshold: null,
  messageSoftDebounceMs: null,
  messageTypingDelayMs: null,
  messageMaxRestarts: null,
};

/** How an agent formats the date and time it shows. */
export interface DatetimeSettings {
  readonly timezone: string;
  readonly locale: string;
}

/** How an agent collapses a burst of inbound fragments. */
export interface MessageTimingSettings {
  readonly softDebounceMs: number;
  readonly typingDelayMs: number;
  readonly maxRestarts: number;
}

/**
 * The defaults these six fall back to, and the only place they are written.
 *
 * They used to be six environment variables (`DATETIME_TIMEZONE`,
 * `DATETIME_LOCALE`, `DEDUP_SIMILARITY_THRESHOLD`, `MESSAGE_SOFT_DEBOUNCE_MS`,
 * `MESSAGE_TYPING_DELAY_MS`, `MESSAGE_MAX_RESTARTS`) — one answer for the whole
 * installation to a question each agent now answers for itself in the panel.
 * Once the column exists, the variable is a second place the same answer can
 * come from, so it is gone and the default lives beside the resolver that
 * applies it.
 *
 * Date and time still follow the RUNTIME zone and locale (`TZ`, `LANG`/`LC_ALL`,
 * else the system's), which is Node's own behaviour rather than configuration of
 * ours: `resolvedOptions()` reads what was set before the process started.
 */
export const DEFAULT_DATETIME_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const DEFAULT_DATETIME_LOCALE = Intl.DateTimeFormat().resolvedOptions().locale;
export const DEFAULT_DEDUP_SIMILARITY_THRESHOLD = 0.90;
export const DEFAULT_MESSAGE_TIMINGS: MessageTimingSettings = {
  softDebounceMs: 2000,
  typingDelayMs: 1500,
  maxRestarts: 3,
};

/** A time zone or a locale is valid when Intl accepts it: the runtime formats dates with it on every turn. */
function intlAccepts(probe: () => void): boolean {
  try {
    probe();
    return true;
  } catch {
    return false;
  }
}

export const isKnownTimeZone = (value: string): boolean =>
  intlAccepts(() => new Intl.DateTimeFormat("en-US", { timeZone: value }));

export const isValidLocale = (value: string): boolean => intlAccepts(() => new Intl.DateTimeFormat(value));

/**
 * The six per-agent behaviours, resolved — and the ONE place the fallback to the
 * deployment default is applied.
 *
 * Resolution reads nothing but the row, deliberately. Reading the row is the
 * caller's business — the pipeline and the supervisor already have it — and a
 * resolver that fetched would put a query behind every date it formats.
 */
export function resolveDatetimeSettings(row: StoredRow & { slug?: string }): DatetimeSettings {
  return {
    timezone: usableOr(DEFAULT_DATETIME_TIMEZONE, row.datetimeTimezone, isKnownTimeZone, "time zone", row.slug),
    locale: usableOr(DEFAULT_DATETIME_LOCALE, row.datetimeLocale, isValidLocale, "locale", row.slug),
  };
}

/** The stored value, or the default when there is none or Intl refuses it: formatting a date with it would throw. */
function usableOr(
  fallback: string,
  stored: string | null,
  isUsable: (value: string) => boolean,
  what: string,
  slug = "unknown",
): string {
  if (stored == null) return fallback;
  if (isUsable(stored)) return stored;
  log.warn("agent-settings", `Agent "${slug}" has an invalid ${what} ${JSON.stringify(stored)}: using ${fallback}`);
  return fallback;
}

/** The prompt cache lifetime as the runtime reads it: any stored text other than "5m" is an hour. */
export function readCacheTtl(stored: string): CacheTtl {
  return stored === "5m" ? "5m" : "1h";
}

export function resolveDedupSimilarityThreshold(row: StoredRow): number {
  return row.dedupSimilarityThreshold ?? DEFAULT_DEDUP_SIMILARITY_THRESHOLD;
}

export function resolveMessageTimings(row: StoredRow): MessageTimingSettings {
  return {
    softDebounceMs: row.messageSoftDebounceMs ?? DEFAULT_MESSAGE_TIMINGS.softDebounceMs,
    typingDelayMs: row.messageTypingDelayMs ?? DEFAULT_MESSAGE_TIMINGS.typingDelayMs,
    maxRestarts: row.messageMaxRestarts ?? DEFAULT_MESSAGE_TIMINGS.maxRestarts,
  };
}
