// SPDX-License-Identifier: AGPL-3.0-or-later

import { analyticsClient, queryClient } from "./client.js";

/**
 * The table and index blocks Postgres touches for the statements `work` sends about `table`,
 * counts left out: each one is run again under EXPLAIN. Unlike a time, the figure does not
 * depend on how loaded the machine is.
 */
export async function blocksRead(table: string, work: () => Promise<unknown>): Promise<number> {
  const statements: Array<[text: string, parameters: never[]]> = [];
  const clients = [queryClient, analyticsClient].map((client) => client.options as { debug: unknown });
  const previous = clients.map((options) => options.debug);
  for (const options of clients) {
    options.debug = (_connection: number, text: string, parameters: never[]) => statements.push([text, parameters]);
  }
  try {
    await work();
  } finally {
    clients.forEach((options, i) => (options.debug = previous[i]));
  }

  const reads = statements.filter(([text]) => text.includes(table) && !/count\(\*\)/i.test(text));
  if (reads.length === 0) throw new Error(`no statement read ${table}`);
  let blocks = 0;
  for (const [text, parameters] of reads) {
    const [row] = await queryClient.unsafe<Array<{ "QUERY PLAN": unknown }>>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
      parameters,
    );
    const answer = row!["QUERY PLAN"];
    const [{ Plan: total }] = (typeof answer === "string" ? JSON.parse(answer) : answer) as [{ Plan: Record<string, number> }];
    blocks += total["Shared Hit Blocks"]! + total["Shared Read Blocks"]!;
  }
  return blocks;
}
