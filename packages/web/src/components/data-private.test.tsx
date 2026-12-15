// SPDX-License-Identifier: AGPL-3.0-or-later

import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils";
import { MarkdownRenderer } from "./messages/markdown-renderer";
import { LiveTurn } from "./messages/live-turn";
import { MessageBubble } from "./playground/message-bubble";
import { ChatInput } from "./playground/chat-input";
import { ListDrawer } from "./list-drawer";
import { ListNameCell } from "./list-table";
import { NarrativeTokenView } from "@/lib/activity-stream/narrative-tokens";

// `data-private` marks the smallest element holding what an end user wrote or what
// identifies them; replay and analytics tools rely on it. Everything around that
// element (headings, labels, buttons, statuses) must stay unmarked and readable.
const isPrivate = (el: Element) => el.closest("[data-private]") !== null;

describe("data-private", () => {
  it("marks MarkdownRenderer by default, and not when a caller renders panel text", () => {
    const { container, rerender } = renderWithProviders(<MarkdownRenderer content="hello" />);
    expect(container.firstElementChild).toHaveAttribute("data-private");
    rerender(<MarkdownRenderer content="hello" private={false} />);
    expect(container.firstElementChild).not.toHaveAttribute("data-private");
  });

  it("marks the text of a message bubble, not its row or timestamp", () => {
    const { container } = renderWithProviders(
      <MessageBubble
        message={{
          id: "m1",
          role: "user",
          content: "my phone is 555",
          steps: [],
          reasoning: [],
          hookExecutions: [],
          isStreaming: false,
          createdAt: "2026-09-27T10:00:00.000Z",
        }}
        showActivity={false}
      />,
    );
    expect(isPrivate(screen.getByText("my phone is 555"))).toBe(true);
    expect(container.firstElementChild).not.toHaveAttribute("data-private");
    expect(isPrivate(container.querySelector("time")!)).toBe(false);
  });

  it("marks the inbound text and the reply of a live turn, not the turn", () => {
    const { container } = renderWithProviders(
      <LiveTurn
        events={[
          { id: "in", ts: "2026-09-27T10:00:00.000Z", persona: "agent", category: "inbound", text: "chat: hi", responsePreview: "hi there" },
          { id: "out", ts: "2026-09-27T10:00:01.000Z", persona: "agent", category: "reply", text: "reply", responsePreview: "hello back", status: "error" },
        ]}
        showActivity={false}
      />,
    );
    expect(isPrivate(screen.getByText("hi there"))).toBe(true);
    expect(isPrivate(screen.getByText("hello back"))).toBe(true);
    expect(container.firstElementChild).not.toHaveAttribute("data-private");
  });

  it("marks the composer's field, not its buttons", () => {
    renderWithProviders(<ChatInput onSend={() => {}} onStop={() => {}} isStreaming={false} disabled={false} />);
    expect(screen.getByRole("textbox")).toHaveAttribute("data-private");
    for (const button of screen.getAllByRole("button")) expect(isPrivate(button)).toBe(false);
  });

  it("marks the sender of a narrative, not the agent", () => {
    renderWithProviders(
      <p>
        <NarrativeTokenView token={{ type: "subject", value: "Support Bot" }} />
        <NarrativeTokenView token={{ type: "sender", value: "+39 333 1234567" }} />
      </p>,
    );
    expect(isPrivate(screen.getByText("+39 333 1234567"))).toBe(true);
    expect(isPrivate(screen.getByText("Support Bot"))).toBe(false);
  });

  it("marks a private name cell's name, and its summary only when asked", () => {
    const cell = (privateSummary: boolean) => (
      <table>
        <tbody>
          <tr>
            <ListNameCell name="whatsapp:+39333" summary="keyword" private privateSummary={privateSummary} />
          </tr>
        </tbody>
      </table>
    );
    const { container, rerender } = renderWithProviders(cell(false));
    expect(isPrivate(screen.getByText("whatsapp:+39333"))).toBe(true);
    expect(isPrivate(screen.getByText("keyword"))).toBe(false);
    expect(container.querySelector("td")).not.toHaveAttribute("data-private");
    rerender(cell(true));
    expect(isPrivate(screen.getByText("keyword"))).toBe(true);
  });

  it("marks a private drawer's title and body, not its description or footer", () => {
    renderWithProviders(
      <ListDrawer private open onOpenChange={() => {}} title="Remembers the dog" description="2 days ago">
        <p>Has a dog called Rex</p>
      </ListDrawer>,
    );
    expect(isPrivate(screen.getByText("Remembers the dog"))).toBe(true);
    expect(isPrivate(screen.getByText("Has a dog called Rex"))).toBe(true);
    expect(isPrivate(screen.getByText("2 days ago"))).toBe(false);
    for (const button of screen.getAllByRole("button")) expect(isPrivate(button)).toBe(false);
  });
});
