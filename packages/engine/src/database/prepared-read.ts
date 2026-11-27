// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A read that runs on every turn, built once and then run with new values.
 *
 * drizzle turns a query builder into SQL text each time it runs, and on a
 * turn that runs a dozen reads that rebuilding is a measurable share of the
 * engine's CPU. A prepared read keeps the SQL it built on first use; each run
 * only binds its `sql.placeholder` values, and the rows still come from the
 * database, so nothing here can go stale. Built on first use, so importing a
 * store does not touch the database client.
 */
export function preparedRead<P>(name: string, build: () => { prepare(name: string): P }): () => P {
  let prepared: P | undefined;
  return () => (prepared ??= build().prepare(name));
}
