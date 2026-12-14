// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OneTimeSecret } from "./one-time-secret";

vi.mock("@/lib/i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("marks the displayed secret as private for replay", () => {
  render(<OneTimeSecret value="example-secret" copiedMessage="Copied" />);
  expect(screen.getByText("example-secret")).toHaveAttribute("data-private");
  expect(screen.getByRole("button")).not.toHaveAttribute("data-private");
});
