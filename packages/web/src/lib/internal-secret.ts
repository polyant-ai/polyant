// SPDX-License-Identifier: AGPL-3.0-or-later

/** The published value `infra/` seeds the secret with; the engine keeps its own copy. */
const PLACEHOLDER = "REPLACE_ME_OPTIONAL_FOR_LOCAL_ACCOUNTS";

/**
 * The secret the panel shares with the engine to check a password, or undefined
 * when there is none: unset, or still the placeholder. Edge-compatible.
 */
export function internalSecret(): string | undefined {
  const value = process.env.AUTH_INTERNAL_SECRET;
  return value && value !== PLACEHOLDER ? value : undefined;
}
