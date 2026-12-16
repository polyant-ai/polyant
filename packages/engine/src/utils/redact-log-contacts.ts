// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, createSecretKey, randomBytes } from "node:crypto";

// The logger also runs before configuration is available. Never use an unkeyed
// digest: someone with the logs could enumerate likely phone numbers offline.
let contactKey = createSecretKey(randomBytes(32));

export function setLogContactKey(encryptionKey: string): void {
  const key = createHmac("sha256", Buffer.from(encryptionKey, "hex")).update("polyant:log-contact").digest();
  contactKey = createSecretKey(key);
}

export function logContactTag(contact: string): string {
  const id = contact.replace(/%2B/gi, "+").replace(/%40/g, "@").toLowerCase();
  const normalized = id.startsWith("+") && !id.includes("@") ? id.slice(1) : id;
  return "#" + createHmac("sha256", contactKey).update(normalized).digest("hex").slice(0, 12);
}

// contactConversationId and outbound targets, also percent-encoded in API paths.
// Keep the slug, channel, Slack thread timestamp and reset archive suffix.
const CHANNEL_NUMBER = /((?:\b|%3[Aa])(?:whatsapp|voice|twilio|telegram)(?::|%3[Aa]))((?:\+|%2[Bb]|-)?\d+)\b/g;
const SLACK_ID = /((?:\b|%3[Aa])slack(?::|%3[Aa]))([CDGUW][A-Z0-9]+)\b/g;
// Bare numbers are also counters, timestamps and IDs. Only infer a phone outside
// a channel from the international '+' form, excluding token sums like 123+456.
const PHONE = /(?<!\d)(?:\+|%2[Bb])\d{7,15}\b/g;
// Anchor at the start of the local part so a long non-address is scanned once.
const EMAIL = /(?<![\p{L}\p{N}_.+'%-])[\p{L}\p{N}_.+'%-]+(?:@|%40)[\p{L}\p{N}.-]+\.\p{L}[\p{L}\p{N}-]*/gu;

function tagChannelContact(_: string, prefix: string, id: string): string {
  return prefix + logContactTag(id);
}

export function redactLogContacts(text: string): string {
  if (text.includes("@") || text.includes("%40")) {
    text = text.replace(EMAIL, (email) => {
      // An encoded colon can join the URL's slug and channel to the local part.
      const colon = email.toLowerCase().lastIndexOf("%3a");
      return colon < 0 ? logContactTag(email) : email.slice(0, colon + 3) + logContactTag(email.slice(colon + 3));
    });
  }
  text = text.replace(CHANNEL_NUMBER, tagChannelContact);
  if (text.includes("slack")) text = text.replace(SLACK_ID, tagChannelContact);
  if (text.includes("+") || text.includes("%2")) {
    text = text.replace(PHONE, logContactTag);
  }
  return text;
}
