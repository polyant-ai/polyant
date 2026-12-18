// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The rollup sweep keeps the hourly rollups current and backfills the history,
 * against a real Postgres.
 *
 * The sweep is driven with a fictional `now` on the 23rd of next month, and the
 * fixture sits on the 20th through the 23rd: months the migration has partitions
 * for, so no sweep here runs partition DDL. The progress row is the one global
 * row of the installation; this file owns it for its duration and removes it at
 * the end. Expected values come from the fixture itself or from a direct
 * `recomputeHours` of the same hours, never from the sweep.
 *
 * Self-skips without a migrated database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { recomputeHours, utcDayHours } from "./rollup-recompute.js";
import { runAnalyticsRollupSweep } from "./rollup-sweep.js";
import { conversationStore } from "../conversations/store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-sweep-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NEXT_MONTH = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1);
const day = (n: number) => NEXT_MONTH + (n - 1) * DAY;
const FLOOR = new Date(day(20));
const NOW = new Date(day(23) + 10 * HOUR + 30 * 60_000);
/** The start of the live window for NOW: the previous hour. */
const LIVE_START = new Date(day(23) + 9 * HOUR);
const ALL_HOURS = [20, 21, 22, 23, 24].flatMap((d) => utcDayHours(new Date(day(d))));

let workspaceId: string;
let A: { slug: string; id: string };
let B: { slug: string; id: string };
let convSeq = 0;

async function newAgent(label: string) {
  const slug = `${MARKER}-${label}`;
  const [row] = await queryClient<{ id: string }[]>`
    INSERT INTO instances (slug, name, workspace_id) VALUES (${slug}, ${label}, ${workspaceId}) RETURNING id`;
  return { slug, id: row!.id };
}

/** One turn at `at`: a conversation with a user and an assistant message calling `tool`, an LLM call and a trace. */
async function addTurn(agent: { slug: string; id: string }, at: Date, tool = "crm:find", dur = 120): Promise<void> {
  const id = `${MARKER}-c${++convSeq}`;
  const iso = at.toISOString();
  const steps = [{
    index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 5,
    toolCalls: [{ toolCallId: "t0", toolName: tool, args: {}, durationMs: dur }],
    toolResults: [{ toolCallId: "t0", result: { ok: 1 } }],
  }];
  await queryClient`
    INSERT INTO conversations (conversation_id, instance_id, channel, created_at)
    VALUES (${id}, ${agent.slug}, 'web', ${iso}::timestamptz)`;
  await queryClient`
    INSERT INTO conversation_messages (conversation_id, role, content, steps, created_at)
    VALUES (${id}, 'user', 'x', NULL, ${iso}::timestamptz),
           (${id}, 'assistant', 'x', ${JSON.stringify(steps)}::jsonb, ${iso}::timestamptz)`;
  await queryClient`
    INSERT INTO ai_logs (agent_id, created_at, provider, model, tier, call_type, outcome, duration_ms,
                         estimated_cost_usd, prompt_tokens, completion_tokens, total_tokens)
    VALUES (${agent.id}, ${iso}::timestamptz, 'openai', ${`${MARKER}-model`}, 'standard', 'conversation', 'ok', 500, 0.01, 100, 20, 120)`;
  await queryClient`
    INSERT INTO pipeline_traces (conversation_id, agent_id, channel, created_at, total_ms)
    VALUES (${id}, ${agent.id}, 'web', ${iso}::timestamptz, 900)`;
}

async function wipeData(): Promise<void> {
  const like = `${MARKER}%`;
  const mine = queryClient`(SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  for (const table of ["analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools", "tool_call_events", "pipeline_traces", "ai_logs"]) {
    await queryClient`DELETE FROM ${queryClient(table)} WHERE agent_id IN ${mine}`;
  }
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${like}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${like}`;
}

async function cleanup(): Promise<void> {
  const like = `${MARKER}%`;
  await wipeData();
  await queryClient`DELETE FROM instances WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM agent_identities WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM freed_agent_slugs WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${like}`;
  await queryClient`DELETE FROM analytics_backfill_progress`;
  await queryClient`DELETE FROM analytics_late_hours`;
}

