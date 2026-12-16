// SPDX-License-Identifier: AGPL-3.0-or-later

import { config } from "../config.js";

/**
 * The wait before the next attempt to open a connection, in seconds.
 *
 * postgres.js retries a server that refuses for too many clients (53300) until
 * `connect_timeout` has passed, but looks at the timeout only after an attempt
 * fails, and its own backoff grows to 20 s between attempts: a 10-second
 * timeout made a request wait up to 23 s. Capped at 2 s, a request fails within
 * about two seconds of the timeout. The same wait paces reconnecting after a
 * database restart and listening again on a channel.
 */
export function connectBackoff(retries: number): number {
  return (0.5 + Math.random() / 2) * Math.min(3 ** retries / 100, 2);
}

/** How every engine connection to Postgres is opened: spread into its options. */
export const connectOptions = {
  connect_timeout: config.postgres.connectTimeoutMs / 1000,
  backoff: connectBackoff,
};
