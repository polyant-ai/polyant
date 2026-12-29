// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Regular expressions for the parts of a WhatsApp address that do not change
 * whom it names. Written to mean the same in JavaScript and in Postgres, where
 * the store applies them to stored rows.
 */
export const WHATSAPP_PREFIX = "^\\s*whatsapp:";
export const WHATSAPP_SEPARATORS = "[\\s().-]";
export const DIGITS_ONLY = "^([0-9]+)$";

/**
 * The key of a contact on a channel: the same for every way of writing its
 * address. Digits alone are a WhatsApp number in international format, the only
 * one the provider accepts.
 */
export function contactKey(channelType: string, address: string): string {
  if (channelType !== "whatsapp") return address.trim();
  return address
    .replace(new RegExp(WHATSAPP_PREFIX, "i"), "")
    .replace(new RegExp(WHATSAPP_SEPARATORS, "g"), "")
    .replace(new RegExp(DIGITS_ONLY), "+$1");
}
