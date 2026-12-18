// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql, type SQL } from "drizzle-orm";

/**
 * One row per tool call of an assistant message, read from its persisted
 * `steps` (`StepDetail[]`, see `conversations/schema.ts`). The single place
 * that knows how to unnest them: `tool_call_events` is filled from it, and the
 * hourly tools rollup can aggregate straight from it for hours older than the
 * events' retention, with the same result.
 *
 * Output columns: agent_id (uuid), conversation_id, message_id, call_index
 * (smallint), tool, outcome ('ok' | 'error' | 'not_run'), duration_ms (int or
 * NULL), called_at (timestamptz).
 *
 * - `call_index` runs over the message: step order first, call order inside the
 *   step, starting at 0.
 * - `tool` is `toolName`, as `getToolUsage` groups it (a call without one is
 *   the empty string, so counts match that query).
 * - `outcome` follows the agent loop (`agents/supervisor/index.ts`): a result
 *   object holding an `error` key is a failed call (`hasError`), unless it also
 *   says `notRun: true`, which is a call the turn never ran (tool off, vetoed
 *   by the channel or the turn's authority). A call with no result in its step
 *   (the turn died before the tool answered) counts as an error.
 *   A call can carry its own `outcome` ('ok', 'error' or 'not_run'): it wins over what
 *   the step's results say, for steps whose results retention has removed.
 *   Calls and results are matched by `toolCallId` and, among those sharing an id in the
 *   step (providers without ids are normalised to ""), by occurrence: the n-th call with an
 *   id takes the n-th result with it, in array order.
 * - `duration_ms` is the call's `durationMs` (rounded, at least 0), NULL on
 *   rows written before the request path recorded it.
 * - `called_at` is the call's `startedAt` (when it is a valid timestamp), else the message's `created_at`.
 *
 * The agent is the live agent that owns the conversation: `instances.id` through
 * the conversation's slug, the same resolution `changeConversationLinks` uses.
 * A conversation whose agent is gone has no row.
 *
 * `messageWhere` filters on the aliases `cm` (conversation_messages), `c`
 * (conversations) and `i` (instances). It always applies to assistant messages
 * with a creation time.
 */
export function toolCallsFromStepsSql(messageWhere: SQL): SQL {
  return sql`
    SELECT t.agent_id, t.conversation_id, t.message_id, t.call_index, t.tool, t.outcome, t.duration_ms, t.called_at
    FROM (
      SELECT
        i.id AS agent_id,
        c.conversation_id AS conversation_id,
        cm.id AS message_id,
        (row_number() OVER (PARTITION BY cm.id ORDER BY s.ord, tc.ord) - 1)::int AS call_index,
        COALESCE(tc.call->>'toolName', '') AS tool,
        CASE
          WHEN tc.call->>'outcome' IN ('ok', 'error', 'not_run') THEN tc.call->>'outcome'
          WHEN res.found IS NOT TRUE THEN 'error'
          WHEN jsonb_typeof(res.result) = 'object' AND res.result->'notRun' = 'true'::jsonb THEN 'not_run'
          WHEN jsonb_typeof(res.result) = 'object' AND res.result ? 'error' THEN 'error'
          ELSE 'ok'
        END AS outcome,
        CASE WHEN jsonb_typeof(tc.call->'durationMs') = 'number'
          THEN LEAST(GREATEST(round((tc.call->>'durationMs')::numeric), 0), 2147483647)::int
        END AS duration_ms,
        COALESCE(
          CASE WHEN tc.call->>'startedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
            AND pg_input_is_valid(tc.call->>'startedAt', 'timestamptz')
            THEN (tc.call->>'startedAt')::timestamptz
          END,
          cm.created_at
        ) AS called_at
      FROM conversation_messages cm
      JOIN conversations c ON c.conversation_id = cm.conversation_id
      JOIN instances i ON i.slug = c.instance_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(cm.steps) = 'array' THEN cm.steps ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS s(step, ord)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.step->'toolCalls') = 'array' THEN s.step->'toolCalls' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS tc(call, ord)
      LEFT JOIN LATERAL (
        SELECT true AS found, r.result
        FROM (
          SELECT tr->'result' AS result, tr->>'toolCallId' AS id,
                 row_number() OVER (PARTITION BY tr->>'toolCallId' ORDER BY tr_ord) AS occ
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(s.step->'toolResults') = 'array' THEN s.step->'toolResults' ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS trs(tr, tr_ord)
        ) r
        WHERE r.id = tc.call->>'toolCallId'
          AND r.occ = (
            SELECT count(*) FROM jsonb_array_elements(s.step->'toolCalls') WITH ORDINALITY AS same(c, c_ord)
            WHERE same.c->>'toolCallId' = tc.call->>'toolCallId' AND same.c_ord <= tc.ord
          )
        LIMIT 1
      ) res ON true
      WHERE cm.role = 'assistant' AND cm.created_at IS NOT NULL AND ${messageWhere}
    ) t
    WHERE t.call_index < 32768
  `;
}
