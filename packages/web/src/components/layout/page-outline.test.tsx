// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { OutlineLayout } from "./page-outline";

vi.mock("@/lib/i18n/context", () => ({
  useI18n: () => ({ locale: "en", setLocale: vi.fn(), t: (key: string) => key }),
}));

/** Each part at its own distance from the top of the page, as a real layout puts it. */
const TOPS: Record<string, number> = { General: 200, Limits: 900, Mail: 1600 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OutlineLayout", () => {
  // The break this catches: a window tall enough to hold the whole page (as a
  // full-page screenshot makes it) lighting the LAST part, as if the page had
  // been scrolled to its bottom, so the index changed with the window's height.
  it("marks the first part while the page has not been scrolled, however tall the window", async () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(5000);
    vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(2000);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const top = TOPS[(this as HTMLElement).dataset?.outline ?? ""] ?? 0;
      return { top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });

    render(
      <OutlineLayout>
        <section data-outline="General">a</section>
        <section data-outline="Limits">b</section>
        <section data-outline="Mail">c</section>
      </OutlineLayout>,
    );

    const nav = await screen.findByRole("navigation", { name: "common.onThisPage" });
    await waitFor(() => expect(nav.querySelector('[aria-current="true"]')).toHaveTextContent("General"));
  });
});
