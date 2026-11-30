// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { resolveUserScope, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { Task, TaskState, type ListTasksRequest, type ListTasksResponse } from "@a2a-js/sdk";

import { db } from "../../database/client.js";
import { createLogger } from "../../utils/create-logger.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { MAX_TASKS, TASK_TTL_MS } from "./bounded-task.store.js";

const log = createLogger();

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
/** How long a save that changes only a task's content (not its state) may wait to be written. */
const CONTENT_WRITE_DELAY_MS = 250;

const TERMINAL_STATES: ReadonlySet<number> = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);

interface Scope {
  agentSlug: string;
  tenant: string;
  owner: string;
}

/** A task this process is writing: its latest version, and what reached the database. */
interface Written {
  task: Task;
  scope: Scope;
  /** The state of the last version written; undefined before the first write. */
  writtenState?: number;
  /** A pending write of a content-only change. */
  timer?: ReturnType<typeof setTimeout>;
  /** The chain of this task's writes, so a later version never lands before an earlier one. */
  writing: Promise<void>;
  touchedAt: number;
}

/**
 * A {@link TaskStore} in Postgres, so every engine process sees the same tasks:
 * `tasks/get`, a follow-up or `tasks/cancel` may reach another process than
 * the one that ran the turn, and a restart no longer forgets them.
 *
 * Same bounds as {@link BoundedTaskStore}: a task lives {@link TASK_TTL_MS}
 * after its last save, and one agent keeps at most {@link MAX_TASKS}, the
 * oldest going first, because the endpoint can be public and every task holds
 * its message history. Expired rows are deleted whenever a new task is saved.
 *
 * The SDK saves the whole task on every event, one per streamed text chunk. A
 * save that changes the task's state is written before it returns; one that
 * only adds content is written at most {@link CONTENT_WRITE_DELAY_MS} later,
 * folded with the saves after it. This process reads its own latest version
 * meanwhile; another process may see the content up to that delay late, never
 * the state.
 *
 * Scoping is the SDK's (tenant, owner) plus the agent slug given to
 * {@link PostgresTaskStore.viewFor}: the endpoint mounts no authenticated user,
 * so the owner is one constant and the slug is what keeps one agent from
 * reading another's tasks.
 */
export class PostgresTaskStore {
  private readonly written = new Map<string, Written>();

  constructor(
    private readonly maxPerAgent: number = MAX_TASKS,
    private readonly ttlMs: number = TASK_TTL_MS,
    private readonly ownerResolver: (context: ServerCallContext) => string = resolveUserScope,
    private readonly contentWriteDelayMs: number = CONTENT_WRITE_DELAY_MS,
  ) {}

  /** The {@link TaskStore} of one agent. */
  viewFor(slug: string): TaskStore {
    return {
      save: (task, context) => this.save(task, context, slug),
      load: (taskId, context) => this.load(taskId, context, slug),
      list: (params, context) => this.list(params, context, slug),
    };
  }

