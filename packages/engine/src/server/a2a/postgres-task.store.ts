// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";
import { resolveUserScope, type ServerCallContext, type TaskStore } from "@a2a-js/sdk/server";
import { Task, TaskState, type ListTasksRequest, type ListTasksResponse } from "@a2a-js/sdk";
import { A2AError } from "@a2a-js/sdk/errors";

import { db } from "../../database/client.js";
import { createLogger } from "../../utils/create-logger.js";
import { a2aTasks } from "./a2a-tasks.schema.js";
import { MAX_TASKS, TASK_TTL_MS } from "./bounded-task.store.js";

const log = createLogger();

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
/** How long a save that changes only a task's content (not its state) may wait to be written. */
const CONTENT_WRITE_DELAY_MS = 250;
/** How long a running turn's claim on its task lasts without renewal; renewed every third of it. */
export const TASK_LEASE_MS = 30_000;
/** How long a finished turn's task stays cached here, for the SDK's last saves after the turn returns. */
const RELEASED_GRACE_MS = 2_000;

export const TERMINAL_STATES: ReadonlySet<number> = new Set([
  TaskState.TASK_STATE_COMPLETED,
  TaskState.TASK_STATE_FAILED,
  TaskState.TASK_STATE_CANCELED,
  TaskState.TASK_STATE_REJECTED,
]);
const TERMINAL_LIST = sql.raw([...TERMINAL_STATES].join(","));

interface Scope {
  instanceId: string;
  owner: string;
}

/** Who runs a task's turn, as the database records it. */
export interface TaskOwnership {
  state: number;
  /** True while some process's claim on the turn is renewed. */
  leaseLive: boolean;
  /** True when that process is this one. */
  heldHere: boolean;
}

/** One agent's tasks, plus what the cancel path needs to know about a turn. */
export interface A2aTaskView extends TaskStore {
  ownership(taskId: string, context: ServerCallContext): Promise<TaskOwnership | undefined>;
}

/** A turn running here: where it saves, how to stop it, and when the database last confirmed its claim. */
interface Claim {
  scope?: Scope;
  /** Stops the turn when the claim is lost. */
  onLost?: () => void;
  lastConfirmed: number;
  /** The database recorded this process as the holder at least once. */
  recorded: boolean;
  /** The turn's executor started: from then on the claim ends with the turn. */
  started: boolean;
  /** Fires `onLost` at the local deadline, whatever a renewal still pending does. */
  deadline?: ReturnType<typeof setTimeout>;
}

/** A task whose turn runs here: its latest version, and what the database confirmed. */
interface Running {
  scope: Scope;
  /** Latest version this process accepted; its state is always one the database confirmed. */
  task?: Task;
  version?: number;
  confirmedState?: number;
  /** A pending write of a content-only change. */
  timer?: ReturnType<typeof setTimeout>;
  /** This task's writes in order, so a later version never lands before an earlier one. */
  writing: Promise<void>;
}

export interface PostgresTaskStoreOptions {
  maxPerAgent?: number;
  ttlMs?: number;
  leaseMs?: number;
  contentWriteDelayMs?: number;
  ownerResolver?: (context: ServerCallContext) => string;
}

