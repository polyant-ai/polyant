// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from "vitest";
import { IS_PUBLIC_KEY } from "../auth/decorators/public.decorator.js";

vi.mock("../config.js", () => ({ config: { auth: { internalSecret: "internal-secret-of-at-least-32-characters" } } }));
vi.mock("../users/users.service.js", () => ({ UsersService: class {} }));
vi.mock("./shared-throttle.js", () => ({ sharedThrottleKey: () => "" }));
import { throttleTracker, accountBucket, resetThrottleTrackerState } from "./throttle-tracker.js";

/** One shared address, which is what the panel's proxy actually produces. */
const PROXY_IP = "10.0.0.7";

describe("throttleTracker", () => {
  beforeEach(() => {
    resetThrottleTrackerState();
  });

  describe("the bug this exists for", () => {
    it("gives two sign-in attempts for DIFFERENT accounts DIFFERENT buckets, from one address", () => {
      // Before: both were `ip:10.0.0.7`, so five wrong passwords for one account
      // locked out every other account in the deployment.
      const alice = accountBucket({ ip: PROXY_IP, body: { email: "alice@example.com", password: "x" } });
      const bob = accountBucket({ ip: PROXY_IP, body: { email: "bob@example.com", password: "y" } });

      expect(alice).not.toBe(bob);
      expect(alice).not.toContain(PROXY_IP);
      expect(bob).not.toContain(PROXY_IP);
    });

    it("gives repeated attempts on the SAME account the SAME bucket, so the limit still bites", () => {
      const first = accountBucket({ ip: PROXY_IP, body: { email: "alice@example.com", password: "x" } });
      const second = accountBucket({ ip: "203.0.113.9", body: { email: "alice@example.com", password: "z" } });

      // Same account from a different address is still the same bucket: the
      // limit follows the thing being guessed at, not the network path.
      expect(first).toBe(second);
    });
  });

  describe("what a bucket key may contain", () => {
    it("never contains the email, in any casing", () => {
      const key = accountBucket({ ip: PROXY_IP, body: { email: "Alice@Example.COM" } });
      expect(key).not.toContain("alice");
      expect(key).not.toContain("Alice");
      expect(key).not.toContain("example.com");
      expect(key!.startsWith("account:")).toBe(true);
    });

    it("never contains the session token or the management key", () => {
      const session = throttleTracker({ ip: PROXY_IP, cookies: { "authjs.session-token": "s3cret-session" } });
      const key = throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": "pk-s3cret" } });

      expect(session).not.toContain("s3cret-session");
      expect(key).not.toContain("pk-s3cret");
    });

    it("treats an email case-insensitively and trims it, so one account is one bucket", () => {
      const a = accountBucket({ ip: PROXY_IP, body: { email: "  Alice@Example.com " } });
      const b = accountBucket({ ip: PROXY_IP, body: { email: "alice@example.com" } });
      expect(a).toBe(b);
    });
  });

  describe("precedence", () => {
    it("separates two management keys arriving from the same address", () => {
      const one = throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": "key-a" } });
      const two = throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": "key-b" } });
      expect(one).not.toBe(two);
    });

    it("reads a Bearer token, and only when the scheme actually says Bearer", () => {
      const bearer = throttleTracker({ ip: PROXY_IP, headers: { authorization: "Bearer abc" } });
      expect(bearer.startsWith("session:")).toBe(true);

      const basic = throttleTracker({ ip: PROXY_IP, headers: { authorization: "Basic abc" } });
      expect(basic).toBe(`ip:${PROXY_IP}`);
    });

    it("accepts the __Secure- session cookie too", () => {
      const secure = throttleTracker({ ip: PROXY_IP, cookies: { "__Secure-authjs.session-token": "tok" } });
      expect(secure.startsWith("session:")).toBe(true);
    });
  });

  describe("an unverified machine credential cannot mint unlimited buckets", () => {
    it("collapses a rotating Bearer to the address once the cardinality cap is passed", () => {
      const buckets = new Set<string>();
      for (let i = 0; i < 60; i += 1) {
        buckets.add(throttleTracker({ ip: PROXY_IP, headers: { authorization: `Bearer rand-${i}` } }));
      }

      // Before: 60 distinct, empty buckets — one per request, so the 20/min
      // limit on /v1 never bit and each value held a store record for its TTL.
      expect(buckets.has(`ip:${PROXY_IP}`)).toBe(true);
      expect(buckets.size).toBeLessThanOrEqual(21);
    });

    it("still gives a real caller its own bucket, and keeps it stable across requests", () => {
      const first = throttleTracker({ ip: PROXY_IP, headers: { authorization: "Bearer real-key" } });
      const second = throttleTracker({ ip: PROXY_IP, headers: { authorization: "Bearer real-key" } });

      expect(first).toBe(second);
      expect(first.startsWith("session:")).toBe(true);
    });

    it("keeps a known credential's bucket even after the address has been capped", () => {
      const known = throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": "key-real" } });
      for (let i = 0; i < 60; i += 1) {
        throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": `rand-${i}` } });
      }

      expect(throttleTracker({ ip: PROXY_IP, headers: { "x-polyant-key": "key-real" } })).toBe(known);
    });

    it("caps per address, so one rotator does not push another address off its own bucket", () => {
      for (let i = 0; i < 60; i += 1) {
        throttleTracker({ ip: PROXY_IP, headers: { authorization: `Bearer rand-${i}` } });
      }

      const other = throttleTracker({ ip: "203.0.113.9", headers: { authorization: "Bearer other-key" } });
      expect(other.startsWith("session:")).toBe(true);
    });

    it("does NOT cap the session cookie: many sessions per address is the panel proxy's normal shape", () => {
      const buckets = new Set<string>();
      for (let i = 0; i < 60; i += 1) {
        buckets.add(throttleTracker({ ip: PROXY_IP, cookies: { "authjs.session-token": `sess-${i}` } }));
      }

      expect(buckets.size).toBe(60);
      expect(buckets.has(`ip:${PROXY_IP}`)).toBe(false);
    });
  });

  describe("falling back to the address", () => {
    it("uses the address when the caller is anonymous and unidentified", () => {
      expect(throttleTracker({ ip: PROXY_IP })).toBe(`ip:${PROXY_IP}`);
    });

    it("ignores an empty or non-string email rather than keying on it", () => {
      expect(throttleTracker({ ip: PROXY_IP, body: { email: "   " } })).toBe(`ip:${PROXY_IP}`);
      expect(throttleTracker({ ip: PROXY_IP, body: { email: 42 } })).toBe(`ip:${PROXY_IP}`);
      expect(throttleTracker({ ip: PROXY_IP, body: null })).toBe(`ip:${PROXY_IP}`);
    });

    it("falls back to the socket address, then to a constant, without throwing", () => {
      expect(throttleTracker({ socket: { remoteAddress: "192.0.2.5" } })).toBe("ip:192.0.2.5");
      expect(throttleTracker({})).toBe("ip:unknown");
    });
  });
});

