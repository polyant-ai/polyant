// SPDX-License-Identifier: AGPL-3.0-or-later

/** The credentials check never reaches the engine with the published placeholder. */

import { describe, it, expect, vi, afterEach } from "vitest";
import { authConfig } from "./auth.config";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("credentials sign-in with AUTH_INTERNAL_SECRET left at its placeholder", () => {
  it("is refused without calling the engine", async () => {
    vi.stubEnv("AUTH_INTERNAL_SECRET", "REPLACE_ME_OPTIONAL_FOR_LOCAL_ACCOUNTS");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const provider = authConfig.providers.at(-1);
    if (!provider || !("options" in provider)) throw new Error("no credentials provider");
    const options = provider.options as { authorize: (creds: Record<string, string>) => Promise<unknown> };

    expect(await options.authorize({ email: "a@example.com", password: "password" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
