// SPDX-License-Identifier: AGPL-3.0-or-later

import { config } from "../config.js";
import { hashPassword } from "./password.util.js";
import { countUsers, insertFirstUser } from "./users.store.js";
import { createLogger } from "../utils/create-logger.js";

const log = createLogger();

/**
 * Idempotent: on first boot (users table empty) creates a platform-admin account
 * using the password supplied via INITIAL_ADMIN_PASSWORD. If the env var is
 * absent, seeding is skipped with a loud warning — we never auto-generate and
 * print credentials, because the boot logs are tee'd to engine-YYYY-MM-DD.log
 * by file-logger.ts and any secret written there is effectively persisted.
 *
 * Subsequent boots are no-ops — never overwrites existing users. Processes that
 * boot together all see the empty table; the insert re-checks it under a lock
 * (`insertFirstUser`), so exactly one of them creates the account.
 */
export async function seedInitialAdmin(): Promise<void> {
  const existing = await countUsers();
  if (existing > 0) {
    log.info("users/seed", `Skipped — ${existing} user(s) already exist`);
    return;
  }

  const password = config.initialAdmin.password;
  if (!password) {
    log.warn(
      "users/seed",
      "Skipping initial admin seed: INITIAL_ADMIN_PASSWORD is not set. " +
        "Set INITIAL_ADMIN_PASSWORD (and optionally INITIAL_ADMIN_EMAIL) in the environment and restart.",
    );
    return;
  }

  const email = config.initialAdmin.email ?? "administrator@local";
  const passwordHash = await hashPassword(password);

  const created = await insertFirstUser({
    email,
    name: "administrator",
    passwordHash,
    isPlatformAdmin: true,
    mustChangePassword: true,
  });
  if (!created) {
    log.info("users/seed", "Skipped — a concurrent start created the first account");
    return;
  }

  // Boot logs are persisted by the file logger: never include the account email
  // (PII) or the configured password.
  log.info("users/seed", "Seeded initial admin with configured credentials.");
}
