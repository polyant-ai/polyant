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

const PRIVATE_IPV4_RANGES = [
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
];

function isPrivateIPv4(ip: string): boolean {
  return PRIVATE_IPV4_RANGES.some((pattern) => pattern.test(ip));
}

/** The eight 16-bit groups of an IPv6 address in any spelling, null when `host` is not one. */
function parseIPv6(host: string): number[] | null {
  if (!isIPv6(host)) return null;
  const hexOnly = host
    .replace(/%.*$/, "") // zone index
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
      [Number(a) * 256 + Number(b), Number(c) * 256 + Number(d)].map((group) => group.toString(16)).join(":"),
    );
  const [head, tail] = hexOnly.split("::").map((part) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16))));
  if (!tail) return head!;
  return [...head!, ...Array<number>(8 - head!.length - tail.length).fill(0), ...tail];
}

/**
 * The IPv4 addresses an IPv6 address leads to through a translator or a tunnel.
 * Connecting to it can reach them, so they meet the same rules as if written bare.
 */
function embeddedIPv4(groups: readonly number[]): string[] {
  const dotted = (at: number, mask = 0) =>
    [groups[at]! ^ mask, groups[at + 1]! ^ mask].flatMap((group) => [group >> 8, group & 0xff]).join(".");
  const startsWith = (...prefix: number[]) => prefix.every((group, i) => groups[i] === group);

  if (startsWith(0, 0, 0, 0, 0, 0xffff)) return [dotted(6)]; // IPv4-mapped ::ffff:0:0/96
  if (startsWith(0, 0, 0, 0, 0xffff, 0)) return [dotted(6)]; // IPv4-translated ::ffff:0:0:0/96
  if (startsWith(0x64, 0xff9b, 0, 0, 0, 0)) return [dotted(6)]; // NAT64 64:ff9b::/96
  if (startsWith(0x2002)) return [dotted(1)]; // 6to4 2002::/16
  if (startsWith(0x2001, 0)) return [dotted(2), dotted(6, 0xffff)]; // Teredo 2001::/32: server, client (inverted)
  return [];
}

function isBlockedIPv6(groups: readonly number[]): boolean {
  const first = groups[0]!;
  // The IPv4-compatible range ::/96, deprecated by RFC 4291, with :: and ::1 in
  // it. No public server lives there, and whether a connection is carried to
  // the embedded IPv4 address depends on the host's tunnel configuration, so
  // the whole range is refused.
  if (groups.slice(0, 6).every((group) => group === 0)) return true;
  if ((first & 0xfe00) === 0xfc00) return true; // Unique local fc00::/7, includes fd00:ec2::254 (AWS IPv6 IMDS)
  if ((first & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // Site-local fec0::/10, deprecated (RFC 3879)
  // Local-use NAT64 64:ff9b:1::/48 (RFC 8215) is not globally reachable, and
  // where it holds the IPv4 address depends on the prefix length its network
  // chose, so there is nothing to check: the whole range is refused.
  return first === 0x64 && groups[1] === 0xff9b && groups[2] === 1;
}

function normalizeIpLiteral(value: string): string {
  return value.replace(/^\[/, "").replace(/\]$/, "");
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

  if (BLOCKED_HOSTNAMES.has(normalized)) return true;

  const ipv6 = parseIPv6(normalized);
  const carried = ipv6 ? embeddedIPv4(ipv6) : [];
  if (carried.length > 0) return carried.some((address) => isBlockedHost(address));
  return ipv6 ? isBlockedIPv6(ipv6) : isPrivateIPv4(normalized);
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
