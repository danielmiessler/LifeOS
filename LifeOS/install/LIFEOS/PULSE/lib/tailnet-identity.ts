// Tailnet caller identity: the checks that decide whether a request that came through
// `tailscale serve --http` is the principal, on one of the principal's own devices, dialling
// one of this machine's own names. One copy, used by Pulse (lib/host-guard.ts) and by the
// remote-terminal web bridge (HerdrBridge/lib.ts re-exports these three), so the two cannot drift.
//
// Why `--http` and never `--tcp`: HTTP serve proxies each request and adds the caller's
// identity (Tailscale-User-Login, cleared first so a client cannot squat it) and tailnet IP
// (X-Forwarded-For, replaced, never appended: a forged value is overwritten by serve).
// TCP serve forwards raw bytes, so a tailnet caller reaches
// the loopback listener exactly as a local process does, with nothing that tells them apart.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getLifeosDir } from "../../TOOLS/Paths";

/** Tailscale serve sets this header from the caller's node identity. */
export function identityOk(headers: Headers, principalLogin: string): boolean {
  const login = headers.get("tailscale-user-login");
  return !!principalLogin && !!login && login.toLowerCase() === principalLogin.toLowerCase();
}

/**
 * Every device on the tailnet shares the principal's login, a server included, so the
 * login alone admits too much. Tailscale serve overwrites X-Forwarded-For with the
 * caller's tailnet IP (a forged value was observed replaced), so it names the device.
 * A request with no X-Forwarded-For never passed serve: the listener is loopback-only,
 * so it came from a local process, which is already trusted.
 */
export function deviceOk(headers: Headers, allowedIps: ReadonlySet<string>): boolean {
  const xff = headers.get("x-forwarded-for");
  if (xff === null) return true;
  const ip = xff.trim().toLowerCase();
  return !ip.includes(",") && allowedIps.has(ip);
}

/** Host must be one of the listener's own names; blocks DNS rebinding. */
export function hostOk(headers: Headers, allowedHosts: ReadonlySet<string>): boolean {
  const host = headers.get("host")?.toLowerCase();
  return !!host && allowedHosts.has(host);
}

/** Who may call Pulse through `tailscale serve --http`, and by which names. */
export interface TailnetAccess {
  /** The principal's Tailscale login; empty means no tailnet caller is accepted. */
  principalLogin: string;
  /** Tailnet IPs of the principal's own devices (phones, tablets, Macs), lower-cased. */
  deviceIps: ReadonlySet<string>;
  /** `name:port` Host values a tailnet caller may send: this machine's MagicDNS names on Pulse's port. */
  hosts: ReadonlySet<string>;
  /** Why the access list cannot admit anyone, when it cannot; null when it loaded whole. */
  problem: string | null;
}

export const NO_TAILNET_ACCESS: TailnetAccess = {
  principalLogin: "",
  deviceIps: new Set(),
  hosts: new Set(),
  problem: "no tailnet access list loaded",
};

/**
 * The access list is the one the remote-terminal web bridge keeps: `HerdrBridge/manage.ts install` records
 * the principal's login, the allowed devices (phones, tablets and Macs, never servers) and this
 * machine's MagicDNS names into this file, so one command keeps both listeners current. An install
 * without the bridge can write the same three keys by hand. Absent or unreadable, every tailnet
 * caller is refused and local callers are unaffected.
 */
export function tailnetAccessPath(): string {
  return join(getLifeosDir(), "USER/CONFIG/herdr-bridge.json");
}

/** Strips a `:port` from `name:port`; bracketed IPv6 and bare names come back unchanged. */
function hostName(hostPort: string): string {
  const h = hostPort.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  const i = h.lastIndexOf(":");
  return i > 0 ? h.slice(0, i) : h;
}

/**
 * Builds Pulse's access list from the bridge config's JSON. `publicHosts` carry the bridge's own
 * port (`box.tailnet.ts.net:8443`); Pulse keeps the names and puts its own port on them.
 */
export function parseTailnetAccess(raw: unknown, port: number): TailnetAccess {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...NO_TAILNET_ACCESS, problem: "tailnet access file is not a JSON object" };
  }
  const c = raw as Record<string, unknown>;
  const principalLogin = typeof c.principalLogin === "string" ? c.principalLogin.trim() : "";
  const deviceIps = new Set<string>();
  if (Array.isArray(c.allowedDevices)) {
    for (const d of c.allowedDevices) {
      const ips = (d as { ips?: unknown } | null)?.ips;
      if (!Array.isArray(ips)) continue;
      for (const ip of ips) if (typeof ip === "string" && ip.trim()) deviceIps.add(ip.trim().toLowerCase());
    }
  }
  const hosts = new Set<string>();
  if (Array.isArray(c.publicHosts)) {
    for (const h of c.publicHosts) {
      if (typeof h !== "string") continue;
      const name = hostName(h);
      if (name) hosts.add(`${name}:${port}`);
    }
  }
  const problem = !principalLogin
    ? "tailnet access file has no principalLogin"
    : deviceIps.size === 0
      ? "tailnet access file lists no allowed devices"
      : hosts.size === 0
        ? "tailnet access file lists no publicHosts"
        : null;
  return { principalLogin, deviceIps, hosts, problem };
}

const ACCESS_TTL_MS = 30_000;
let accessCache: { at: number; port: number; path: string; access: TailnetAccess } | null = null;

/**
 * The current access list, re-read at most every 30 s so a re-run of `manage.ts install` (a new
 * phone) takes effect without a Pulse restart. Fails closed: any read or parse error yields an
 * empty list, which refuses every tailnet caller.
 */
export function loadTailnetAccess(port: number, path: string = tailnetAccessPath()): TailnetAccess {
  const now = Date.now();
  if (accessCache && accessCache.port === port && accessCache.path === path && now - accessCache.at < ACCESS_TTL_MS) {
    return accessCache.access;
  }
  let access: TailnetAccess;
  try {
    access = parseTailnetAccess(JSON.parse(readFileSync(path, "utf8")), port);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    access = {
      ...NO_TAILNET_ACCESS,
      problem: code === "ENOENT" ? `no tailnet access file at ${path}` : `tailnet access file unreadable: ${String(err)}`,
    };
  }
  accessCache = { at: now, port, path, access };
  return access;
}
