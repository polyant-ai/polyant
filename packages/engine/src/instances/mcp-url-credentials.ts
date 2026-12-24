// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSensitiveKey } from "./channel-config-sanitize.js";

/** Query parameters that carry a credential under a name `isSensitiveKey` does not know. */
const URL_CREDENTIAL_PARAMETER = /(?:^|[^a-z])(?:auth|authorization|bearer|jwt|pass|passwd|pwd|sig|signature|code)(?:$|[^a-z])/i;

/** A scheme with something attached to it: prose such as "Note: …" is not a URL. */
const URL_START = /^\s*[a-z][a-z0-9+.-]*:(?!\s)/i;

/** The user name and password of a URL `new URL` refuses, such as one with several hosts. */
const URL_USER_INFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i;

const USER_INFO_NAME = "user name and password";

/** Pair by pair, so the parameters that stay keep their exact encoding. */
function withoutCredentialParameters(query: string, removed: string[]): string {
  return query.split("&").filter((pair) => {
    const [name = ""] = new URLSearchParams(pair).keys();
    if (!isSensitiveKey(name) && !URL_CREDENTIAL_PARAMETER.test(name)) return true;
    removed.push(name);
    return false;
  }).join("&");
}

/** The same split, done on the text of a URL `new URL` refuses. */
function splitUnparsedUrl(raw: string): { url: string; removed: string[] } {
  const removed: string[] = [];
  const bare = raw.replace(URL_USER_INFO, "$1");
  if (bare !== raw) removed.push(USER_INFO_NAME);
  const [, base = "", query, fragment = ""] = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/s.exec(bare) ?? [];
  const kept = query === undefined ? "" : withoutCredentialParameters(query, removed);
  if (removed.length === 0) return { url: raw, removed };
  return { url: `${base}${kept && `?${kept}`}${fragment}`, removed };
}

/**
 * A URL without the credentials written in it, and what was removed, by name: an
 * import cannot ask for something nobody says is missing. A value that is not a
 * URL comes back unchanged, and a credential in the path is not recognizable and
 * stays.
 */
export function splitUrlCredentials(raw: string): { url: string; removed: string[] } {
  if (!URL_START.test(raw)) return { url: raw, removed: [] };
  if (!URL.canParse(raw)) return splitUnparsedUrl(raw);
  const url = new URL(raw);
  const removed: string[] = [];
  if (url.username || url.password) {
    removed.push(USER_INFO_NAME);
    url.username = "";
    url.password = "";
  }
  const kept = withoutCredentialParameters(url.search.slice(1), removed);
  if (removed.length === 0) return { url: raw, removed };
  url.search = kept;
  return { url: url.href, removed };
}
