// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import { MarkdownRenderer } from "./markdown-renderer";

// Counts the runs of the markdown pipeline, which still does the real work.
const { pipeline } = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock("react-markdown", async (importOriginal) => {
  const { default: ReactMarkdown } = await importOriginal<typeof import("react-markdown")>();
  return {
    default: (props: Parameters<typeof ReactMarkdown>[0]) => {
      pipeline(props.children);
      return ReactMarkdown(props);
    },
  };
});

function List({ reply }: { reply: string }) {
  return (
    <>
      <MarkdownRenderer content="An **earlier** message" />
      <MarkdownRenderer content={reply} streaming />
    </>
  );
}

describe("MarkdownRenderer in a list that grows", () => {
  it("does not parse again a message whose props did not change", () => {
    const { rerender, container } = render(<List reply="First" />);
    pipeline.mockClear();

    rerender(<List reply="First words" />);

    expect(pipeline.mock.calls).toEqual([["First words"]]);
    expect(container.querySelector("strong")?.textContent).toBe("earlier");
  });
});
