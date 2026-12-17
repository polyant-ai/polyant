// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { and, asc, eq, gt, inArray, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { resolveUserScope, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { Task, TaskState, taskStateToJSON, type ListTasksRequest, type ListTasksResponse } from "@a2a-js/sdk";
import { RequestMalformedError, UnsupportedOperationError } from "@a2a-js/sdk/errors";

import { contactConversationId } from "../../channels/outbound-conversation.js";
import { db } from "../../database/client.js";
import { createLogger } from "../../utils/create-logger.js";
import { a2aTasks } from "./a2a-tasks.schema.js";

const log = createLogger();

/**
 * Runs a store operation. The SDK hands a generic error's message to the
 * JSON-RPC caller, and a database error's message holds the SQL: the error is
 * logged here and the caller gets a fixed message.
 */
async function guarded<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof RequestMalformedError) throw err;
    log.error("A2A", `task store ${operation} failed`, err);
    throw new Error("Task store unavailable", { cause: err });
  }
}

/** Retention cap across all scopes. Active leases are never evicted. */
export const MAX_TASKS = 500;
/** Retention window for a stored task. Tasks are ephemeral (single-turn pipeline). */
export const TASK_TTL_MS = 10 * 60_000;
/** SDK default / maximum page size for `list`. */
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
export const TASK_LEASE_MS = 20_000;
const leaseUntil = sql`clock_timestamp() + ${TASK_LEASE_MS} * interval '1 millisecond'`;
const leaseExpired = or(isNull(a2aTasks.leaseExpiresAt), lte(a2aTasks.leaseExpiresAt, sql`now()`));

const cursorSchema = z.tuple([z.iso.datetime({ precision: 6 }), z.string().regex(/^[^\0]+$/)]);

function decodeCursor(token: string) {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString()));
  } catch {
    throw new RequestMalformedError("Invalid page token");
  }
}

/** The states after which a task never changes again (the SDK's own list). */
const TERMINAL_STATES = [
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
];

/** The states of a task whose turn is running; a task left in one of them by a turn that stopped is abandoned. */
const RUNNING_STATES: readonly TaskState[] = [TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING];

/**
 * Refuses a message sent to a task whose turn is still running, with the error
 * the A2A specification gives a task that cannot take further messages. The
 * SDK refuses only a task in a final state, and otherwise starts a second turn
 * on the task beside the one running. The task is read through `store`: a task
 * running here answers from its copy in memory, any other from the table, so
 * the refusal does not depend on where the turn runs. A task never returns to
 * a running state once it left it, so the answer cannot go stale before the
 * message is handled.
 */
export async function refuseMessageToRunningTask(
  store: TaskStore,
  taskId: string | undefined,
  context: ServerCallContext,
): Promise<void> {
  if (!taskId) return;
  const state = (await store.load(taskId, context))?.status?.state;
  if (state !== undefined && RUNNING_STATES.includes(state)) {
    throw new UnsupportedOperationError(`Task ${taskId} is still running and cannot take another message until it ends.`);
  }
}

interface Scope {
  slug: string;
  tenant: string;
  owner: string;
}

/** A task whose turn runs here: its latest copy, and the state last written to the table. */
interface Running {
  task: Task;
  writtenState: TaskState;
  expiresAt: number;
}

/**
 * The A2A {@link TaskStore}, in Postgres (`a2a_tasks`), so a task survives a
 * restart for `tasks/get`, `tasks/list`, `tasks/cancel` and a follow-up message.
 *
 * Tasks expire `ttlMs` after the last write or heartbeat. Above `maxSize`
 * we drop the oldest rows first, sparing active leases. Each row carries the
 * message history of a potentially unauthenticated caller.
 *
 * The SDK saves the task at every event of a turn, one per streamed chunk
 * included. Only a state change writes the task JSON. During a turn the task's
 * latest copy stays in memory, which answers its own reads from it. A reader
 * through another store sees the task at its last state, without the chunks
 * streamed since. A task that reached a final state is never overwritten with
 * another one, so a turn that ends after its task was canceled leaves it
 * canceled, and the copy in memory is dropped then: the reads answer the
 * table's final state. A task left in a running state by a turn that stopped
 * is closed as failed on read once the execution lease expires.
 *
 * Scoping matches the SDK — `tenant` from the call context, owner from an
 * {@link resolveUserScope}-shaped resolver — PLUS an agent slug supplied by the
 * caller through {@link PostgresTaskStore.viewFor}.
 *
 * The slug is not optional in practice: the JSON-RPC endpoint is mounted with
 * `UserBuilder.noAuthentication`, so `context.user` is always absent and
 * `resolveUserScope` collapses to the constant `"unknown"` for EVERY caller,
 * while `context.tenant` is never populated by our controller. Without the slug
 * the scope is one global constant and `ListTasks` on agent A returns the
 * tasks — message history included — of every other A2A agent, across
 * organizations.
 */
