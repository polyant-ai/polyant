// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MessageExtras } from "./message-extras";
import { HookExecutionPill } from "./hook-execution-pill";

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
});
