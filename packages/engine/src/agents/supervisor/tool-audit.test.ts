// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asInstanceSlug, asInstanceUuid } from "../../instances/identifiers.js";
import { createAuditLogger } from "../../audit/audit-logger.js";
import { auditStore, type AuditEntry } from "../../audit/audit.store.js";
import { wrapToolWithAudit } from "./index.js";

// The turn's preflight resolves the agent's configuration; doubled here, the real resolver opens a database connection.
vi.mock("../../instances/config-resolver.js", () => ({
  resolveInstanceConfig: vi.fn(async () => ({ providerRefusal: null, tierModels: {} })),
  invalidateInstanceConfigCache: vi.fn(),
}));

/**
 * A tool call's audit row carries the duration and output of THAT call. Two conversations
 * calling the same tool at the same time used to swap them, and a row left without output
 * received the output of the next call of the same tool, in any conversation.
 */

const agent = asInstanceUuid("b79be1cc-74dc-45e8-a295-7ec9834ed94a");

/** Whether a query condition carries `value` among its parameters. */
function mentions(condition: unknown, value: string, seen = new WeakSet<object>()): boolean {
  if (condition === value) return true;
  if (!condition || typeof condition !== "object" || seen.has(condition)) return false;
  seen.add(condition);
  return Object.values(condition).some((item) => mentions(item, value, seen));
}

/** A db that keeps the rows it was given, and applies an update to the row whose id it names. */
function recordingDb() {
  const written: (AuditEntry & { id?: string })[] = [];
  return {
    written,
    insert: () => ({
      values: async (rows: unknown) => {
        written.push(...(rows as AuditEntry[]).map((row) => ({ ...row })));
      },
    }),
    update: () => ({
      set: (changes: Partial<AuditEntry>) => ({
        where: async (condition: unknown) => {
          const row = written.find((r) => r.id !== undefined && mentions(condition, r.id));
          if (row) Object.assign(row, changes);
        },
      }),
    }),
  };
}

/** A tool that writes one audit row, then waits for the test to let it finish with `output`. */
function heldTool(conversationId: string) {
  let recorded!: () => void;
  const rowRecorded = new Promise<void>((resolve) => { recorded = resolve; });
  let release!: (output: unknown) => void;
  const done = new Promise<unknown>((resolve) => (release = resolve));
  const audit = createAuditLogger("lookup", agent, conversationId);
  return {
    release,
    rowRecorded,
    tool: {
      execute: async () => {
        audit.log({ action: "lookup", details: { conversationId } });
        recorded();
        return done;
      },
    },
  };
}

function wrap(tool: { execute: (...args: unknown[]) => Promise<unknown> }, conversationId: string) {
  return wrapToolWithAudit("lookup", tool as never, asInstanceSlug("agent"), agent, conversationId, []);
}

describe("wrapToolWithAudit — the audit row of a tool call", () => {
  let db: ReturnType<typeof recordingDb>;
  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    db = recordingDb();
    auditStore.initialize(db as never);
  });
  afterEach(async () => {
    await auditStore.shutdown();
    vi.restoreAllMocks();
  });

  it("keeps each conversation's output on its own row when two calls overlap", async () => {
    const a = heldTool("conv-A");
    const b = heldTool("conv-B");
    const runA = wrap(a.tool, "conv-A").execute!({}, {} as never);
    const runB = wrap(b.tool, "conv-B").execute!({}, {} as never);
    await Promise.all([a.rowRecorded, b.rowRecorded]);

    // A finishes first, while B's row is the newest one waiting.
    a.release({ result: "output of A" });
    await runA;
    b.release({ result: "output of B" });
    await runB;
    await auditStore.flush();

    const row = (conv: string) => db.written.find((e) => e.conversationId === conv);
    expect(row("conv-A")?.output).toContain("output of A");
    expect(row("conv-B")?.output).toContain("output of B");
    expect(row("conv-A")?.durationMs).toEqual(expect.any(Number));
    expect(row("conv-B")?.durationMs).toEqual(expect.any(Number));
  });

  it("never gives a row the output of a later call in another conversation", async () => {
    // C's tool writes its row and returns nothing worth keeping; D's tool writes no row.
    const c = wrap({ execute: async () => {
      createAuditLogger("lookup", agent, "conv-C").log({ action: "lookup" });
      return null;
    } }, "conv-C").execute!({}, {} as never);
    await c;
    await wrap({ execute: async () => ({ page: "content of D" }) }, "conv-D").execute!({}, {} as never);
    await auditStore.flush();

    expect(db.written).toHaveLength(1);
    expect(db.written[0]!.conversationId).toBe("conv-C");
    expect(db.written[0]!.output).toBeUndefined();
  });

  it("writes duration and output even when the buffer was flushed while the tool ran", async () => {
    const e = heldTool("conv-E");
    const run = wrap(e.tool, "conv-E").execute!({}, {} as never);
    await e.rowRecorded;
    await auditStore.flush();
    e.release({ result: "output of E" });
    await run;
    await auditStore.flush();

    expect(db.written).toHaveLength(1);
    expect(db.written[0]!.output).toContain("output of E");
    expect(db.written[0]!.durationMs).toEqual(expect.any(Number));
  });

  // The audit trail matters most when a tool hangs or the process dies while
  // it runs; a row held until the call ended was then never written.
  it("writes the row while the tool is still running", async () => {
    const g = heldTool("conv-G");
    const run = wrap(g.tool, "conv-G").execute!({}, {} as never);
    try {
      await g.rowRecorded;
      await auditStore.flush();
      expect(db.written.map((r) => r.conversationId)).toEqual(["conv-G"]);
      expect(db.written[0]!.durationMs).toBeUndefined();
    } finally {
      g.release({ result: "output of G" });
    }
    await run;
    await auditStore.flush();
    expect(db.written).toHaveLength(1);
    expect(db.written[0]!.output).toContain("output of G");
  });

  it("stamps the row with the moment the tool recorded it", async () => {
    const recordedAt = Date.now() + 60_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(recordedAt);
      await wrap({ execute: async () => {
        createAuditLogger("lookup", agent, "conv-F").log({ action: "lookup" });
        return { ok: true };
      } }, "conv-F").execute!({}, {} as never);
      vi.setSystemTime(recordedAt + 1_000);
      await auditStore.flush();

      expect(db.written[0]).toMatchObject({ createdAt: new Date(recordedAt) });
    } finally {
      vi.useRealTimers();
    }
  });
});