/**
 * A {@link TaskStore} in Postgres, so every engine process sees the same tasks:
 * `tasks/get`, a follow-up or `tasks/cancel` may reach another process than
 * the one that runs the turn, and a restart no longer forgets them.
 *
 * Scope. Tasks belong to the agent's id, never its slug, and inside it to the
 * SDK's owner. The A2A `tenant` of a request is ignored: the agent's key
 * authorizes the whole agent, so a caller-chosen tenant would partition
 * nothing it is not already allowed to read.
 *
 * Writes. Each write is conditional on the version this process last read or
 * wrote, so a writer that missed another's change is refused instead of
 * overwriting it. Two rules hold whatever the version: a finished task
 * (completed, failed, canceled, rejected) is never put back to a running
 * state, and a finished state replaces a running one even from a writer that
 * missed a content change. Errors reach the SDK as an engine message with the
 * SQLSTATE only, never the query or the task.
 *
 * Running turns. A process running a task's turn {@link hold}s it: its saves
 * record this process and a lease renewed every third of
 * {@link TASK_LEASE_MS}. A task whose lease lapsed has no turn left to stop.
 * While it holds a task, this process serves the task's reads from its own
 * latest version: the SDK loads and saves the whole task on every streamed
 * chunk, so a save that only adds content is written at most
 * {@link CONTENT_WRITE_DELAY_MS} later, folded with the ones after it, while a
 * state change is written before the save returns. Another process may see
 * content that late, never a state.
 *
 * Bounds as {@link BoundedTaskStore}: a task lives {@link TASK_TTL_MS} after its
 * last save, unless a turn still holds it, and one agent keeps at most
 * {@link MAX_TASKS}; `sweepExpiredHandoffs` deletes expired rows.
 */
export class PostgresTaskStore {
  /** This process, as recorded in `holder`. */
  readonly holderId = randomUUID();
  private readonly maxPerAgent: number;
  private readonly ttlMs: number;
  private readonly leaseMs: number;
  private readonly contentWriteDelayMs: number;
  private readonly ownerResolver: (context: ServerCallContext) => string;
  /** instanceId+taskId -> the claim of a turn running here. */
  private readonly leased = new Map<string, Claim>();
  /** Tasks whose turn runs (or just ran) here, by full key. */
  private readonly running = new Map<string, Running>();
  /** The version of each task last read from the database, for the next conditional write. */
  private readonly seenVersions = new Map<string, { version: number; at: number }>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(options: PostgresTaskStoreOptions = {}) {
    this.maxPerAgent = options.maxPerAgent ?? MAX_TASKS;
    this.ttlMs = options.ttlMs ?? TASK_TTL_MS;
    this.leaseMs = options.leaseMs ?? TASK_LEASE_MS;
    this.contentWriteDelayMs = options.contentWriteDelayMs ?? CONTENT_WRITE_DELAY_MS;
    this.ownerResolver = options.ownerResolver ?? resolveUserScope;
  }

  /** The {@link TaskStore} of one agent, by its id. */
  viewFor(instanceId: string): A2aTaskView {
    return {
      save: (task, context) => this.save(task, context, instanceId),
      load: (taskId, context) => this.load(taskId, context, instanceId),
      list: (params, context) => this.list(params, context, instanceId),
      ownership: (taskId, context) => this.ownership(taskId, context, instanceId),
    };
  }

  /**
   * Claim an existing task for a follow-up turn, atomically: only when no live
   * claim of another process holds it, and no turn of this process runs it.
   * `busy` means another turn runs the task; `claimed` means this process may
   * start one (also when the task does not exist: the SDK then refuses it).
   * Release the claim with {@link release} if the turn does not start.
   */
  async claim(instanceId: string, taskId: string, context: ServerCallContext): Promise<"claimed" | "busy"> {
    const lk = leaseKey(instanceId, taskId);
    if (this.leased.has(lk)) return "busy";
    const scope = this.scopeOf(context, instanceId);
    this.leased.set(lk, this.armed(lk, { scope, lastConfirmed: Date.now(), recorded: false, started: false }));
    this.startHeartbeat();
    try {
      const taken = await guarded("claim", () =>
        db.execute(sql`
          UPDATE a2a_tasks SET holder = ${this.holderId},
            lease_expires_at = clock_timestamp() + ${this.leaseMs} * interval '1 millisecond'
          WHERE instance_id = ${instanceId} AND owner = ${scope.owner} AND task_id = ${taskId}
            AND (holder IS NULL OR holder = ${this.holderId}
              OR lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
            AND expires_at > clock_timestamp()
          RETURNING version`),
      );
      if (taken.length > 0) {
        const claim = this.leased.get(lk);
        if (claim) claim.recorded = true;
        return "claimed";
      }
      // Not taken: held by another live turn, or absent or expired, which the
      // SDK reports as not found. Nothing was claimed either way.
      const live = await guarded("claim", () =>
        db.execute(sql`
          SELECT 1 FROM a2a_tasks
          WHERE instance_id = ${instanceId} AND owner = ${scope.owner} AND task_id = ${taskId}
            AND (expires_at > clock_timestamp() OR lease_expires_at > clock_timestamp())`),
      );
      this.drop(lk);
      return live.length > 0 ? "busy" : "claimed";
    } catch (err) {
      this.drop(lk);
      throw err;
    }
  }

