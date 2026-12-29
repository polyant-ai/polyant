// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import LoginPage from "./page";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("@/lib/i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

afterEach(() => vi.unstubAllEnvs());

describe("LoginPage", () => {
  it.each(["", "REPLACE_ME_OPTIONAL_FOR_LOCAL_ACCOUNTS"])(
    "offers no password form when AUTH_INTERNAL_SECRET is %j",
    (value) => {
      vi.stubEnv("AUTH_INTERNAL_SECRET", value);
      const { container } = render(<LoginPage />);
      expect(container.querySelector("form")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("login.disabled");
    },
  );

  it("offers the form with a real secret", () => {
    vi.stubEnv("AUTH_INTERNAL_SECRET", "a-real-secret-of-enough-length");
    render(<LoginPage />);
    expect(screen.getByRole("button", { name: "login.signIn" })).toBeInTheDocument();
  });
});
