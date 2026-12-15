// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { resolveUserScope, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { Task, TaskState, type ListTasksRequest, type ListTasksResponse } from "@a2a-js/sdk";
import { RequestMalformedError, UnsupportedOperationError } from "@a2a-js/sdk/errors";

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
    log.error("A2A", `task store ${operation} failed`, err);
    throw new Error("Task store unavailable", { cause: err });
  }
}

/** Maximum number of retained tasks across all tenants/owners/slugs. */
export const MAX_TASKS = 500;
/** Retention window for a stored task. Tasks are ephemeral (single-turn pipeline). */
export const TASK_TTL_MS = 10 * 60_000;
/** SDK default / maximum page size for `list`. */
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

/** The states after which a task never changes again (the SDK's own list). */
const TERMINAL_STATES: readonly TaskState[] = [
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

/**
 * How a task in a running state, whose turn does not run here, is told from
 * one still running: a row not written for longer than `abandonedAfterMs()`
 * is abandoned. The age is measured on the database clock. Without shared
 * liveness evidence, remote tasks are retained until their normal expiry.
 */
export interface TaskLiveness {
  abandonedAfterMs(): number;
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
  rejected?: boolean;
}

/**
 * The A2A {@link TaskStore}, in Postgres (`a2a_tasks`), so a task survives a
 * restart for `tasks/get`, `tasks/list`, `tasks/cancel` and a follow-up message.
 *
 * Bounded as the in-memory store it replaces: a task lives `ttlMs` past its
 * last write, and at most `maxSize` tasks are kept across every agent, the
 * longest unwritten dropped first. The SDK saves every task WITH its message
 * history, so an unbounded store would let an (optionally unauthenticated) A2A
 * caller grow the table one task per request.
 *
 * The SDK saves the task at every event of a turn, one per streamed chunk
 * included. Only a change of state is written: while its turn runs, the task's
 * latest copy stays in memory, which answers its own reads from it. A reader
 * through another store sees the task at its last state, without the chunks
 * streamed since. A task that reached a final state is never overwritten with
 * another one, so a turn that ends after its task was canceled leaves it
 * canceled. A rejected nonterminal write keeps the turn in the cancellation
 * poll while reads answer the table's final state. A task left in a running state by a turn that stopped
 * (see {@link TaskLiveness}) is closed as failed when it is read.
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
  private liveness: TaskLiveness;

  constructor(
    private readonly maxSize: number = MAX_TASKS,
    private readonly ttlMs: number = TASK_TTL_MS,
    private readonly ownerResolver: (context: ServerCallContext) => string = resolveUserScope,
    private readonly onRemoteCancel?: (taskId: string) => void,
  ) {
    this.liveness = { abandonedAfterMs: () => Number.POSITIVE_INFINITY };
  }

  setLiveness(liveness: TaskLiveness): void {
    this.liveness = liveness;
  }

  /** The tasks whose latest copy is in memory, by agent slug and task id. */
  runningTasks(): Array<{ slug: string; taskId: string }> {
    return [...this.running.keys()].map((key) => {
      const parts = key.split("\u0000");
      return { slug: parts[0]!, taskId: parts[3]! };
    });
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
      list: async (params, context) => {
        const cursor = parsePageToken(params.pageToken);
        return guarded("list", () => this.list(params, this.scopeOf(context, slug), cursor));
      },
    };
  }

  private async save(task: Task, scope: Scope): Promise<void> {
    const key = keyOf(scope, task.id);
    const state = task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
    const final = TERMINAL_STATES.includes(state);
    const local = this.running.get(key);
    if (local && !local.rejected && !final && local.writtenState === state) {
      local.task = task;
      local.expiresAt = Date.now() + this.ttlMs;
      return;
    }

    const [row] = await db
      .insert(a2aTasks)
      .values({
        ...scope,
        taskId: task.id,
        contextId: task.contextId,
        state,
        task: Task.toJSON(task) as object,
        expiresAt: sql`now() + make_interval(secs => ${this.ttlMs / 1000}::float8)`,
      })
      .onConflictDoUpdate({
        target: [a2aTasks.slug, a2aTasks.tenant, a2aTasks.owner, a2aTasks.taskId],
        set: {
          contextId: sql`excluded.context_id`,
          state: sql`excluded.state`,
          task: sql`excluded.task`,
          expiresAt: sql`excluded.expires_at`,
        },
        setWhere: sql`${a2aTasks.state} not in (${sql.join(TERMINAL_STATES.map((s) => sql`${s}`), sql`, `)}) or ${a2aTasks.state} = excluded.state`,
      })
      .returning({ inserted: sql<boolean>`xmax = 0` });

    // A refused write reads from the table but remains in the cancellation poll until the turn ends.
    if (!row && local) {
      local.rejected = true;
      const [stored] = await db.select({ state: a2aTasks.state }).from(a2aTasks)
        .where(and(this.inScope(scope), eq(a2aTasks.taskId, task.id)));
      if (stored?.state === TaskState.TASK_STATE_CANCELED) this.onRemoteCancel?.(task.id);
    } else if (final) this.running.delete(key);
    else if (row) this.running.set(key, { task, writtenState: state, expiresAt: Date.now() + this.ttlMs });

    if (row?.inserted) await this.trim();
  }

  private async load(taskId: string, scope: Scope): Promise<Task | undefined> {
    const key = keyOf(scope, taskId);
    const local = this.running.get(key);
    if (local) {
      if (!local.rejected && local.expiresAt > Date.now()) return local.task;
      if (!local.rejected) this.running.delete(key);
    }
    const [row] = await db
      .select(this.rowColumns())
      .from(a2aTasks)
      .where(and(this.inScope(scope), eq(a2aTasks.taskId, taskId), gt(a2aTasks.expiresAt, sql`now()`)));
    if (!row) return undefined;
    const [task] = await this.closeAbandoned(scope, [row]);
    return task;
  }

  private async list(params: ListTasksRequest, scope: Scope, cursor?: [string, string]): Promise<ListTasksResponse> {
    const pageSize = Math.min(Math.max(params.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const base = and(
      this.inScope(scope), gt(a2aTasks.expiresAt, sql`now()`),
      params.contextId ? eq(a2aTasks.contextId, params.contextId) : undefined,
    );
    const maxAge = this.liveness.abandonedAfterMs();
    if (Number.isFinite(maxAge)) {
      const candidates = await db.select({ taskId: a2aTasks.taskId }).from(a2aTasks)
        .where(and(base, inArray(a2aTasks.state, [...RUNNING_STATES]),
          sql`${a2aTasks.expiresAt} < now() - make_interval(secs => ${(maxAge - this.ttlMs) / 1000}::float8)`));
      const ids = candidates.filter(({ taskId }) => !this.running.has(keyOf(scope, taskId))).map(({ taskId }) => taskId);
      if (ids.length > 0) {
        const running = await db.select(this.rowColumns()).from(a2aTasks).where(and(base, inArray(a2aTasks.taskId, ids)));
        await this.closeAbandoned(scope, running);
      }
    }
    const matching = and(base, params.status ? eq(a2aTasks.state, params.status) : undefined);
    const [count] = await db.select({ total: sql<number>`count(*)`.mapWith(Number) }).from(a2aTasks).where(matching);
    const rows = await db
      .select({
        ...this.rowColumns(),
        created: sql<string>`to_char(${a2aTasks.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(a2aTasks)
      .where(and(matching, cursor ? sql`(${a2aTasks.createdAt}, ${a2aTasks.taskId}) > (${cursor[0]}::timestamptz, ${cursor[1]})` : undefined))
      .orderBy(asc(a2aTasks.createdAt), asc(a2aTasks.taskId))
      .limit(pageSize + 1);
    const page = rows.slice(0, pageSize).map((row) => {
      const local = this.running.get(keyOf(scope, row.taskId));
      const task = local && !local.rejected && !TERMINAL_STATES.includes(row.state as TaskState) ? local.task : Task.fromJSON(row.task);
      return { row, task };
    });
    const last = page.at(-1)?.row;
    return {
      tasks: page.map(({ task }) => task),
      nextPageToken: rows.length > page.length && last
        ? Buffer.from(JSON.stringify([last.created, last.taskId])).toString("base64url") : "",
      pageSize,
      totalSize: count?.total ?? 0,
    };
  }

  /** Drop the expired tasks and, past the cap, those written longest ago. Runs once per new task. */
  private async trim(): Promise<void> {
    await db.execute(sql`
      delete from ${a2aTasks}
      where ${a2aTasks.expiresAt} <= now()
         or ctid in (select ctid from ${a2aTasks} order by ${a2aTasks.expiresAt} desc offset ${this.maxSize})`);
    const now = Date.now();
    for (const [key, local] of this.running) if (local.expiresAt <= now) this.running.delete(key);
  }

  private rowColumns() {
    return {
      taskId: a2aTasks.taskId,
      task: a2aTasks.task,
      state: a2aTasks.state,
      // Since its last write, on the database clock: a row lives `ttlMs` past it.
      ageMs: sql<number>`(extract(epoch from now() - ${a2aTasks.expiresAt}) * 1000)::float8 + ${this.ttlMs}`.mapWith(Number),
    };
  }

  /**
   * The rows' tasks, with those left in a running state by a turn that stopped
   * closed as failed: written so, and returned so. A task whose turn runs here
   * is never closed. Writes only when it finds one.
   */
  private async closeAbandoned(
    scope: Scope,
    rows: Array<{ taskId: string; task: unknown; state: number; ageMs: number }>,
  ): Promise<Task[]> {
    const maxAge = this.liveness.abandonedAfterMs();
    const tasks = rows.map((r) => Task.fromJSON(r.task));
    const abandoned = rows.flatMap((r, index) =>
      RUNNING_STATES.includes(r.state as TaskState) && r.ageMs > maxAge && !this.running.has(keyOf(scope, r.taskId))
        ? [index]
        : [],
    );
    if (abandoned.length === 0) return tasks;
    const timestamp = new Date().toISOString();
    // The age is checked again in the write: a task written since the read is alive and stays as it is.
    const quietFor = sql`make_interval(secs => ${(maxAge - this.ttlMs) / 1000}::float8)`;
    await db.transaction(async (tx) => {
      for (const index of abandoned) {
        const closed: Task = {
          ...tasks[index]!,
          status: { state: TaskState.TASK_STATE_FAILED, message: undefined, timestamp },
        };
        const updated = await tx
          .update(a2aTasks)
          .set({ state: TaskState.TASK_STATE_FAILED, task: Task.toJSON(closed) as object })
          .where(and(
            this.inScope(scope),
            eq(a2aTasks.taskId, rows[index]!.taskId),
            inArray(a2aTasks.state, [...RUNNING_STATES]),
            sql`${a2aTasks.expiresAt} < now() - ${quietFor}`,
          ))
          .returning({ taskId: a2aTasks.taskId });
        if (updated.length > 0) tasks[index] = closed;
      }
    });
    return tasks;
  }

  private scopeOf(context: ServerCallContext, slug: string): Scope {
    return { slug, tenant: context.tenant ?? "", owner: this.ownerResolver(context) };
  }

  private inScope(scope: Scope) {
    return and(eq(a2aTasks.slug, scope.slug), eq(a2aTasks.tenant, scope.tenant), eq(a2aTasks.owner, scope.owner));
  }
}

function parsePageToken(token: string): [string, string] | undefined {
  if (!token) return undefined;
  try {
    const bytes = Buffer.from(token, "base64url");
    const decoded: unknown = JSON.parse(bytes.toString("utf8"));
    if (bytes.toString("base64url") !== token || !Array.isArray(decoded) || decoded.length !== 2 ||
        typeof decoded[0] !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(decoded[0]) ||
        decoded[0].startsWith("0000") || new Date(decoded[0]).toISOString() !== `${decoded[0].slice(0, 23)}Z` ||
        typeof decoded[1] !== "string" || decoded[1].includes("\u0000")) throw new Error();
    return [decoded[0], decoded[1]];
  } catch {
    throw new RequestMalformedError("Invalid page token");
  }
}

/** NUL cannot appear in a slug/tenant/owner/task id, so the key is unambiguous. */
function keyOf(scope: Scope, taskId: string): string {
  return `${scope.slug}\u0000${scope.tenant}\u0000${scope.owner}\u0000${taskId}`;
}

/** Drop the A2A tasks past their expiry, for the daily housekeeping. */
export async function deleteExpiredA2aTasks(): Promise<number> {
  const result = await db.execute(sql`delete from ${a2aTasks} where ${a2aTasks.expiresAt} <= now()`);
  return (result as unknown as { count?: number }).count ?? 0;
}