  /**
   * A turn for `taskId` starts here: its saves claim the task until
   * {@link release}. `onLost` stops the turn when the claim is lost: another
   * process took it, or no renewal was confirmed for nearly the claim's whole
   * span (a local deadline, independent of any pending renewal).
   */
  hold(instanceId: string, taskId: string, onLost?: () => void): void {
    const lk = leaseKey(instanceId, taskId);
    const claim = this.leased.get(lk) ?? this.armed(lk, { lastConfirmed: Date.now(), recorded: false, started: false });
    claim.onLost = onLost;
    claim.started = true;
    this.leased.set(lk, claim);
    this.startHeartbeat();
  }

  /**
   * A follow-up's turn did not happen. Its claim is released only if its
   * executor never started: once started, the claim ends with the turn, or
   * with the abort of a lost claim, never while the turn may still run.
   */
  abandonClaim(instanceId: string, taskId: string): void {
    const claim = this.leased.get(leaseKey(instanceId, taskId));
    if (claim && !claim.started) this.release(instanceId, taskId);
  }

  /**
   * The turn ended. Its last saves may still follow, so its cached version
   * stays a moment, and the claim is cleared in the database after that moment
   * unless a finished state already cleared it.
   */
  release(instanceId: string, taskId: string): void {
    const lk = leaseKey(instanceId, taskId);
    const scope = this.leased.get(lk)?.scope;
    this.drop(lk);
    if (this.leased.size === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    setTimeout(() => {
      if (this.leased.has(lk)) return;
      if (scope) {
        const key = fullKey(scope, taskId);
        const entry = this.running.get(key);
        if (entry && !entry.timer) this.running.delete(key);
      }
      void guarded("claim release", () =>
        db.execute(sql`
          UPDATE a2a_tasks SET holder = NULL, lease_expires_at = NULL
          WHERE instance_id = ${instanceId} AND task_id = ${taskId} AND holder = ${this.holderId}`),
      ).catch(() => undefined);
    }, RELEASED_GRACE_MS).unref?.();
  }

  private startHeartbeat(): void {
    this.heartbeat ??= setInterval(() => void this.renewLeases(), this.renewEveryMs());
    this.heartbeat.unref?.();
  }

  private renewEveryMs(): number {
    return Math.max(10, Math.floor(this.leaseMs / 3));
  }

  /** Stop renewing claims (shutdown and tests); the leases lapse on their own. */
  stop(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const claim of this.leased.values()) if (claim.deadline) clearTimeout(claim.deadline);
    this.leased.clear();
  }

  async save(task: Task, context: ServerCallContext, instanceId: string): Promise<void> {
    const scope = this.scopeOf(context, instanceId);
    const key = fullKey(scope, task.id);
    const state = stateOf(task);
    const lk = leaseKey(instanceId, task.id);
    const claim = this.leased.get(lk);
    if (claim) claim.scope = scope;
    const entry = this.leased.has(lk) || this.running.has(key) ? this.runningEntry(key, scope) : undefined;

    if (!entry) {
      await this.writeOnce(key, scope, structuredClone(task));
      return;
    }
    if (entry.task && entry.confirmedState === state && !TERMINAL_STATES.has(state)) {
      entry.task = structuredClone(task);
      entry.timer ??= setTimeout(() => {
        entry.timer = undefined;
        if (!entry.task) return;
        this.write(key, entry, entry.task, false).catch(() => {
          // Already logged without its content; this process reads the database from now on.
          if (this.running.get(key) === entry) this.running.delete(key);
        });
      }, this.contentWriteDelayMs);
      entry.timer.unref?.();
      return;
    }
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    await this.write(key, entry, structuredClone(task), true);
  }

