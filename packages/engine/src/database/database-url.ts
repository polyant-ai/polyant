// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The URL, once it is known to be readable. postgres.js throws an error that
 * carries the whole URL, password included, and the crash prints it: fail here,
 * without the value.
 */
export function readableDatabaseUrl(value: string): string {
  if (isReadable(value)) return value;
  throw new Error("DATABASE_URL cannot be read: percent-encode special characters in the user name and password");
}

/** Parses the URL the way postgres.js does, and rejects a password that spilled past the host. */
function isReadable(value: string): boolean {
  try {
    const authority = value.slice(value.indexOf("://") + 3).split(/[?/]/)[0];
    const host = decodeURIComponent(authority.slice(authority.indexOf("@") + 1));
    const url = new URL(value.replace(host, host.split(",")[0]));
    decodeURIComponent(url.username + url.password);
    // An unencoded `#` or `/` after digits parses, leaving the rest of the password here.
    return !`${url.pathname}${url.hash}`.includes("@");
  } catch {
    return false;
  }
}
