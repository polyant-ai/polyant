// SPDX-License-Identifier: AGPL-3.0-or-later

/** Which routes count their throttle across every engine process. */

import { describe, expect, it, vi } from "vitest";

vi.mock("../database/client.js", () => ({ db: {} }));

const { sharedThrottleKey, SHARED_THROTTLE_PREFIX } = await import("./shared-throttle.js");
const { CredentialsController } = await import("../users/credentials.controller.js");
const { MeController } = await import("../users/me.controller.js");

/** The key generator `@Throttle` stamped on a handler for the default throttler. */
function keyGeneratorOf(controller: { prototype: object }, method: string): unknown {
  const handler = (controller.prototype as Record<string, object>)[method]!;
  return Reflect.getMetadata("THROTTLER:KEY_GENERATORdefault", handler);
}

describe("shared throttle", () => {
  it("counts the credential routes in the shared buckets", () => {
    expect(keyGeneratorOf(CredentialsController, "verify")).toBe(sharedThrottleKey);
    expect(keyGeneratorOf(MeController, "changePassword")).toBe(sharedThrottleKey);
  });

  it("marks the key as shared and keeps the route and the tracker apart", () => {
    const context = (cls: string, handler: string) =>
      ({ getClass: () => ({ name: cls }), getHandler: () => ({ name: handler }) }) as never;
    const login = sharedThrottleKey(context("CredentialsController", "verify"), "account:abc", "default");

    expect(login.startsWith(SHARED_THROTTLE_PREFIX)).toBe(true);
    expect(login).not.toContain("account:abc");
    expect(sharedThrottleKey(context("CredentialsController", "verify"), "account:abc", "default")).toBe(login);
    expect(sharedThrottleKey(context("CredentialsController", "verify"), "account:xyz", "default")).not.toBe(login);
    expect(sharedThrottleKey(context("MeController", "changePassword"), "account:abc", "default")).not.toBe(login);
  });
});