  async load(taskId: string, context: ServerCallContext, instanceId: string): Promise<Task | undefined> {
    const scope = this.scopeOf(context, instanceId);
    const key = fullKey(scope, taskId);
    const own = this.running.get(key);
    if (own?.task) return structuredClone(own.task);
    const rows = await guarded("load", () =>
      db
        .select({ task: a2aTasks.task, version: a2aTasks.version })
        .from(a2aTasks)
        .where(and(this.inScope(scope), eq(a2aTasks.taskId, taskId), alive())),
    );
    const row = rows[0];
    if (!row) return undefined;
    this.forgetOldVersions();
    this.seenVersions.set(key, { version: row.version, at: Date.now() });
    return Task.fromJSON(row.task);
  }

  async list(params: ListTasksRequest, context: ServerCallContext, instanceId: string): Promise<ListTasksResponse> {
    const scope = this.scopeOf(context, instanceId);
    const rows = await guarded("list", () =>
      db
        .select({ task: a2aTasks.task })
        .from(a2aTasks)
        .where(
          and(
            this.inScope(scope),
            alive(),
            params.contextId ? eq(a2aTasks.contextId, params.contextId) : undefined,
            params.status ? eq(a2aTasks.state, params.status) : undefined,
          ),
        )
        .orderBy(asc(a2aTasks.createdAt)),
    );
    const pageSize = Math.min(Math.max(params.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    return {
      tasks: rows.slice(0, pageSize).map((r) => Task.fromJSON(r.task)),
      // No pagination: an agent keeps at most `maxPerAgent` short-lived tasks.
      nextPageToken: "",
      pageSize,
      totalSize: rows.length,
    };
  }

  async ownership(taskId: string, context: ServerCallContext, instanceId: string): Promise<TaskOwnership | undefined> {
    const scope = this.scopeOf(context, instanceId);
    const rows = await guarded("ownership", () =>
      db
        .select({
          state: a2aTasks.state,
          holder: a2aTasks.holder,
          leaseLive: sql<boolean>`coalesce(${a2aTasks.leaseExpiresAt} > clock_timestamp(), false)`,
        })
        .from(a2aTasks)
        .where(and(this.inScope(scope), eq(a2aTasks.taskId, taskId), alive())),
    );
    const row = rows[0];
    if (!row) return undefined;
    return { state: row.state, leaseLive: row.leaseLive, heldHere: row.holder === this.holderId };
  }

  private runningEntry(key: string, scope: Scope): Running {
    let entry = this.running.get(key);
    if (!entry) {
      entry = { scope, version: this.seenVersions.get(key)?.version, writing: Promise.resolve() };
      this.running.set(key, entry);
    }
    return entry;
  }

  /** A write by a process not running the task's turn: conditional on what it last read. */
  private async writeOnce(key: string, scope: Scope, task: Task): Promise<void> {
    const written = await this.upsert(task, scope, this.seenVersions.get(key)?.version);
    if (!written) throw conflict(task.id);
    this.confirmed(scope.instanceId, task.id);
    this.seenVersions.set(key, { version: written.version, at: Date.now() });
    if (written.inserted) await this.prune(scope.instanceId);
  }

  /** Write `task` after this task's earlier writes; a `through` save updates the cached version on success only. */
  private write(key: string, entry: Running, task: Task, through: boolean): Promise<void> {
    const run = entry.writing.then(async () => {
      const written = await this.upsert(task, entry.scope, entry.version);
      if (!written) {
        if (this.running.get(key) === entry) this.running.delete(key);
        throw conflict(task.id);
      }
      entry.version = written.version;
      entry.confirmedState = stateOf(task);
      this.confirmed(entry.scope.instanceId, task.id);
      if (through) entry.task = task;
      if (written.inserted) await this.prune(entry.scope.instanceId);
      const finished = TERMINAL_STATES.has(stateOf(task));
      if (finished && !entry.timer && !this.leased.has(leaseKey(entry.scope.instanceId, task.id))) this.running.delete(key);
    });
    entry.writing = run.catch(() => undefined);
    return run;
  }

  /** The new version, or null when the write rules refused it. */
  private async upsert(task: Task, scope: Scope, expected: number | undefined): Promise<{ version: number; inserted: boolean } | null> {
    const state = stateOf(task);
    const terminal = TERMINAL_STATES.has(state);
    const hold = !terminal && this.leased.has(leaseKey(scope.instanceId, task.id));
    const holder = hold ? this.holderId : null;
    const lease = hold ? sql`clock_timestamp() + ${this.leaseMs} * interval '1 millisecond'` : sql`null::timestamptz`;
    const json = JSON.stringify(Task.toJSON(task));
    const rows = await guarded("save", () =>
      db.execute<{ version: string | number; inserted: boolean }>(sql`
        INSERT INTO a2a_tasks AS t
          (instance_id, owner, task_id, context_id, state, version, task, holder, lease_expires_at, expires_at)
        VALUES (${scope.instanceId}, ${scope.owner}, ${task.id}, ${task.contextId}, ${state}, 1, ${json}::jsonb,
          ${holder}, ${lease}, clock_timestamp() + ${this.ttlMs} * interval '1 millisecond')
        ON CONFLICT (instance_id, owner, task_id) DO UPDATE SET
          context_id = excluded.context_id,
          state = excluded.state,
          task = excluded.task,
          version = t.version + 1,
          holder = CASE WHEN ${terminal} THEN NULL WHEN ${hold} THEN excluded.holder ELSE t.holder END,
          lease_expires_at = CASE WHEN ${terminal} THEN NULL WHEN ${hold} THEN excluded.lease_expires_at ELSE t.lease_expires_at END,
          expires_at = excluded.expires_at
        WHERE (t.holder IS NULL OR t.holder = ${this.holderId}
            OR t.lease_expires_at IS NULL OR t.lease_expires_at <= clock_timestamp())
          AND NOT (t.state IN (${TERMINAL_LIST}) AND NOT ${terminal})
          AND (t.version = ${expected ?? null}::bigint OR (${terminal} AND t.state NOT IN (${TERMINAL_LIST})))
        RETURNING t.version, (t.xmax = 0) AS inserted`),
    );
    const row = rows[0];
    return row ? { version: Number(row.version), inserted: row.inserted } : null;
  }

  /** Drop the oldest of this agent's tasks beyond the cap; a task a turn still claims is kept. */
  private async prune(instanceId: string): Promise<void> {
    await guarded("prune", () =>
      db.execute(sql`
        DELETE FROM a2a_tasks WHERE instance_id = ${instanceId}
          AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
          AND task_id IN (
          SELECT task_id FROM a2a_tasks
          WHERE instance_id = ${instanceId}
            AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
          ORDER BY created_at DESC OFFSET ${this.maxPerAgent})`),
    );
  }

  /**
   * Renew this process's claims on the turns it runs, and keep their tasks from
   * expiring. A claim is lost when the database shows another holder (or no
   * row) after this process was recorded; a claim whose renewals are not
   * confirmed in time is lost on its local deadline (see `armed`).
   */
  private async renewLeases(): Promise<void> {
    for (const [lk, claim] of [...this.leased]) {
      const [instanceId, taskId] = lk.split("\u0000") as [string, string];
      let taken: boolean | undefined;
      try {
        const rows = await guarded("lease renewal", () =>
          db.execute(sql`
            UPDATE a2a_tasks SET
              lease_expires_at = clock_timestamp() + ${this.leaseMs} * interval '1 millisecond',
              expires_at = greatest(expires_at, clock_timestamp() + ${this.ttlMs} * interval '1 millisecond')
            WHERE instance_id = ${instanceId} AND task_id = ${taskId} AND holder = ${this.holderId}
            RETURNING 1`),
        );
        taken = rows.length > 0;
      } catch {
        taken = undefined;
      }
      if (taken) {
        if (this.leased.get(lk) === claim) this.confirmed(instanceId, taskId);
        continue;
      }
      if (taken === false && claim.recorded) this.lose(lk, claim, "another process holds it");
    }
  }

  /** A write of a held task succeeded: its claim is confirmed now. */
  private confirmed(instanceId: string, taskId: string): void {
    const lk = leaseKey(instanceId, taskId);
    const claim = this.leased.get(lk);
    if (!claim) return;
    claim.lastConfirmed = Date.now();
    claim.recorded = true;
    this.armed(lk, claim);
  }

  /**
   * (Re)arm the claim's local deadline: the last confirmation plus the claim's
   * span, less one renewal interval. It fires on its own clock, so a renewal
   * query that hangs cannot keep a turn running past the point where another
   * process may find the claim lapsed.
   */
  private armed(lk: string, claim: Claim): Claim {
    if (claim.deadline) clearTimeout(claim.deadline);
    const due = claim.lastConfirmed + this.leaseMs - this.renewEveryMs() - Date.now();
    claim.deadline = setTimeout(() => this.lose(lk, claim, "no renewal was confirmed in time"), Math.max(0, due));
    claim.deadline.unref?.();
    return claim;
  }

  private lose(lk: string, claim: Claim, why: string): void {
    if (this.leased.get(lk) !== claim) return;
    this.drop(lk);
    log.warn("A2A", `task "${lk.split("\u0000")[1]}" lost its claim (${why}); its turn is stopped`);
    claim.onLost?.();
  }

  private drop(lk: string): void {
    const claim = this.leased.get(lk);
    if (claim?.deadline) clearTimeout(claim.deadline);
    this.leased.delete(lk);
  }

  private forgetOldVersions(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, seen] of this.seenVersions) if (seen.at < cutoff) this.seenVersions.delete(key);
  }