  async save(task: Task, context: ServerCallContext, slug: string): Promise<void> {
    const scope = this.scopeOf(context, slug);
    const key = keyOf(scope, task.id);
    this.forgetIdle();
    const entry = this.written.get(key) ?? { task, scope, writing: Promise.resolve(), touchedAt: 0 };
    entry.task = structuredClone(task);
    entry.touchedAt = Date.now();
    this.written.set(key, entry);

    if (entry.writtenState === stateOf(task)) {
      entry.timer ??= setTimeout(() => {
        entry.timer = undefined;
        this.write(key, entry).catch((err: unknown) => log.error("A2A", `could not save task "${task.id}"`, err));
      }, this.contentWriteDelayMs);
      entry.timer.unref?.();
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    await this.write(key, entry);
  }

  async load(taskId: string, context: ServerCallContext, slug: string): Promise<Task | undefined> {
    const scope = this.scopeOf(context, slug);
    const own = this.written.get(keyOf(scope, taskId));
    if (own && Date.now() - own.touchedAt < this.ttlMs) return structuredClone(own.task);
    const [row] = await db
      .select({ task: a2aTasks.task })
      .from(a2aTasks)
      .where(and(this.inScope(scope), eq(a2aTasks.taskId, taskId), gt(a2aTasks.expiresAt, sql`now()`)));
    return row ? Task.fromJSON(row.task) : undefined;
  }

  async list(params: ListTasksRequest, context: ServerCallContext, slug: string): Promise<ListTasksResponse> {
    const scope = this.scopeOf(context, slug);
    const rows = await db
      .select({ task: a2aTasks.task })
      .from(a2aTasks)
      .where(
        and(
          this.inScope(scope),
          gt(a2aTasks.expiresAt, sql`now()`),
          params.contextId ? eq(a2aTasks.contextId, params.contextId) : undefined,
          params.status ? eq(a2aTasks.state, params.status) : undefined,
        ),
      )
      .orderBy(asc(a2aTasks.createdAt));
    const pageSize = Math.min(Math.max(params.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    return {
      tasks: rows.slice(0, pageSize).map((r) => Task.fromJSON(r.task)),
      // No pagination: an agent keeps at most `maxPerAgent` short-lived tasks.
      nextPageToken: "",
      pageSize,
      totalSize: rows.length,
    };
  }

  /** Write the entry's latest version after any write already under way; forget a finished task. */
  private write(key: string, entry: Written): Promise<void> {
    const run = entry.writing.then(async () => {
      const task = entry.task;
      const inserted = await this.upsert(task, entry.scope);
      entry.writtenState = stateOf(task);
      if (inserted) await this.prune(entry.scope.agentSlug);
      if (entry.task === task && !entry.timer && TERMINAL_STATES.has(stateOf(task))) this.written.delete(key);
    });
    entry.writing = run.catch(() => undefined);
    return run;
  }

  /** True when the row is new. */
  private async upsert(task: Task, scope: Scope): Promise<boolean> {
    const expiresAt = sql`now() + ${this.ttlMs} * interval '1 millisecond'`;
    const json = Task.toJSON(task);
    const [row] = await db
      .insert(a2aTasks)
      .values({ ...scope, taskId: task.id, contextId: task.contextId, state: stateOf(task), task: json, expiresAt })
      .onConflictDoUpdate({
        target: [a2aTasks.agentSlug, a2aTasks.tenant, a2aTasks.owner, a2aTasks.taskId],
        set: { contextId: task.contextId, state: stateOf(task), task: json, expiresAt },
      })
      // `xmax` is 0 on a row this statement inserted, and set on one it updated.
      .returning({ inserted: sql<boolean>`xmax = 0` });
    return row?.inserted ?? false;
  }

  /** Drop expired tasks, and the oldest of this agent's beyond the cap. */
  private async prune(slug: string): Promise<void> {
    await db.delete(a2aTasks).where(lte(a2aTasks.expiresAt, sql`now()`));
    const surplus = db
      .select({ taskId: a2aTasks.taskId })
      .from(a2aTasks)
      .where(eq(a2aTasks.agentSlug, slug))
      .orderBy(sql`${a2aTasks.createdAt} desc`)
      .offset(this.maxPerAgent);
    await db.delete(a2aTasks).where(and(eq(a2aTasks.agentSlug, slug), inArray(a2aTasks.taskId, surplus)));
  }

  /** Forget tasks this process stopped saving, so its memory holds only the ones it is running. */
  private forgetIdle(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, entry] of this.written) {
      if (entry.touchedAt < cutoff && !entry.timer) this.written.delete(key);
    }
  }

  private scopeOf(context: ServerCallContext, slug: string): Scope {
    return { agentSlug: slug, tenant: context.tenant ?? "", owner: this.ownerResolver(context) };
  }

  private inScope(scope: Scope) {
    return and(
      eq(a2aTasks.agentSlug, scope.agentSlug),
      eq(a2aTasks.tenant, scope.tenant),
      eq(a2aTasks.owner, scope.owner),
    );
  }
}

/** NUL cannot appear in a slug, tenant, owner or task id, so the key is unambiguous. */
function keyOf(scope: Scope, taskId: string): string {
  return [scope.agentSlug, scope.tenant, scope.owner, taskId].join("\u0000");
}

function stateOf(task: Task): number {
  return task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
}
