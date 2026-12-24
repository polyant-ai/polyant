// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSensitiveKey } from "./channel-config-sanitize.js";

/** Query parameters that carry a credential under a name `isSensitiveKey` does not know. */
const URL_CREDENTIAL_PARAMETER = /(?:^|[^a-z])(?:auth|authorization|bearer|jwt|pass|passwd|pwd|sig|signature|code)(?:$|[^a-z])/i;

/**
 * An MCP server's URL without the credentials written in it, and what was
 * removed, by name: an import cannot ask for something nobody says is missing.
 * A credential in the path is not recognizable and stays.
 */
export function splitUrlCredentials(raw: string): { url: string; removed: string[] } {
  if (!URL.canParse(raw)) return { url: raw, removed: [] };
  const url = new URL(raw);
  const removed: string[] = [];
  if (url.username || url.password) {
    removed.push("user name and password");
    url.username = "";
    url.password = "";
  }
  // Pair by pair, so the parameters that stay keep their exact encoding.
  const kept = url.search.slice(1).split("&").filter((pair) => {
    const [name = ""] = new URLSearchParams(pair).keys();
    if (!isSensitiveKey(name) && !URL_CREDENTIAL_PARAMETER.test(name)) return true;
    removed.push(name);
    return false;
  });
  if (removed.length === 0) return { url: raw, removed };
  url.search = kept.join("&");
  return { url: url.href, removed };
}