  private scopeOf(context: ServerCallContext, instanceId: string): Scope {
    return { instanceId, owner: this.ownerResolver(context) };
  }

  private inScope(scope: Scope) {
    return and(eq(a2aTasks.instanceId, scope.instanceId), eq(a2aTasks.owner, scope.owner));
  }
}

/** Not expired, or still claimed by a running turn. */
function alive(): SQL | undefined {
  return or(sql`${a2aTasks.expiresAt} > clock_timestamp()`, sql`${a2aTasks.leaseExpiresAt} > clock_timestamp()`);
}

/**
 * Run one database step of the store. A failure reaches the SDK, which logs it
 * and may copy its message into the JSON-RPC answer, as an engine message and
 * the SQLSTATE: the driver's error carries the query's parameters, the task
 * and its messages among them.
 */
async function guarded<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    const code = sqlStateOf(err);
    const message = `A2A task store ${step} failed${code ? ` (SQLSTATE ${code})` : ""}`;
    log.error("A2A", message);
    throw new A2AError({ message });
  }
}

export function sqlStateOf(err: unknown): string | undefined {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

function conflict(taskId: string): A2AError {
  log.warn("A2A", `task "${taskId}" was changed by another writer; this save was refused`);
  return new A2AError({ message: "The task was changed by another engine process; this update was not saved" });
}

/** NUL cannot appear in an id or owner, so the keys are unambiguous. */
function fullKey(scope: Scope, taskId: string): string {
  return [scope.instanceId, scope.owner, taskId].join("\u0000");
}

function leaseKey(instanceId: string, taskId: string): string {
  return `${instanceId}\u0000${taskId}`;
}

function stateOf(task: Task): number {
  return task.status?.state ?? TaskState.TASK_STATE_UNSPECIFIED;
}
