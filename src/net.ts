// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

/**
 * Outbound GET for connectors. Connection targets are URLs typed in by users, so this is the SSRF boundary:
 * addresses are validated at connect time (not just before it, which DNS rebinding would defeat), redirects are never
 * followed, and responses are size-capped.
 */
export type HttpGet = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: string; location?: string }>;

/** Outbound POST with the same protections as HttpGet. Used for webhooks, whose URLs are typed in by users. */
export type HttpPost = (url: string, body: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>;

export class BlockedAddressError extends Error {
  constructor(host: string, ip: string) {
    super(`refusing to connect to ${host}: it resolves to a private or reserved address (${ip})`);
    this.name = "BlockedAddressError";
  }
}

function v4Private(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** The 16 bytes of an IPv6 address, or null if it is not a well-formed one. Handles `::` and a dotted IPv4 tail. */
function ipv6Bytes(ip: string): number[] | null {
  let v = ip.toLowerCase();
  const zone = v.indexOf("%");
  if (zone >= 0) v = v.slice(0, zone);
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (tail) {
    const q = tail[2]!.split(".").map(Number);
    if (q.some((n) => n > 255)) return null;
    v = `${tail[1]}${((q[0]! << 8) | q[1]!).toString(16)}:${((q[2]! << 8) | q[3]!).toString(16)}`;
  }
  const halves = v.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === "" ? [] : h.split(":"));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = halves.length === 1 ? head : [...head, ...new Array<string>(missing).fill("0"), ...rest];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 255);
  }
  return out.length === 16 ? out : null;
}

/**
 * True for anything that must never be reached from here: private, loopback, link-local, multicast and reserved addresses,
 * including IPv6 forms that carry an IPv4 address inside (mapped ::ffff:a.b.c.d, compatible ::a.b.c.d, NAT64 64:ff9b::/96 and
 * 6to4 2002::/16, IPv4-translated ::ffff:0:0:0/96), in hex or dotted notation, plus special-purpose IPv6 ranges no public host uses. Anything that is not an IP at all is treated as unsafe.
 */
export function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return v4Private(a, b);
  }
  if (kind === 6) {
    const x = ipv6Bytes(ip);
    if (!x) return true;
    const zeros = (from: number, to: number) => x.slice(from, to).every((n) => n === 0);
    if (zeros(0, 15) && (x[15] === 0 || x[15] === 1)) return true; // :: and ::1
    // an IPv4 address inside: judge it as that IPv4 address
    if (zeros(0, 10) && x[10] === 0xff && x[11] === 0xff) return v4Private(x[12]!, x[13]!); // ::ffff:0:0/96
    if (zeros(0, 12)) return v4Private(x[12]!, x[13]!); // ::/96 (IPv4-compatible)
    if (x[0] === 0 && x[1] === 0x64 && x[2] === 0xff && x[3] === 0x9b && zeros(4, 12)) return v4Private(x[12]!, x[13]!); // 64:ff9b::/96 (NAT64)
    if (x[0] === 0x20 && x[1] === 0x02) return v4Private(x[2]!, x[3]!); // 2002::/16 (6to4)
    if (zeros(0, 8) && x[8] === 0xff && x[9] === 0xff && x[10] === 0 && x[11] === 0) return v4Private(x[12]!, x[13]!); // ::ffff:0:0:0/96 (IPv4-translated)
    if (x[0] === 0 && x[1] === 0x64 && x[2] === 0xff && x[3] === 0x9b && x[4] === 0 && x[5] === 1) return true; // 64:ff9b:1::/48 (local-use NAT64: reserved)
    if (x[0] === 0x20 && x[1] === 0x01 && x[2] === 0 && x[3] === 0) return true; // 2001::/32 (Teredo: hides an IPv4 address)
    if (x[0] === 0x20 && x[1] === 0x01 && x[2] === 0x0d && x[3] === 0xb8) return true; // 2001:db8::/32 (documentation)
    if (x[0] === 0x01 && zeros(1, 8)) return true; // 100::/64 (discard-only)
    return (x[0]! & 0xfe) === 0xfc || (x[0] === 0xfe && (x[1]! & 0xc0) === 0x80) || (x[0] === 0xfe && (x[1]! & 0xc0) === 0xc0) || x[0] === 0xff;
  }
  return true; // not an IP at all: treat as unsafe
}