/** The progress row as a backfill about to start from the top of NOW's live window. */
async function startBackfill(): Promise<void> {
  await queryClient`DELETE FROM analytics_backfill_progress`;
  await queryClient`
    INSERT INTO analytics_backfill_progress (id, floor, done_before, live_before)
    VALUES (1, ${FLOOR.toISOString()}::timestamptz, ${LIVE_START.toISOString()}::timestamptz, ${LIVE_START.toISOString()}::timestamptz)`;
}

async function markBackfillFinished(): Promise<void> {
  await queryClient`DELETE FROM analytics_backfill_progress`;
  await queryClient`
    INSERT INTO analytics_backfill_progress (id, floor, done_before, finished_at, live_before)
    VALUES (1, ${FLOOR.toISOString()}::timestamptz, ${FLOOR.toISOString()}::timestamptz, now(), ${LIVE_START.toISOString()}::timestamptz)`;
}

async function progress() {
  const [row] = await queryClient<{ floor: string | null; done_before: string | null; finished_at: string | null; live_before: string | null }[]>`
    SELECT floor, done_before, finished_at, live_before FROM analytics_backfill_progress WHERE id = 1`;
  const date = (v: string | null | undefined) => (v ? new Date(v) : null);
  return row && {
    floor: date(row.floor), done_before: date(row.done_before), finished_at: date(row.finished_at), live_before: date(row.live_before),
  };
}

type Row = Record<string, unknown>;
const rollupRows = (table: string) =>
  queryClient<Row[]>`
    SELECT * FROM ${queryClient(table)} WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${`${MARKER}%`})
    ORDER BY agent_id, hour_start, 3, 4, 5, 6`.then((rows) => rows.map(({ updated_at: _u, ...rest }) => rest));

async function snapshot(): Promise<Record<string, Row[]>> {
  return {
    turns: await rollupRows("analytics_hourly_turns"),
    calls: await rollupRows("analytics_hourly_calls"),
    channels: await rollupRows("analytics_hourly_channels"),
    tools: await rollupRows("analytics_hourly_tools"),
  };
}

async function turnsIn(agent: { id: string }, hour: Date): Promise<number | undefined> {
  const [row] = await queryClient<{ turns: number }[]>`
    SELECT turns FROM analytics_hourly_turns WHERE agent_id = ${agent.id}::uuid AND hour_start = ${hour.toISOString()}::timestamptz`;
  return row?.turns;
}

/** History across the four days: turns for both agents, some on the partial first day (before the live window) and some inside it. */
async function seedHistory(): Promise<void> {
  for (const d of [20, 21, 22, 23]) {
    await addTurn(A, new Date(day(d) + 3 * HOUR + 5 * 60_000), "crm:find", 100 + d);
    await addTurn(B, new Date(day(d) + 7 * HOUR + 40 * 60_000), "kb:search", 900);
  }
  await addTurn(A, new Date(day(21) + 23 * HOUR + 59 * 60_000), "crm:note", 30);
  await addTurn(A, new Date(day(23) + 9 * HOUR + 10 * 60_000), "crm:find", 50);
  await addTurn(B, new Date(day(23) + 10 * HOUR + 5 * 60_000), "crm:find", 50);
}

/** What a direct recompute of every hour of the fixture gives, which the sweep has to equal. */
async function directRecompute(toolsFrom: "events" | "steps" = "events"): Promise<Record<string, Row[]>> {
  const like = `${MARKER}%`;
  for (const table of ["analytics_hourly_turns", "analytics_hourly_calls", "analytics_hourly_channels", "analytics_hourly_tools"]) {
    await queryClient`DELETE FROM ${queryClient(table)} WHERE agent_id IN (SELECT id FROM agent_identities WHERE slug LIKE ${like})`;
  }
  await recomputeHours({ hours: ALL_HOURS, agentIds: [A.id, B.id] }, { toolsFrom });
  return snapshot();
}

