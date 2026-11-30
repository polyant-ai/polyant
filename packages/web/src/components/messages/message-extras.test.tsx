// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MessageExtras } from "./message-extras";
import { HookExecutionPill } from "./hook-execution-pill";
import { ApiError, type AuditLogEntry } from "@/lib/api";

const forHookRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, auditLogs: { forHookRun } } };
});

function auditEntry(over: Partial<AuditLogEntry>): AuditLogEntry {
  return {
    id: "a", instanceId: "agent", conversationId: "c", toolName: "callControl", action: "hangup",
    details: {}, success: true, error: null, durationMs: null, output: null, createdAt: "2026-11-29T10:00:00Z", ...over,
  };
}

/** Open a hook row the way the browser does: the details element opens and fires `toggle`. */
function openRow(container: HTMLElement) {
  const details = container.querySelector("details");
  if (!details) throw new Error("the row has no detail");
  details.open = true;
  fireEvent(details, new Event("toggle"));
}

vi.mock("@/lib/i18n/context", () => ({
  useI18n: () => ({
    locale: "it",
    setLocale: vi.fn(),
    t: (key: string) => ({
      "message.activity.called": "Chiamato",
      "message.activity.executed": "Eseguito",
      "message.activity.onEvent": "su evento",
      "message.reasoning.label": "Ragionamento",
      "message.steps.args": "Argomenti",
      "message.steps.result": "Risultato",
    })[key] ?? key,
  }),
}));

describe("conversation activity", () => {
  it("renders one expandable row per tool without inventing a timestamp or completion status", () => {
    render(<MessageExtras reasoning={[{ type: "text", text: "Valuto la richiesta" }]} steps={[{
      index: 0,
      stepType: "initial",
      text: "",
      toolCalls: [{ toolCallId: "call-1", toolName: "search", args: { query: "test" } }],
      toolResults: [],
    }]} />);

    expect(screen.getByText("Ragionamento")).toBeInTheDocument();
    expect(screen.getByText("search")).toBeInTheDocument();
    expect(screen.queryByLabelText("message.activity.succeeded")).not.toBeInTheDocument();
    expect(screen.queryByRole("time")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("search"));
    expect(screen.getByText(/"query": "test"/)).toBeInTheDocument();
  });

  it("renders hooks as a static row with the recorded event", () => {
    render(<HookExecutionPill execution={{ event: "message_received", toolName: "refresh", success: true, durationMs: 25 }} timestamp="27 set 2026, 10:00" />);
    expect(screen.getByText("refresh")).toBeInTheDocument();
    expect(screen.getByText("message_received")).toBeInTheDocument();
    expect(screen.getByText("27 set 2026, 10:00")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText("message.debug.path.input")).not.toBeInTheDocument();
  });

  it("opens a hook row onto what the hook was given, what it returned and its error", () => {
    const { container } = render(<HookExecutionPill execution={{
      event: "response_sent",
      toolName: "callControl",
      success: false,
      durationMs: 25,
      error: "queue unavailable",
      args: { message: { text: "no, non vengo" } },
      result: '{"halt":{"message":"ciao"}}',
    }} />);
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByText("message.debug.path.input").nextElementSibling?.textContent).toContain('"text": "no, non vengo"');
    // The stored output is a JSON string: shown indented, not on one line.
    expect(screen.getByText("message.debug.path.output").nextElementSibling?.textContent).toBe('{\n  "halt": {\n    "message": "ciao"\n  }\n}');
    expect(screen.getByText("message.debug.outcomeError").nextElementSibling?.textContent).toBe("queue unavailable");
  });

  it("shows an output cut at the length limit as it was stored", () => {
    render(<HookExecutionPill execution={{ event: "response_sent", toolName: "notify", success: true, durationMs: 3, result: '{"injectContext":"abc' }} />);
    expect(screen.getByText("message.debug.path.output").nextElementSibling?.textContent).toBe('{"injectContext":"abc');
  });

  it("loads what a stored hook run recorded only once its row opens, oldest first", async () => {
    forHookRun.mockReset().mockResolvedValue({ total: 2, items: [
      auditEntry({ id: "2", action: "enqueue_failed", success: false, error: "queue full", createdAt: "2026-11-29T10:00:02Z" }),
      auditEntry({ id: "1", action: "hangup", details: { callSid: "CA1" }, createdAt: "2026-11-29T10:00:01Z" }),
    ] });
    const { container } = render(<HookExecutionPill execution={{ id: "run-1", event: "response_sent", toolName: "callControl", success: true, durationMs: 9 }} />);
    expect(forHookRun).not.toHaveBeenCalled();

    openRow(container);
    const first = await screen.findByText("hangup");
    expect(forHookRun).toHaveBeenCalledWith("run-1");
    expect(first.compareDocumentPosition(screen.getByText("enqueue_failed")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("queue full")).toBeInTheDocument();
    expect(screen.getByText(/"callSid": "CA1"/)).toBeInTheDocument();
  });

  it("says when the hook recorded nothing, and shows nothing to a reader who may not read the audit log", async () => {
    forHookRun.mockReset().mockResolvedValueOnce({ total: 0, items: [] });
    const first = render(<HookExecutionPill execution={{ id: "run-1", event: "response_sent", toolName: "callControl", success: true, durationMs: 9 }} />);
    openRow(first.container);
    expect(await screen.findByText("message.hookActions.none")).toBeInTheDocument();
    first.unmount();

    forHookRun.mockRejectedValueOnce(new ApiError(403, "Missing permission: audit_log:read"));
    const second = render(<HookExecutionPill execution={{ id: "run-2", event: "response_sent", toolName: "callControl", success: true, durationMs: 9 }} />);
    openRow(second.container);
    expect(forHookRun).toHaveBeenCalledWith("run-2");
    // The section shows while the entries load, then goes once the engine refuses.
    expect(screen.getByText("message.hookActions.title")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("message.hookActions.title")).not.toBeInTheDocument());
    expect(screen.queryByText("message.hookActions.error")).not.toBeInTheDocument();
  });
});
