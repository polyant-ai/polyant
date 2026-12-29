// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHmac, timingSafeEqual } from "node:crypto";
import { parse, stringify } from "node:querystring";

/** The parameters of a webhook as Twilio posted them; a name sent more than once carries all its values. */
export type SignedParams = Record<string, string | string[]>;

/** The URL, then every parameter as name and value: names in order, a repeated name once per distinct value. */
function signedText(url: string, params: SignedParams): string {
  let text = url;
  for (const name of Object.keys(params).sort()) {
    for (const value of [...new Set([params[name]!].flat())].sort()) text += name + value;
  }
  return text;
}

/**
 * The URL without its port and with it (the scheme's own when it names none).
 * Twilio signs either form. The rest keeps the exact characters received:
 * `new URL()` would escape some of them and change what was signed.
 */
function portForms(url: string): string[] {
  const [prefix, scheme, authority] = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i.exec(url) ?? [];
  if (prefix === undefined) return [url];
  const rest = url.slice(prefix.length);
  // A colon starts the port only after the user info and the bracket of an IPv6 address.
  const hostEnd = authority!.indexOf(":", Math.max(authority!.lastIndexOf("@"), authority!.lastIndexOf("]")) + 1);
  if (hostEnd !== -1) return [scheme! + authority!.slice(0, hostEnd) + rest, url];
  return [url, `${scheme}${authority}:${scheme!.toLowerCase() === "https://" ? 443 : 80}${rest}`];
}

/** The URL with its query escaped as Node's `querystring` does, which some of Twilio's back ends sign. */
function withEscapedQuery(url: string): string {
  const start = url.indexOf("?") + 1;
  return start === 0 || start === url.length ? url : url.slice(0, start) + stringify(parse(url.slice(start)));
}

/**
 * Whether `signature` (the `X-Twilio-Signature` header) is Twilio's for this
 * request: base64 of HMAC-SHA1, keyed with the account's Auth Token, over the
 * URL and the parameters. The URL is tried as received first, then in the
 * escaped forms Twilio may have signed instead. Accepts what
 * `validateRequest` of Twilio's Node library accepts.
 *
 * @see https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
export function isTwilioSignature(authToken: string, signature: string, url: string, params: SignedParams): boolean {
  const received = Buffer.from(signature);
  const signs = (candidate: string): boolean => {
    const expected = Buffer.from(createHmac("sha1", authToken).update(signedText(candidate, params)).digest("base64"));
    return received.length === expected.length && timingSafeEqual(received, expected);
  };
  if (portForms(url).some(signs)) return true;
  const escaped = portForms(new URL(url).toString());
  return escaped.some(signs) || escaped.map(withEscapedQuery).some(signs);
}
