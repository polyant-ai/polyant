// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Channels whose adapter calls `attempt` right before each chunk leaves, its
 * retries included: each chunk is admitted on its own. Every other channel is
 * admitted once, before its adapter is called.
 */
export const CHUNK_ADMITTING_CHANNELS: ReadonlySet<string> = new Set(["whatsapp", "telegram"]);
