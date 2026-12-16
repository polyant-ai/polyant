// SPDX-License-Identifier: AGPL-3.0-or-later

import { lookup } from "dns/promises";
import { isIP, isIPv6 } from "net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.azure.internal",
  "metadata.azure.com",       // Azure IMDS public-facing hostname
  "metadata.oracle.internal",
  "169.254.169.254",          // Link-local IMDS (AWS/GCP/Azure IPv4)
]);

const PRIVATE_IP_RANGES = [
  // RFC 1122 / RFC 5735 — well-known private / special ranges
  /^127\./,                                                           // Loopback
  /^10\./,                                                            // RFC 1918 Class A
  /^172\.(1[6-9]|2\d|3[01])\./,                                      // RFC 1918 Class B
  /^192\.168\./,                                                      // RFC 1918 Class C
  /^169\.254\./,                                                      // Link-local (APIPA / IMDS)
  // RFC 1122 "this network" 0.0.0.0/8: 0.0.0.0 reaches the local host, and
  // Linux routes the rest of the range like any unicast address, so where it
  // lands depends on the network the engine runs in.
  /^0\./,
  // RFC 6598 — Shared Address Space (100.64.0.0/10), used by ISPs/cloud internally
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  // RFC 6890 — IETF Protocol Assignments (192.0.0.0/24)
  /^192\.0\.0\./,
  // RFC 5737 — Documentation / TEST-NET ranges (not routable)
  /^192\.0\.2\./,                                                     // TEST-NET-1
  /^198\.51\.100\./,                                                  // TEST-NET-2
  /^203\.0\.113\./,                                                   // TEST-NET-3
  // RFC 2544 — Benchmarking (198.18.0.0/15)
  /^198\.1[89]\./,
  // RFC 1112 — Reserved / Class E (240.0.0.0/4, includes 255.255.255.255)
  /^(24[0-9]|25[0-5])\./,
  // IPv6
  /^::$/,                                                             // Unspecified
  /^0:0:0:0:0:0:0:0$/,                                                // Unspecified, long form
  /^::1$/,                                                            // Loopback
  /^0:0:0:0:0:0:0:1$/,                                                // Loopback, long form
  /^f[cd][0-9a-f]{2}:/i,                                              // Unique local fc00::/7 (fc00–fdff) — includes fd00:ec2::254 (AWS/Azure IPv6 IMDS)
  /^fe[89ab][0-9a-f]:/i,                                              // Link-local fe80::/10 (fe80–febf)
  // IPv4-mapped IPv6 — block the same IPv4 ranges when expressed as ::ffff:a.b.c.d
  /^::ffff:(?:127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|192\.0\.[02]\.|198\.51\.100\.|203\.0\.113\.)/,
];

function isPrivateIP(ip: string): boolean {
  return PRIVATE_IP_RANGES.some((pattern) => pattern.test(ip));
}

/**
 * Whether `host` is an IPv6 address in ::/96, the IPv4-compatible range RFC
 * 4291 deprecated (`::a.b.c.d`, written `::7f00:1` once normalized). No public
 * server lives there, and whether a connection to it is carried to the embedded
 * IPv4 address depends on the host's tunnel configuration, so the whole range
 * is refused, in every spelling (`::` and `::1` are in it too).
 */
function isIPv4CompatibleIPv6(host: string): boolean {
  if (!isIPv6(host)) return false;
  const [head = "", tail = ""] = host.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const tailGroups = groups(tail);
  // A dotted IPv4 tail fills the last two groups.
  const tailCount = tailGroups.length + (tail.includes(".") ? 1 : 0);
  const all = host.includes("::")
    ? [...groups(head), ...Array<string>(8 - groups(head).length - tailCount).fill("0"), ...tailGroups]
    : groups(head);
  return all.slice(0, 6).every((group) => /^0{1,4}$/.test(group));
}

function normalizeIpLiteral(value: string): string {
  return value.replace(/^\[/, "").replace(/\]$/, "");
}

/**
 * The embedded IPv4 address of an IPv4-mapped IPv6 host, in the dotted form
 * (`::ffff:a.b.c.d`) or the hex form `new URL().hostname` normalizes it to
 * (`::ffff:7f00:1`). Null when `host` is not IPv4-mapped.
 */
