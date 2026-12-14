// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ChangePasswordForm } from "./change-password-form";

const changePassword = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/api", () => ({ api: { me: { changePassword: (...args: unknown[]) => changePassword(...args) } }, getUserErrorMessage: () => "error" }));
vi.mock("@/lib/i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

it("asks for and sends the current password during a forced change", async () => {
  render(<ChangePasswordForm />);
  const user = userEvent.setup();
  const current = screen.getByLabelText("settings.password.current");
  expect(current).toBeRequired();
  await user.type(current, "generated-password");
  await user.type(screen.getByLabelText("settings.password.new"), "replacement-password");
  await user.type(screen.getByLabelText("settings.password.confirm"), "replacement-password");
  await user.click(screen.getByRole("button", { name: "settings.password.submit" }));
  expect(changePassword).toHaveBeenCalledWith({ currentPassword: "generated-password", newPassword: "replacement-password" });
});
