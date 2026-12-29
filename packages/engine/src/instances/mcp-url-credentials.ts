// SPDX-License-Identifier: AGPL-3.0-or-later

import { isSensitiveKey } from "./channel-config-sanitize.js";
import { MASK } from "../server/instances/secret-mask.js";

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

/**
 * The value to store for a setting that was shown without the credentials of
 * its URL: sent back as shown, the stored one stays.
 */
export function keptUrlCredentials(incoming: string, stored: string | undefined): string {
  return stored !== undefined && incoming === splitUrlCredentials(stored).url ? stored : incoming;
}

/** Path segments that name the protocol and so cannot be a key. */
const MCP_PROTOCOL_SEGMENT = /^(?:mcp|sse|api|tools|messages|stream|v\d+)$/i;

/** The mask as written, or as `URL` encodes it. */
const HIDDEN_PART = new RegExp(`${MASK}|${encodeURIComponent(MASK)}`, "i");

/**
 * An MCP server address as it may leave the process. The address can be the
 * server's only credential, under no recognizable name, so everything but the
 * origin and the protocol segments is hidden. `removed` names what was hidden,
 * `values` holds it.
 */
export function maskMcpUrl(raw: string): { url: string; removed: string[]; values: string[] } {
  if (!URL.canParse(raw)) return { url: MASK, removed: ["address"], values: [raw] };
  const url = new URL(raw);
  const removed = new Set<string>();
  const values: string[] = [];
  const hide = (name: string, value: string): string => {
    removed.add(name);
    values.push(value);
    return MASK;
  };
  if (url.username || url.password) {
    removed.add(USER_INFO_NAME);
    values.push(url.username, url.password);
  }
  const path = url.pathname
    .split("/")
    .map((segment) => (!segment || MCP_PROTOCOL_SEGMENT.test(segment) ? segment : hide("path", segment)))
    .join("/");
  const query = url.search.slice(1).split("&").filter(Boolean).map((pair) => {
    const equals = pair.indexOf("=");
    if (equals < 0) return hide("query", pair);
    if (equals === pair.length - 1) return pair;
    const [name = ""] = new URLSearchParams(pair).keys();
    return `${pair.slice(0, equals + 1)}${hide(name, pair.slice(equals + 1))}`;
  }).join("&");
  const fragment = url.hash && `#${hide("fragment", url.hash.slice(1))}`;
  if (removed.size === 0) return { url: raw, removed: [], values };
  return {
    url: `${url.protocol}//${url.host}${path}${query && `?${query}`}${fragment}`,
    removed: [...removed],
    values,
  };
}

/** Whether an address carries the placeholder of a hidden part. */
export function hasHiddenUrlPart(url: string): boolean {
  return HIDDEN_PART.test(url);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `text`, such as an error from the server or the client, without the hidden parts of its address. */
export function scrubMcpUrl(text: string, url: string): string {
  const values = maskMcpUrl(url).values.flatMap((value) => [value, decoded(value)]);
  // Longest first, so one value contained in another does not leave a remainder;
  // very short ones would blank ordinary words.
  return values
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((out, value) => out.replaceAll(value, MASK), text);
}