export class PostgresTaskStore {
  private readonly running = new Map<string, Running>();
  private readonly runnerId = randomUUID();

  constructor(
    private readonly maxSize: number = MAX_TASKS,
    private readonly ttlMs: number = TASK_TTL_MS,
    private readonly ownerResolver: (context: ServerCallContext) => string = resolveUserScope,
  ) {}

  /** One heartbeat per executing turn, independent of streamed events and cached snapshots. */
  async renew(slug: string, taskId: string, context: ServerCallContext): Promise<boolean> {
    const scope = this.scopeOf(context, slug);
    const [held] = await db.update(a2aTasks)
      .set({ leaseExpiresAt: leaseUntil, expiresAt: this.retainUntil() })
      .where(and(
        this.inScope(scope),
        eq(a2aTasks.taskId, taskId),
        eq(a2aTasks.runnerId, this.runnerId),
        inArray(a2aTasks.state, RUNNING_STATES),
        gt(a2aTasks.leaseExpiresAt, sql`clock_timestamp()`),
      ))
      .returning({ taskId: a2aTasks.taskId });
    const key = keyOf(scope, taskId);
    const local = this.running.get(key);
    if (!held) this.running.delete(key);
    else if (local) local.expiresAt = Date.now() + TASK_LEASE_MS;
    return !!held;
  }

  private retainUntil() {
    return sql`clock_timestamp() + ${this.ttlMs} * interval '1 millisecond'`;
  }

  /** Drops the copy in memory of `taskId`: its reads answer the table from now on. */
  forgetRunning(taskId: string): void {
    for (const key of this.running.keys()) if (key.endsWith(`\u0000${taskId}`)) this.running.delete(key);
  }

  /** A {@link TaskStore} whose tasks are scoped to one agent slug. */
  viewFor(slug: string): TaskStore {
    return {
      save: (task, context) => guarded("save", () => this.save(task, this.scopeOf(context, slug))),
      load: (taskId, context) => guarded("load", () => this.load(taskId, this.scopeOf(context, slug))),
      list: (params, context) => guarded("list", () => this.list(params, this.scopeOf(context, slug))),
    };
  }

  private async save(task: Task, scope: Scope): Promise<void> {
    const key = keyOf(scope, task.id);
    const state = task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
    const running = RUNNING_STATES.includes(state);
    const local = this.running.get(key);
    if (local && local.writtenState === state) {
      local.task = task;
      return;
    }

    const [row] = await db
      .insert(a2aTasks)
      .values({
        ...scope,
        taskId: task.id,
        contextId: task.contextId,
        // Set only on insert: a later state change must keep a rename.
        conversationId: contactConversationId(scope.slug, "agent", `a2a:${task.contextId}`),
        state,
        task: Task.toJSON(task) as object,
        runnerId: running ? this.runnerId : null,
        leaseExpiresAt: running ? leaseUntil : null,
        expiresAt: this.retainUntil(),
      })
      .onConflictDoUpdate({
        target: [a2aTasks.slug, a2aTasks.tenant, a2aTasks.owner, a2aTasks.taskId],
        set: {
          contextId: sql`excluded.context_id`,
          state: sql`excluded.state`,
          task: sql`excluded.task`,
          runnerId: sql`excluded.runner_id`,
          leaseExpiresAt: sql`excluded.lease_expires_at`,
          expiresAt: sql`excluded.expires_at`,
        },
        setWhere: and(
          or(notInArray(a2aTasks.state, TERMINAL_STATES), eq(a2aTasks.state, state)),
          state === TaskState.TASK_STATE_CANCELED
            ? undefined
            : or(isNull(a2aTasks.runnerId), eq(a2aTasks.runnerId, this.runnerId)),
        ),
      })
      .returning({ inserted: sql<boolean>`xmax = 0` });

    // A refused write drops only the snapshot. The executor continues polling until it exits.
    if (running && row) this.running.set(key, { task, writtenState: state, expiresAt: Date.now() + TASK_LEASE_MS });
    else this.running.delete(key);

    if (row?.inserted) await this.trim();
  }

  private async load(taskId: string, scope: Scope): Promise<Task | undefined> {
    const key = keyOf(scope, taskId);
    const local = this.running.get(key);
    if (local) {
      if (local.expiresAt > Date.now()) return local.task;
      this.running.delete(key);
    }
    const filter = and(this.inScope(scope), eq(a2aTasks.taskId, taskId), gt(a2aTasks.expiresAt, sql`now()`))!;
    await this.closeAbandoned(filter);
    const [row] = await db.select({ task: a2aTasks.task }).from(a2aTasks).where(filter);
    return row && Task.fromJSON(row.task);
  }

