// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Whom a channel's stored credentials may be used with.
 *
 * A save leaves out the credentials nobody retyped, and the stored ones fill the
 * gap. They were entered for the account the channel named then: if the same
 * save names another account, filling the gap would present them to an account
 * nobody entered them for. Such a save is refused until they are typed again.
 */

import { AgentRequestRefusedError } from "./agent-refusal.js";
import { type ChannelType } from "./channels.store.js";
import { resolveWhatsAppAuthMode, WHATSAPP_AUTH_MODE_API_KEY } from "./whatsapp-channel-config.js";

type Config = Record<string, unknown>;

interface SecretRecipient {
  /** The settings that say whom the secrets were entered for. */
  readonly named: (config: Config) => readonly unknown[];
  /** The secrets a channel with these settings sends there. */
  readonly secrets: (config: Config) => readonly string[];
}

/**
 * By channel type. A type is left out when its settings name no account:
 * Telegram's and Slack's tokens identify their own. The webhook secrets the
 * engine generates belong to the agent, whatever account it uses.
 */
const SECRET_RECIPIENTS: Partial<Record<ChannelType, readonly SecretRecipient[]>> = {
  whatsapp: [
    {
      named: (config) => [config.accountSid],
      secrets: (config) =>
        resolveWhatsAppAuthMode(config) === WHATSAPP_AUTH_MODE_API_KEY ? ["apiKeySid", "apiKeySecret"] : ["authToken"],
    },
  ],
};

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Whether `next` names someone else than `stored` did. Naming one where none was is not a change. */
function namesAnotherRecipient(recipient: SecretRecipient, stored: Config, next: Config): boolean {
  const now = recipient.named(next);
  return recipient.named(stored).some((was, i) => text(was) !== "" && text(was) !== text(now[i]));
}

/**
 * Refuse a save that would use a stored credential with an account it was not
 * entered for. `next` is the config about to be stored; `retyped` says whether
 * the request itself carries the secret at a key.
 */
export function assertSecretsKeepRecipient(
  channelType: ChannelType,
  stored: Config | undefined,
  next: Config,
  retyped: (key: string) => boolean,
): void {
  if (!stored) return;
  for (const recipient of SECRET_RECIPIENTS[channelType] ?? []) {
    if (!namesAnotherRecipient(recipient, stored, next)) continue;
    if (recipient.secrets(next).some((key) => text(stored[key]) !== "" && !retyped(key))) {
      throw new AgentRequestRefusedError(
        "Enter the channel's credentials again: the stored ones are not used with a different account or server.",
        "invalid",
        "channel_credentials_required",
      );
    }
  }
}