describe("the account bucket", () => {
  const secret = "internal-secret-of-at-least-32-characters";
  const attempt = (email: string, ip: string, headers: Record<string, unknown> = {}) =>
    ({ ip, body: { email, password: "x" }, headers });

  beforeEach(() => resetThrottleTrackerState());

  it("is not opened by an email in the body of any other route", () => {
    const one = throttleTracker({ ip: PROXY_IP, body: { email: "a@example.com" } });
    const two = throttleTracker({ ip: PROXY_IP, body: { email: "b@example.com" } });
    expect([one, two]).toEqual([`ip:${PROXY_IP}`, `ip:${PROXY_IP}`]);
  });

  it("is ignored for a rotating session cookie on a public route", () => {
    class Route {}
    const handler = () => undefined;
    Reflect.defineMetadata(IS_PUBLIC_KEY, true, handler);
    const context = { getHandler: () => handler, getClass: () => Route } as never;
    const req = { ip: PROXY_IP, cookies: { "authjs.session-token": "made-up" } };
    expect(throttleTracker(req, context)).toBe(`ip:${PROXY_IP}`);
  });

  it("follows the account on a sign-in check, from whichever address the panel calls", async () => {
    const { credentialsTracker } = await import("../users/credentials.controller.js");
    const headers = { "x-internal-auth": secret };
    const key = credentialsTracker(attempt("Alice@example.com", PROXY_IP, headers));
    expect(key).toMatch(/^account:/);
    expect(credentialsTracker(attempt("alice@example.com", "203.0.113.9", headers))).toBe(key);
    expect(credentialsTracker(attempt("bob@example.com", PROXY_IP, headers))).not.toBe(key);
  });

  it("cannot be spent or rotated by a caller without the internal secret", async () => {
    const { credentialsTracker } = await import("../users/credentials.controller.js");
    for (const headers of [{}, { "x-internal-auth": "wrong" }]) {
      expect(credentialsTracker(attempt("alice@example.com", PROXY_IP, headers))).toBe(`ip:${PROXY_IP}`);
    }
  });
});
