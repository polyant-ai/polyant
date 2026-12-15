// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { olderPageRequest } from "./use-older-pages";

describe("olderPageRequest", () => {
  it("asks for the page just before the loaded window, oldest first", () => {
    expect(olderPageRequest(120, 50)).toEqual({ offset: 70, limit: 50, order: "asc" });
  });

  it("stops at the conversation's first message without repeating one on screen", () => {
    expect(olderPageRequest(30, 50)).toEqual({ offset: 0, limit: 30, order: "asc" });
  });

  it("asks for nothing once the window starts at the first message", () => {
    expect(olderPageRequest(0, 50)).toBeNull();
  });
});