describe.skipIf(!DB_AVAILABLE)("analytics rollup sweep (integration)", () => {
  beforeAll(async () => {
    await cleanup();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'sw', false) RETURNING id`;
    const [ws] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org!.id}, ${MARKER}, 'sw', false) RETURNING id`;
    workspaceId = ws!.id;
    A = await newAgent("a");
    B = await newAgent("b");
  });

  beforeEach(wipeData);
  afterAll(cleanup);

  describe("the live step", () => {
    beforeEach(markBackfillFinished);

    it("rolls a new turn into the current hour, and the next hour's tick updates the hour before", async () => {
      await addTurn(A, new Date(day(23) + 10 * HOUR + 5 * 60_000));
      const first = await runAnalyticsRollupSweep(NOW);
      expect(first.liveHours).toBe(2);
      expect(await turnsIn(A, new Date(day(23) + 10 * HOUR))).toBe(1);
      const [tool] = await queryClient<{ calls: number }[]>`
        SELECT calls FROM analytics_hourly_tools WHERE agent_id = ${A.id}::uuid AND tool = 'crm:find'
          AND hour_start = ${new Date(day(23) + 10 * HOUR).toISOString()}::timestamptz`;
      expect(tool?.calls).toBe(1);

      // A second turn in hour 10, found by the tick an hour later, whose window is hours 10 and 11.
      await addTurn(A, new Date(day(23) + 10 * HOUR + 40 * 60_000));
      await addTurn(A, new Date(day(23) + 11 * HOUR + 10 * 60_000));
      await runAnalyticsRollupSweep(new Date(NOW.getTime() + HOUR));
      expect(await turnsIn(A, new Date(day(23) + 10 * HOUR))).toBe(2);
      expect(await turnsIn(A, new Date(day(23) + 11 * HOUR))).toBe(1);
    });

    it("does not rewrite an hour once the live watermark has passed it, even when its raw rows change", async () => {
      await addTurn(A, new Date(day(23) + 9 * HOUR + 5 * 60_000));
      await runAnalyticsRollupSweep(NOW);
      // The tick an hour later is the last that recomputes hour 9; the watermark then moves to hour 10.
      await runAnalyticsRollupSweep(new Date(NOW.getTime() + HOUR));
      expect((await progress())?.live_before?.getTime()).toBe(day(23) + 10 * HOUR);
      expect(await turnsIn(A, new Date(day(23) + 9 * HOUR))).toBe(1);

      await addTurn(A, new Date(day(23) + 9 * HOUR + 40 * 60_000));
      await runAnalyticsRollupSweep(new Date(NOW.getTime() + 2 * HOUR));
      expect(await turnsIn(A, new Date(day(23) + 9 * HOUR))).toBe(1);
    });

    describe("after an outage", () => {
      // 30 hours without a tick: the next one is on the 24th at 16:30, its live window hours 15 and 16.
      const LATER = new Date(NOW.getTime() + 30 * HOUR);
      const seedOutage = async () => {
        await addTurn(A, new Date(day(23) + 9 * HOUR + 10 * 60_000));
        await addTurn(B, new Date(day(23) + 14 * HOUR), "kb:search", 700);
        await addTurn(A, new Date(day(23) + 23 * HOUR + 30 * 60_000), "crm:note", 30);
        await addTurn(A, new Date(day(24) + 2 * HOUR));
        await addTurn(B, new Date(day(24) + 14 * HOUR + 20 * 60_000));
        await addTurn(A, new Date(day(24) + 15 * HOUR + 40 * 60_000));
      };

      it("leaves no hour between two ticks empty: every hour equals a direct recompute", async () => {
        await seedOutage();
        const result = await runAnalyticsRollupSweep(LATER);
        // From the 23rd 09:00 through the 24th 16:00.
        expect(result.liveHours).toBe(32);
        expect((await progress())?.live_before?.getTime()).toBe(day(24) + 15 * HOUR);
        const swept = await snapshot();
        expect(swept.turns).toHaveLength(6);
        expect(swept).toEqual(await directRecompute());
      });

      it("catches up over several ticks when the budget is small, oldest first, without gaps or repeats", async () => {
        await seedOutage();
        const first = await runAnalyticsRollupSweep(LATER, undefined, { backfillBudgetMs: 0 });
        // The 23rd only (15 hours): the watermark stops at midnight and the current hour is not reached.
        expect(first.liveHours).toBe(15);
        expect((await progress())?.live_before?.getTime()).toBe(day(24));
        expect(await turnsIn(A, new Date(day(24) + 15 * HOUR))).toBeUndefined();

        const second = await runAnalyticsRollupSweep(LATER, undefined, { backfillBudgetMs: 0 });
        expect(second.liveHours).toBe(17);
        expect((await progress())?.live_before?.getTime()).toBe(day(24) + 15 * HOUR);
        expect(await snapshot()).toEqual(await directRecompute());
      });
    });

    it("does no backfill work once the backfill has finished", async () => {
      await seedHistory();
      const result = await runAnalyticsRollupSweep(NOW);
      expect(result).toMatchObject({ daysBackfilled: 0, backfillFinished: true });
      expect(await turnsIn(A, new Date(day(21) + 3 * HOUR))).toBeUndefined();
    });
  });

  describe("the backfill", () => {
    beforeEach(startBackfill);

    it("fills every day from the floor to the live window, equal to a direct recompute, then stops", async () => {
      await seedHistory();
      const result = await runAnalyticsRollupSweep(NOW);
      // Days 23 (its hours before the live window), 22, 21 and 20.
      expect(result).toMatchObject({ daysBackfilled: 4, backfillFinished: true });
      const row = await progress();
      expect(row?.finished_at).not.toBeNull();
      expect(row?.done_before?.toISOString()).toBe(FLOOR.toISOString());

      const swept = await snapshot();
      expect(swept.turns).toHaveLength(11);
      expect(swept.tools.length).toBeGreaterThan(0);
      expect(await turnsIn(A, new Date(day(21) + 23 * HOUR))).toBe(1);
      expect(swept).toEqual(await directRecompute("steps"));

      const again = await runAnalyticsRollupSweep(NOW);
      expect(again).toMatchObject({ daysBackfilled: 0, backfillFinished: true });
    });

    it("resumes one day per tick when the budget is spent, without gaps or repeats", async () => {
      await seedHistory();
      const expectedDoneBefore = [day(23), day(22), day(21), day(20)];
      for (const [i, expected] of expectedDoneBefore.entries()) {
        const result = await runAnalyticsRollupSweep(NOW, undefined, { backfillBudgetMs: 0 });
        expect(result.daysBackfilled).toBe(1);
        expect((await progress())?.done_before?.getTime()).toBe(expected);
        expect(result.backfillFinished).toBe(i === 3);
      }
      expect((await progress())?.finished_at).not.toBeNull();
      expect(await snapshot()).toEqual(await directRecompute("steps"));
    });

    it("does no backfill while the signal is aborted, and picks up where it stood afterwards", async () => {
      await seedHistory();
      const controller = new AbortController();
      controller.abort();
      const stopped = await runAnalyticsRollupSweep(NOW, controller.signal);
      expect(stopped.daysBackfilled).toBe(0);
      expect((await progress())?.done_before?.getTime()).toBe(LIVE_START.getTime());

      await runAnalyticsRollupSweep(NOW, undefined, { backfillBudgetMs: 0 });
      const resumed = await runAnalyticsRollupSweep(NOW);
      expect(resumed).toMatchObject({ daysBackfilled: 3, backfillFinished: true });
      expect(await snapshot()).toEqual(await directRecompute("steps"));
    });

    it("gives the same rows when two sweeps run at once", async () => {
      await seedHistory();
      const [one, two] = await Promise.all([runAnalyticsRollupSweep(NOW), runAnalyticsRollupSweep(NOW)]);
      // Each day is advanced by exactly one of them; a sweep that lost the compare-and-set stops.
      expect(one.daysBackfilled + two.daysBackfilled).toBeLessThanOrEqual(8);
      let guard = 0;
      while (!(await progress())?.finished_at && guard++ < 5) await runAnalyticsRollupSweep(NOW);
      expect((await progress())?.finished_at).not.toBeNull();
      expect(await snapshot()).toEqual(await directRecompute("steps"));
    });

    it("reads the tools from the steps whatever the day's age, and records events only for the live window", async () => {
      await seedHistory();
      await runAnalyticsRollupSweep(NOW, undefined, { retentionDays: 2 });
      const events = await queryClient<{ day: number }[]>`
        SELECT DISTINCT extract(day FROM called_at AT TIME ZONE 'UTC')::int AS day FROM tool_call_events
        WHERE agent_id IN (${A.id}::uuid, ${B.id}::uuid) ORDER BY 1`;
      expect(events.map((e) => e.day)).toEqual([23]);

      const tools = await queryClient<{ day: number; calls: number }[]>`
        SELECT extract(day FROM hour_start AT TIME ZONE 'UTC')::int AS day, sum(calls)::int AS calls
        FROM analytics_hourly_tools WHERE agent_id IN (${A.id}::uuid, ${B.id}::uuid) GROUP BY 1 ORDER BY 1`;
      // Days 20-22 each have two calls (21 has a third), and 23 two before the live window plus the live ones.
      expect(tools.find((t) => t.day === 20)?.calls).toBe(2);
      expect(tools.find((t) => t.day === 21)?.calls).toBe(3);
      expect(tools.find((t) => t.day === 22)?.calls).toBe(2);
      expect(await snapshot()).toEqual(await directRecompute("steps"));
    });

    it("keeps rollups of a finished day that no raw row backs when the live step runs later", async () => {
      await seedHistory();
      await runAnalyticsRollupSweep(NOW);
      const before = await snapshot();
      // The raw rows of the oldest day are purged by retention; later ticks must leave its rollups.
      await queryClient`DELETE FROM pipeline_traces WHERE agent_id IN (${A.id}::uuid, ${B.id}::uuid) AND created_at < ${new Date(day(22)).toISOString()}::timestamptz`;
      await runAnalyticsRollupSweep(new Date(NOW.getTime() + 3 * HOUR));
      const older = (rows: Row[]) => rows.filter((r) => new Date(r.hour_start as string).getTime() < day(22));
      expect(older(before.turns)).toHaveLength(5);
      expect(older((await snapshot()).turns)).toEqual(older(before.turns));
    });
  });

  describe("late rows", () => {
    beforeEach(async () => {
      await markBackfillFinished();
      await queryClient`DELETE FROM analytics_late_hours`;
    });

    const lateHours = async () =>
      (await queryClient<{ hour_start: string }[]>`SELECT hour_start FROM analytics_late_hours ORDER BY 1`).map((r) => new Date(r.hour_start).getTime());

    /** A conversation with no messages, then the store's append with the process clock at `at`. */
    async function appendAt(at: Date, message: Parameters<typeof conversationStore.appendMessages>[1][number]) {
      const id = `${MARKER}-c${++convSeq}`;
      await queryClient`INSERT INTO conversations (conversation_id, instance_id, channel, created_at)
        VALUES (${id}, ${A.slug}, 'web', ${new Date(day(23)).toISOString()}::timestamptz)`;
      const spy = vi.spyOn(Date, "now").mockReturnValue(at.getTime());
      try {
        await conversationStore.appendMessages(id, [message]);
      } finally {
        spy.mockRestore();
      }
    }

    const userMessagesIn = async (hour: Date) => {
      const [row] = await queryClient<{ n: number }[]>`
        SELECT COALESCE(sum(user_messages), 0)::int AS n FROM analytics_hourly_channels
        WHERE agent_id = ${A.id}::uuid AND hour_start = ${hour.toISOString()}::timestamptz`;
      return row!.n;
    };

    it("counts a user message stored with an arrival time in an hour already consolidated", async () => {
      const hour10 = new Date(day(23) + 10 * HOUR);
      await runAnalyticsRollupSweep(NOW);
      const later = new Date(NOW.getTime() + 2 * HOUR);
      await runAnalyticsRollupSweep(later);
      // Hour 10 is consolidated: the watermark has passed it.
      expect((await progress())?.live_before?.getTime()).toBe(day(23) + 11 * HOUR);

      await appendAt(later, { role: "user", content: "late", createdAt: new Date(hour10.getTime() + 5 * 60_000) });
      expect(await lateHours()).toEqual([hour10.getTime()]);

      await runAnalyticsRollupSweep(later);
      expect(await userMessagesIn(hour10)).toBe(1);
      expect(await lateHours()).toEqual([]);
    });

    it("counts a tool call started in a consolidated hour, and marks nothing on the happy path", async () => {
      const hour10 = new Date(day(23) + 10 * HOUR);
      await runAnalyticsRollupSweep(NOW);
      const later = new Date(NOW.getTime() + 2 * HOUR);
      await runAnalyticsRollupSweep(later);

      const steps = [{
        index: 0, stepType: "initial", text: "", finishReason: "tool-calls", durationMs: 5,
        toolCalls: [{ toolCallId: "t0", toolName: "slow:tool", args: {}, durationMs: 40, startedAt: new Date(hour10.getTime() + 20 * 60_000).toISOString() }],
        toolResults: [{ toolCallId: "t0", result: { ok: 1 } }],
      }];
      await appendAt(later, { role: "assistant", content: "done", createdAt: later, steps: steps as never });
      expect(await lateHours()).toEqual([hour10.getTime()]);

      await runAnalyticsRollupSweep(later);
      const [tool] = await queryClient<{ calls: number }[]>`
        SELECT calls FROM analytics_hourly_tools WHERE agent_id = ${A.id}::uuid AND tool = 'slow:tool'
          AND hour_start = ${hour10.toISOString()}::timestamptz`;
      expect(tool?.calls).toBe(1);

      await appendAt(later, { role: "user", content: "recent", createdAt: new Date(later.getTime() - 20 * 60_000) });
      expect(await lateHours()).toEqual([]);
    });

    it("only deletes a mark that lies inside the live window", async () => {
      await runAnalyticsRollupSweep(NOW);
      const open = new Date(day(23) + 10 * HOUR);
      await queryClient`INSERT INTO analytics_late_hours (agent_id, hour_start, marked_at) VALUES (${A.id}::uuid, ${open.toISOString()}::timestamptz, clock_timestamp())`;
      await runAnalyticsRollupSweep(NOW);
      expect(await lateHours()).toEqual([]);
    });

    it("marks an hour that closed between the time a write computed and its commit", async () => {
      const hour10 = new Date(day(23) + 10 * HOUR);
      await runAnalyticsRollupSweep(NOW);
      // The write's clock reads 11:59:59, so hour 11 is still current for it, but hour 10 is closed.
      await appendAt(new Date(day(23) + 11 * HOUR + 59 * 60_000 + 59_000), {
        role: "user", content: "boundary", createdAt: new Date(hour10.getTime() + 50 * 60_000),
      });
      expect(await lateHours()).toEqual([hour10.getTime()]);
      // The live step at 12:30 has moved past hour 10 (watermark 11:00).
      const later = new Date(day(23) + 12 * HOUR + 30 * 60_000);
      await runAnalyticsRollupSweep(later);
      expect(await userMessagesIn(hour10)).toBe(1);
      expect(await lateHours()).toEqual([]);
    });

    it("marks nothing for a conversation whose agent is gone", async () => {
      const id = `${MARKER}-c${++convSeq}`;
      await queryClient`INSERT INTO conversations (conversation_id, instance_id, channel)
        VALUES (${id}, ${`${MARKER}-ghost`}, 'web')`;
      const spy = vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
      try {
        await conversationStore.appendMessages(id, [{ role: "user", content: "x", createdAt: new Date(NOW.getTime() - 5 * HOUR) }]);
      } finally {
        spy.mockRestore();
      }
      expect(await lateHours()).toEqual([]);
    });

    it("rebuilds only the marked agent's channels and tools, never turns or calls or another agent", async () => {
      const hour10 = new Date(day(23) + 10 * HOUR);
      await addTurn(A, new Date(hour10.getTime() + 5 * 60_000), "crm:find");
      await addTurn(B, new Date(hour10.getTime() + 6 * 60_000), "kb:search");
      await runAnalyticsRollupSweep(NOW);
      const later = new Date(NOW.getTime() + 2 * HOUR);
      await runAnalyticsRollupSweep(later);
      const inHour = (rows: Row[], agent: { id: string }) =>
        rows.filter((r) => r.agent_id === agent.id && new Date(r.hour_start as string).getTime() === hour10.getTime());
      const before = await snapshot();
      expect(inHour(before.turns, A)).toHaveLength(1);
      expect(inHour(before.tools, B)).toHaveLength(1);

      // Retention purged the raw traces and logs of both agents, and agent B's messages are gone too.
      await queryClient`DELETE FROM pipeline_traces WHERE agent_id IN (${A.id}::uuid, ${B.id}::uuid)`;
      await queryClient`DELETE FROM ai_logs WHERE agent_id IN (${A.id}::uuid, ${B.id}::uuid)`;
      await queryClient`DELETE FROM conversation_messages WHERE conversation_id IN
        (SELECT conversation_id FROM conversations WHERE instance_id = ${B.slug})`;
      await queryClient`DELETE FROM conversations WHERE instance_id = ${B.slug}`;

      await appendAt(later, { role: "user", content: "late", createdAt: new Date(hour10.getTime() + 15 * 60_000) });
      await runAnalyticsRollupSweep(later);
      const after = await snapshot();

      expect(inHour(after.turns, A)).toEqual(inHour(before.turns, A));
      expect(inHour(after.calls, A)).toEqual(inHour(before.calls, A));
      for (const table of ["turns", "calls", "channels", "tools"] as const) {
        expect(inHour(after[table]!, B)).toEqual(inHour(before[table]!, B));
      }
      expect(await userMessagesIn(hour10)).toBe(2);
      expect(await lateHours()).toEqual([]);
    });

    it("recomputes a mark that lies before the backfill's floor", async () => {
      // The backfill covers [day 21, live window); an hour of day 20 is nobody's but the late step's.
      await queryClient`DELETE FROM analytics_backfill_progress`;
      await queryClient`
        INSERT INTO analytics_backfill_progress (id, floor, done_before, live_before)
        VALUES (1, ${new Date(day(21)).toISOString()}::timestamptz, ${LIVE_START.toISOString()}::timestamptz, ${LIVE_START.toISOString()}::timestamptz)`;
      const early = new Date(day(20) + 5 * HOUR);
      await addTurn(A, new Date(early.getTime() + 10 * 60_000));
      await queryClient`INSERT INTO analytics_late_hours (agent_id, hour_start, marked_at) VALUES (${A.id}::uuid, ${early.toISOString()}::timestamptz, clock_timestamp())`;
      await runAnalyticsRollupSweep(NOW);
      expect(await userMessagesIn(early)).toBe(1);
      expect(await lateHours()).toEqual([]);
    });

    it("leaves the hours of an unfinished backfill to the backfill", async () => {
      await startBackfill();
      const old = new Date(day(21) + 5 * HOUR);
      await queryClient`INSERT INTO analytics_late_hours (agent_id, hour_start, marked_at) VALUES (${A.id}::uuid, ${old.toISOString()}::timestamptz, clock_timestamp())`;
      await runAnalyticsRollupSweep(NOW);
      expect(await lateHours()).toEqual([]);
      expect(await turnsIn(A, old)).toBeUndefined();
    });
  });

  describe("the first tick", () => {
    it("stores the day of the oldest raw row as the floor and the start of the live window as the mark", async () => {
      await queryClient`DELETE FROM analytics_backfill_progress`;
      await seedHistory();
      await runAnalyticsRollupSweep(NOW, undefined, { backfillBudgetMs: 0 });
      const row = (await progress())!;
      expect(row.floor!.getTime()).toBeLessThanOrEqual(FLOOR.getTime());
      expect(row.floor!.getTime() % DAY).toBe(0);
      // One day done: the mark moved from the live window to the start of the 23rd.
      expect(row.done_before!.getTime()).toBe(day(23));
      // The live watermark started at the same instant the backfill's mark did.
      expect(row.live_before!.getTime()).toBe(LIVE_START.getTime());
    });
  });
});