function extractIPv4MappedAddress(host: string): string | null {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (dotted) return dotted[1]!;

  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!hex) return null;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * The ONE denylist: a hostname or address we refuse to reach, whether it came
 * from a config field or from a DNS answer.
 *
 * It lives here rather than beside each caller because a second copy is a
 * WEAKER copy — the MCP URL guard had its own and was missing the cloud
 * metadata hostnames, CGNAT, 192.0.0.0/24, TEST-NET and 240.0.0.0/4, so a URL
 * that `httpRequest`/`curl` rejected was accepted there and then contacted on
 * every turn.
 */
export function isBlockedHost(host: string): boolean {
  const normalized = normalizeIpLiteral(host).replace(/\.$/, "").toLowerCase();

  // Unwrap an IPv4-mapped IPv6 host and re-check it as IPv4, so
  // "[::ffff:169.254.169.254]" and its hex-normalized twin meet the same rules
  // as a bare "169.254.169.254".
  const mapped = extractIPv4MappedAddress(normalized);
  if (mapped) return isBlockedHost(mapped);

  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return isIPv4CompatibleIPv6(normalized) || isPrivateIP(normalized);
}


export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Validate that a URL is safe to fetch (not targeting internal/private resources).
 * Returns the first safe resolved IP so callers can pin it (avoids DNS rebinding TOCTOU).
 * Throws if the URL is blocked.
 */
export async function assertSafeUrl(url: URL): Promise<ResolvedAddress> {
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`Blocked: protocol ${url.protocol} not allowed`);
  }

  const hostname = normalizeIpLiteral(url.hostname.toLowerCase());

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new Error(`Blocked: hostname "${url.hostname}" not allowed`);
  }

  // Check if hostname is a literal private IP
  if (isBlockedHost(hostname)) {
    throw new Error(`Blocked: private/reserved IP "${url.hostname}"`);
  }

  const family = isIP(hostname);
  if (family === 4 || family === 6) return { address: hostname, family };

  // DNS resolution check: hostname might resolve to a private IP.
  // Fail closed if DNS cannot be resolved so fetch() cannot bypass this guard.
  try {
    const resolved = await lookup(url.hostname, { all: true, verbatim: true });
    const addresses = Array.isArray(resolved) ? resolved : [resolved];

    if (addresses.length === 0) {
      throw new Error(`Blocked: unable to resolve hostname "${url.hostname}"`);
    }

    for (const { address } of addresses) {
      if (isBlockedHost(address)) {
        throw new Error(`Blocked: "${url.hostname}" resolves to private IP ${address}`);
      }
    }

    // Return the first safe address so callers can pin it for fetch
    const first = addresses[0]!;
    return { address: first.address, family: first.family as 4 | 6 };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Blocked:")) throw err;
    // The message stays deliberately generic (it must not leak resolver
    // internals to a caller), but `cause` keeps the real reason for the logs.
    throw new Error(`Blocked: unable to resolve hostname "${url.hostname}"`, { cause: err });
  }
}

/**
 * Build a pinned DNS lookup function compatible with Node net.LookupFunction.
 * Used with undici Agent connect options to ensure the same IP validated by
 * assertSafeUrl is used for the actual connection (eliminates DNS rebinding TOCTOU).
 *
 * Supports both callback signatures:
 *  - `options.all === true` → callback(null, [{address, family}])
 *  - `options.all !== true` → callback(null, address, family)
 *
 * undici v6+ always passes `options.all = true`. Without the array branch, the
 * stack interprets the bare string as the addresses array and bails with
 * `Invalid IP address: undefined` deep in net.connect.
 */
type LookupAllCallback = (err: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void;
type LookupSingleCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
type LookupOptions = { family?: number; all?: boolean; hints?: number };

export function pinnedLookup(
  resolved: ResolvedAddress,
): (hostname: string, options: LookupOptions, callback: LookupAllCallback | LookupSingleCallback) => void {
  return (_hostname, options, callback) => {
    if (options?.all) {
      (callback as LookupAllCallback)(null, [{ address: resolved.address, family: resolved.family }]);
    } else {
      (callback as LookupSingleCallback)(null, resolved.address, resolved.family);
    }
  };
}
