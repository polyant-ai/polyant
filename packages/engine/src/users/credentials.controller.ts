// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Inject,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { Public } from "../auth/decorators/public.decorator.js";
import { UsersService } from "./users.service.js";
import { config } from "../config.js";
import { sharedThrottleKey } from "../server/shared-throttle.js";
import { accountBucket, throttleTracker } from "../server/throttle-tracker.js";
import { timingSafeEqual } from "crypto";

function isInternalSecret(provided: unknown): boolean {
  const expected = config.auth.internalSecret;
  if (!expected || typeof provided !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The bucket of a password check. The panel makes every one of them, so the
 * limit follows the account, from whichever of its processes calls. A caller
 * without the internal secret reaches no password: it spends its own address's
 * budget, never an account's.
 */
export function credentialsTracker(req: Record<string, unknown>): string {
  const request = req as Parameters<typeof throttleTracker>[0];
  const panel = isInternalSecret(request.headers?.["x-internal-auth"]);
  return (panel && accountBucket(request)) || throttleTracker(request);
}

/**
 * Endpoint chiamato dal callback `authorize` del provider Credentials di Auth.js
 * web side. Verifies email + password and returns the user record (no hash).
 *
 * Sicurezza:
 * - Public (no JWT) because it's hit during login (the user has no session yet).
 * - Proteggiamo da chiamate esterne con un secret condiviso `AUTH_INTERNAL_SECRET`
 *   in header `x-internal-auth`. Questo secret e' settato nelle env del web e
 *   dell'engine (single source of trust per le chiamate server-to-server).
 * - Rate-limit per account via @Throttle (`credentialsTracker`).
 * - Uniform response on email-not-found and wrong-password (no enumeration).
 */
@Controller("api/auth/credentials")
export class CredentialsController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Public()
  // Counted in the database: a restart does not give a password guesser a fresh limit.
  @Throttle({ default: { limit: 5, ttl: 60_000, generateKey: sharedThrottleKey, getTracker: credentialsTracker } })
  @Post("verify")
  async verify(
    @Headers("x-internal-auth") internalSecret: string | undefined,
    @Body() body: { email?: string; password?: string },
  ) {
    this.assertInternalSecret(internalSecret);

    const email = (body.email ?? "").trim();
    const password = body.password ?? "";
    if (!email || !password) {
      throw new BadRequestException("Email and password are required");
    }

    const user = await this.users.verifyCredentials(email, password);
    return { user };
  }

  private assertInternalSecret(provided: string | undefined): void {
    const expected = config.auth.internalSecret;
    if (!expected) {
      // Configurazione minima: se il secret non e' settato, rifiutiamo per default.
      throw new UnauthorizedException("Internal credentials endpoint disabled");
    }
    if (!provided) throw new UnauthorizedException("Missing internal auth header");
    if (!isInternalSecret(provided)) throw new UnauthorizedException("Invalid internal auth header");
  }
}
