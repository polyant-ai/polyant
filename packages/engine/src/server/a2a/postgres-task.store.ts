// SPDX-License-Identifier: AGPL-3.0-or-later

import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { resolveUserScope, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { Task, type ListTasksRequest, type ListTasksResponse } from "@a2a-js/sdk";

import { db } from "../../database/client.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { MAX_TASKS, TASK_TTL_MS } from "./bounded-task.store.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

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
 * Scoping is the SDK's (tenant, owner) plus the agent slug given to
 * {@link PostgresTaskStore.viewFor}: the endpoint mounts no authenticated user,
 * so the owner is one constant and the slug is what keeps one agent from
 * reading another's tasks.
 */
export class PostgresTaskStore {
  constructor(
    private readonly maxPerAgent: number = MAX_TASKS,
    private readonly ttlMs: number = TASK_TTL_MS,
    private readonly ownerResolver: (context: ServerCallContext) => string = resolveUserScope,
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
    const expiresAt = sql`now() + ${this.ttlMs} * interval '1 millisecond'`;
    const [row] = await db
      .insert(a2aTasks)
      .values({
        ...scope,
        taskId: task.id,
        contextId: task.contextId,
        state: task.status?.state ?? 0,
        task: Task.toJSON(task),
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [a2aTasks.agentSlug, a2aTasks.tenant, a2aTasks.owner, a2aTasks.taskId],
        set: { contextId: task.contextId, state: task.status?.state ?? 0, task: Task.toJSON(task), expiresAt },
      })
      // `xmax` is 0 on a row this statement inserted, and set on one it updated.
      .returning({ inserted: sql<boolean>`xmax = 0` });
    if (row?.inserted) await this.prune(slug);
  }

  async load(taskId: string, context: ServerCallContext, slug: string): Promise<Task | undefined> {
    const scope = this.scopeOf(context, slug);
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

  private scopeOf(context: ServerCallContext, slug: string) {
    return { agentSlug: slug, tenant: context.tenant ?? "", owner: this.ownerResolver(context) };
  }

  private inScope(scope: { agentSlug: string; tenant: string; owner: string }) {
    return and(
      eq(a2aTasks.agentSlug, scope.agentSlug),
      eq(a2aTasks.tenant, scope.tenant),
      eq(a2aTasks.owner, scope.owner),
    );
  }
}