export interface SafeGetOptions {
  /** Allow loopback and private addresses and plain http. For local development and tests only. */
  allowPrivate: boolean;
  timeoutMs?: number;
  /** Hard limit for the whole request, however slowly the other side drips data. Default three times timeoutMs. */
  totalTimeoutMs?: number;
  maxBytes?: number;
  lookup?: typeof dns.lookup;
}

export function createSafeGet(opts: SafeGetOptions): HttpGet {
  const request = createSafeRequest(opts);
  return (url, headers) => request("GET", url, headers);
}

export function createSafePost(opts: SafeGetOptions): HttpPost {
  const request = createSafeRequest(opts);
  return async (url, body, headers) => {
    const r = await request("POST", url, { "Content-Type": "application/json", ...headers }, body);
    return { status: r.status, body: r.body };
  };
}

function createSafeRequest(opts: SafeGetOptions): (method: "GET" | "POST", url: string, headers: Record<string, string>, body?: string) => Promise<{ status: number; body: string; location?: string }> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? timeoutMs * 3;
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const realLookup = opts.lookup ?? dns.lookup;

  // Validates every address the hostname resolves to, at the moment the socket is opened.
  const guardedLookup = ((hostname: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
    realLookup(hostname, { ...options, all: true }, (err: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => {
      if (err) return cb(err);
      if (!opts.allowPrivate) {
        const bad = addrs.find((a) => isPrivateIp(a.address));
        if (bad) return cb(new BlockedAddressError(hostname, bad.address));
      }
      if (options.all) return cb(null, addrs);
      const first = addrs[0];
      return first ? cb(null, first.address, first.family) : cb(new Error(`no address for ${hostname}`));
    });
  }) as unknown as typeof dns.lookup;

  return (method, rawUrl, headers, payload) =>
    new Promise((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(rawUrl);
      } catch {
        return reject(new Error("invalid URL"));
      }
      if (url.protocol !== "https:" && !(opts.allowPrivate && url.protocol === "http:")) return reject(new Error("only https:// sites can be connected"));
      if (url.username || url.password) return reject(new Error("credentials in the URL are not allowed"));
      // Node does not call lookup for a literal IP address, so check it here.
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      if (!opts.allowPrivate && isIP(literal) && isPrivateIp(literal)) return reject(new BlockedAddressError(url.hostname, literal));
      let settled = false;
      const done = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.request(url, { method, headers: { "User-Agent": "Groundvolume/0.1 (connector)", Accept: "application/json", ...(payload !== undefined ? { "Content-Length": String(Buffer.byteLength(payload)) } : {}), ...headers }, lookup: guardedLookup, timeout: timeoutMs }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > maxBytes) {
            const err = new Error(`response larger than ${maxBytes} bytes`);
            done(() => reject(err));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(d);
        });
        res.on("end", () => done(() => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ...(typeof res.headers.location === "string" ? { location: res.headers.location } : {}) })));
        res.on("error", (e) => done(() => reject(e)));
      });
      // the socket timeout only fires on silence: a hard deadline stops a receiver that sends one byte at a time
      const deadline = setTimeout(() => {
        const err = new Error(`took longer than ${totalTimeoutMs} ms`);
        done(() => reject(err));
        req.destroy();
      }, totalTimeoutMs);
      req.on("close", () => clearTimeout(deadline));
      req.on("timeout", () => {
        const err = new Error(`timed out after ${timeoutMs} ms`);
        done(() => reject(err));
        req.destroy();
      });
      req.on("error", (e) => done(() => reject(e)));
      req.end(payload);
    });
}
