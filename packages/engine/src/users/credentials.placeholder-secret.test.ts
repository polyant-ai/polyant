// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `infra/` seeds AUTH_INTERNAL_SECRET with a published placeholder. It must
 * open nothing: the engine treats it as unset and says so at boot.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { UnauthorizedException } from "@nestjs/common";

const PLACEHOLDER = "REPLACE_ME_OPTIONAL_FOR_LOCAL_ACCOUNTS";
vi.stubEnv("AUTH_INTERNAL_SECRET", PLACEHOLDER);

const { config, placeholderSecretWarnings } = await import("../config.js");
const { CredentialsController } = await import("./credentials.controller.js");

afterAll(() => vi.unstubAllEnvs());

describe("AUTH_INTERNAL_SECRET left at its placeholder", () => {
  it("is read as unset", () => {
    expect(config.auth.internalSecret).toBeUndefined();
  });

  it("is refused by the credentials endpoint, even when the caller sends it", async () => {
    const verifyCredentials = vi.fn();
    const controller = new CredentialsController({ verifyCredentials } as never);

    await expect(
      controller.verify(PLACEHOLDER, { email: "a@example.com", password: "password" }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(verifyCredentials).not.toHaveBeenCalled();
  });

  it("is named at boot, without its value", () => {
    const warnings = placeholderSecretWarnings();

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("AUTH_INTERNAL_SECRET");
    expect(warnings[0]).not.toContain(PLACEHOLDER);
    expect(placeholderSecretWarnings({ AUTH_INTERNAL_SECRET: "a-real-secret-of-enough-length" })).toEqual([]);
  });
});