  private async list(params: ListTasksRequest, scope: Scope): Promise<ListTasksResponse> {
    const pageSize = Math.min(Math.max(params.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const cursor = params.pageToken ? decodeCursor(params.pageToken) : undefined;
    const filter = and(
      this.inScope(scope),
      gt(a2aTasks.expiresAt, sql`now()`),
      params.contextId ? eq(a2aTasks.contextId, params.contextId) : undefined,
      params.status ? eq(a2aTasks.state, params.status) : undefined,
    )!;
    if (!params.status || RUNNING_STATES.includes(params.status)) await this.closeAbandoned(filter);

    // Count before seeking. Preserve Postgres microseconds across pages, including tied creation times.
    const matching = db.select({
      taskId: a2aTasks.taskId,
      state: a2aTasks.state,
      task: a2aTasks.task,
      createdAt: a2aTasks.createdAt,
      total: sql<number>`count(*) over ()`.mapWith(Number).as("total"),
    }).from(a2aTasks).where(filter).as("matching");
    const rows = await db.select({
      taskId: matching.taskId,
      state: matching.state,
      task: matching.task,
      total: matching.total,
      time: sql<string>`to_char(${matching.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    }).from(matching)
      .where(cursor && sql`(${matching.createdAt}, ${matching.taskId}) > (${cursor[0]}::timestamptz, ${cursor[1]})`)
      .orderBy(asc(matching.createdAt), asc(matching.taskId))
      .limit(pageSize + 1);
    const last = rows[pageSize - 1];
    return {
      tasks: rows.slice(0, pageSize).map((r) => {
        const local = this.running.get(keyOf(scope, r.taskId));
        // A copy: the SDK trims `history` in place to honour `historyLength`, and a
        // later save of the running task would write the trimmed object back.
        return local && local.expiresAt > Date.now() && local.writtenState === r.state
          ? Task.fromJSON(Task.toJSON(local.task))
          : Task.fromJSON(r.task);
      }),
      nextPageToken: rows.length > pageSize && last
        ? Buffer.from(JSON.stringify([last.time, last.taskId])).toString("base64url")
        : "",
      pageSize,
      totalSize: rows[0]?.total ?? 0,
    };
  }

  /** Postgres rechecks state and lease under the row lock if a renewal or another reader won. */
  private async closeAbandoned(filter: SQL): Promise<void> {
    const failed = TaskState.TASK_STATE_FAILED;
    await db.update(a2aTasks)
      .set({
        state: failed,
        runnerId: null,
        leaseExpiresAt: null,
        task: sql`jsonb_set(${a2aTasks.task}, '{status}',
          jsonb_build_object('state', ${taskStateToJSON(failed)}::text, 'timestamp', now()))`,
      })
      .where(and(filter, inArray(a2aTasks.state, RUNNING_STATES), leaseExpired));
  }

  /** Drop expired tasks and, past the cap, the oldest tasks without a live lease. */
  private async trim(): Promise<void> {
    await db.execute(sql`
      delete from ${a2aTasks}
      where ${leaseExpired} and (${a2aTasks.expiresAt} <= now()
         or ctid in (select ctid from ${a2aTasks}
           order by coalesce(${a2aTasks.leaseExpiresAt} > now(), false) desc, ${a2aTasks.expiresAt} desc
           offset ${this.maxSize}))`);
    const now = Date.now();
    for (const [key, local] of this.running) if (local.expiresAt <= now) this.running.delete(key);
  }

  private scopeOf(context: ServerCallContext, slug: string): Scope {
    return { slug, tenant: context.tenant ?? "", owner: this.ownerResolver(context) };
  }

  private inScope(scope: Scope) {
    return and(eq(a2aTasks.slug, scope.slug), eq(a2aTasks.tenant, scope.tenant), eq(a2aTasks.owner, scope.owner));
  }
}

/** NUL cannot appear in a slug/tenant/owner/task id, so the key is unambiguous. */
function keyOf(scope: Scope, taskId: string): string {
  return `${scope.slug}\u0000${scope.tenant}\u0000${scope.owner}\u0000${taskId}`;
}

/** Drop the A2A tasks past their expiry, for the daily housekeeping. */
export async function deleteExpiredA2aTasks(): Promise<number> {
  const result = await db.execute(sql`delete from ${a2aTasks} where ${a2aTasks.expiresAt} <= now() and ${leaseExpired}`);
  return (result as unknown as { count?: number }).count ?? 0;
}
