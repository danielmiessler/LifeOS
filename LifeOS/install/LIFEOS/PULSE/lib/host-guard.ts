import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { networkInterfaces } from "node:os";
import { deviceOk, hostOk, identityOk, type TailnetAccess } from "./tailnet-identity.ts";

const NO_HOSTS: ReadonlySet<string> = new Set();

/**
 * host-guard — anti-DNS-rebinding Host-header allowlist for the loopback Pulse server.
 *
 * Loopback binding alone does NOT protect a browser-triggerable service: a malicious page
 * the user visits can DNS-rebind its own hostname to 127.0.0.1 and drive Pulse's routes as
 * same-origin. The defence is a Host-header check — a real loopback client always sends
 * `Host: 127.0.0.1[:port]` or `localhost[:port]`; a rebinding attack sends the attacker's
 * hostname. We reject anything that isn't loopback. (Pattern from T3MP3ST src/server.ts:245-253.)
 *
 * A loopback name passes on ANY port (ISA ISC-574). A port forwarder (Rex forwarding, ssh -L)
 * keeps the name and listens on whichever local port is free, so the browser sends
 * `Host: localhost:<that port>`. The name is the defence: a rebinding page sends its own
 * hostname and can never send one of these. Aliases and tailnet addresses keep the port check.
 *
 * Three deliberate carve-outs:
 *  - a missing/empty Host header is ALLOWED — header-less local CLIs (the menu-bar app,
 *    `curl localhost:PORT/notify`) legitimately omit it, exactly like T3MP3ST's carve-out.
 *  - when the server is bound to all interfaces (LIFEOS_PULSE_BIND_ALL=1, an explicit opt-in
 *    for phone/fleet LAN access), a non-loopback peer is not held to this check, because LAN clients
 *    send a non-loopback Host by design (lanCallerRefusal holds that peer instead); a loopback peer
 *    still is (loopbackPeerRefusal).
 *  - LIFEOS_PULSE_EXTRA_HOSTS (comma-separated) lets a user allow their own trusted
 *    /etc/hosts aliases that resolve to 127.0.0.1 (e.g. `lifeos`), so `http://lifeos:PORT` works.
 *    Opt-in, empty by default, and the port check below still applies. It slightly widens
 *    the rebinding surface to those exact names, so keep it to aliases only you control.
 *
 * The 127 match is a FULL DOTTED QUAD (`^127(?:\.\d{1,3}){3}$`), never a `/^127\./` prefix —
 * a prefix would let `127.0.0.1.evil.com` through, which is the exact rebinding shape.
 */
/**
 * This machine's own Tailscale addresses (IPv4 100.64.0.0/10, IPv6 fd7a:115c:a1e0::/48),
 * read from the local interfaces. Pulse stays bound to loopback; remote reach comes from
 * `tailscale serve`. A literal IP Host is not a rebinding shape (a rebinding page sends its
 * own hostname), so allowing our own tailnet IPs is safe. Under `serve --http` a tailnet
 * caller is held to tailnetCallerRefusal below instead, and HTTP serve answers only to the
 * MagicDNS name, so these addresses matter only to a local process that dials them.
 * Cached briefly: interfaces rarely move.
 */
const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}$/;
const TAILNET_V6 = /^fd7a:115c:a1e0:/i;
let tailnetCache: { at: number; addrs: Set<string> } | null = null;

export function ownTailnetAddresses(): Set<string> {
  if (tailnetCache && Date.now() - tailnetCache.at < 30_000) return tailnetCache.addrs;
  const addrs = new Set<string>();
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const { address } of list ?? []) {
        if (TAILNET_V4.test(address)) addrs.add(address);
        else if (TAILNET_V6.test(address)) addrs.add(`[${address.toLowerCase()}]`);
      }
    }
  } catch {
    // no interface list → no tailnet hosts allowed (fail closed)
  }
  tailnetCache = { at: Date.now(), addrs };
  return addrs;
}

function extraAllowedHosts(): string[] {
  const raw = process.env.LIFEOS_PULSE_EXTRA_HOSTS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Cross-site write guard (CSRF) for state-changing methods. GHSA-g73h-9j7m-5c5w, @elhoim; GHSA-675w-3cqc-fx66, @swizzls
 *
 * The Host check above stops DNS rebinding but NOT a plain cross-origin POST: a page on
 * any site can fire `fetch('http://127.0.0.1:PORT/api/...', {method:'POST', body:'{...}'})`.
 * A string body is text/plain — a CORS-safelisted type, so no preflight runs, the browser
 * sends the request with `Host: 127.0.0.1:PORT` (passes the loopback guard), and the side
 * effect fires even though the response stays opaque. This gate closes that class for every
 * state-changing route in one place.
 *
 * Decision order, fail-closed for browsers and invisible to local CLIs:
 *  - GET/HEAD/OPTIONS pass — reads carry no side effect by contract.
 *  - `Sec-Fetch-Site: same-origin`/`none` pass; any other value (cross-site, and same-site,
 *    which is what another local port's page sends) is rejected — only Pulse's own pages
 *    may drive Pulse's writes.
 *  - Otherwise an `Origin` header must be OUR origin: loopback host AND our port (the same
 *    isLoopbackHostHeader used for Host, so EXTRA_HOSTS aliases and this machine's tailnet
 *    names in `tailnetHosts` keep working).
 *  - No Origin and no Sec-Fetch-Site → non-browser local client (curl, MenuBar, launchd
 *    jobs, the voice tunnel) — allowed, same carve-out as the header-less Host rule.
 */
export function isForbiddenCrossSiteWrite(req: Request, port: number, tailnetHosts: ReadonlySet<string> = NO_HOSTS): boolean {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;

  const sfs = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (sfs) return sfs !== "same-origin" && sfs !== "none";

  const origin = req.headers.get("origin")?.trim();
  if (origin && origin !== "null") {
    try {
      const u = new URL(origin);
      // Pulse's own origin always carries its explicit non-default port; an Origin
      // without one (e.g. http://localhost = port 80) is some other local app's page.
      if (!u.port || parseInt(u.port, 10) !== port) return true;
      return !isLoopbackHostHeader(u.host, port, tailnetHosts);
    } catch {
      return true; // malformed Origin from a browser — reject
    }
  }
  if (origin === "null") return true; // sandboxed/opaque browser context — reject

  return false; // header-less local client
}

/**
 * `tailnetHosts` holds this machine's MagicDNS names on Pulse's port (`name:port`, from
 * TailnetAccess.hosts). They are ours, so a rebinding page can never send one; under
 * `tailscale serve --http` they are the Host a tailnet caller's browser sends.
 */
export function isLoopbackHostHeader(
  hostHeader: string | null | undefined,
  port: number,
  tailnetHosts: ReadonlySet<string> = NO_HOSTS,
): boolean {
  if (!hostHeader || !hostHeader.trim()) return true; // header-less local CLI — allowed
  const h = hostHeader.trim().toLowerCase();
  if (tailnetHosts.has(h)) return true; // this machine's own tailnet name on Pulse's port

  // Split host and optional :port. IPv6 literals are bracketed: [::1]:PORT.
  let bare: string;
  let portPart: string | null = null;
  const v6 = h.match(/^(\[[^\]]+\])(?::(\d+))?$/);
  if (v6) {
    bare = v6[1];
    portPart = v6[2] ?? null;
  } else {
    const m = h.match(/^([^:]+)(?::(\d+))?$/);
    if (!m) return false;
    bare = m[1];
    portPart = m[2] ?? null;
  }

  // observer.localhost is the always-projected observer address (Pulse ISA F73, ISC-1439): a *.localhost name the
  // browser resolves to loopback itself, so a rebinding page can never send it as its own Host.
  const isLoopbackName =
    bare === "localhost" ||
    bare === "observer.localhost" ||
    /^127(?:\.\d{1,3}){3}$/.test(bare) || // full quad, NOT a 127. prefix
    bare === "[::1]" ||
    bare === "::1";
  // A loopback name passes on any port: a forwarder listens on whichever local port is free.
  if (isLoopbackName) return true;

  const isTrustedAlias =
    extraAllowedHosts().includes(bare) || // user-trusted local aliases (opt-in)
    ownTailnetAddresses().has(bare); // this machine's own tailnet IPs (via tailscale serve)
  if (!isTrustedAlias) return false;

  // An alias or a tailnet address that carries a port must carry ours (absent port is fine).
  if (portPart !== null && parseInt(portPart, 10) !== port) return false;
  return true;
}

/**
 * Tailnet caller gate (Pulse ISA F28, ISC-626): a request that came through `tailscale serve
 * --http` reaches no route, read or write, unless it dialled this machine's own tailnet name,
 * carries the principal's Tailscale login, and comes from one of the principal's own devices.
 * Returns why it is refused, or null when it may proceed.
 *
 * Every route is held, not only POST and friends, because a GET that starts work would
 * otherwise pass; the principal's devices carry the identity, so their pages are unchanged.
 *
 * X-Forwarded-For is how a serve-proxied request is told apart: HTTP serve always sets it
 * (replacing any value the client sent), and Pulse listens on loopback only, so a request
 * without it came from a process on this Mac (a CLI, a hook, a Rex port forward) and is
 * left to the Host and cross-site checks. The Cloudflare tunnel also sets the header; its
 * sentinel-Host requests are confined to the bearer-authenticated voice paths before this
 * gate runs, so pulse.ts does not call it for them.
 *
 * Honest only under `serve --http`: `serve --tcp` forwards raw bytes with no header, so a
 * tailnet caller then looks exactly like a local process and this gate cannot see it.
 */
export function tailnetCallerRefusal(headers: Headers, access: TailnetAccess): string | null {
  if (!headers.has("x-forwarded-for")) return null; // never passed serve: a local process
  if (!access.principalLogin || access.deviceIps.size === 0 || access.hosts.size === 0) {
    return "forbidden: no tailnet access list on this machine, so no tailnet caller is accepted";
  }
  if (!hostOk(headers, access.hosts)) return "forbidden: tailnet request not addressed to this machine's tailnet name";
  if (!identityOk(headers, access.principalLogin)) return "forbidden: not the principal's tailnet identity";
  if (!deviceOk(headers, access.deviceIps)) return "forbidden: device not on the allowed list";
  return null;
}

/**
 * True when a socket peer address is this machine's loopback. An absent address (unix socket,
 * in-process request) counts as local. IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is unwrapped, and
 * the 127 match is a full dotted quad, never a prefix.
 */
export function isLoopbackPeer(address: string | null | undefined): boolean {
  if (!address) return true; // no socket address (unix socket, in-process request) — local
  const a = address.trim().toLowerCase().replace(/^::ffff:/, "");
  return a === "::1" || /^127(?:\.\d{1,3}){3}$/.test(a);
}

/** A socket peer address in the form the access list stores: lower-case, IPv4-mapped unwrapped, no zone id. */
function normalizePeer(address: string): string {
  return address.trim().toLowerCase().replace(/^::ffff:(?=\d)/, "").replace(/%.*$/, "");
}

/**
 * Routes a LAN caller may reach with no identity because the handler authenticates the request
 * itself: the Siri turn checks its bearer token before it reads the body (modules/siri.ts).
 * Exact paths, never prefixes, so nothing that falls through a prefix reaches another handler.
 */
const SELF_AUTHENTICATED_PATHS: ReadonlySet<string> = new Set(["/api/siri/turn"]);

/**
 * LAN caller gate, for `LIFEOS_PULSE_BIND_ALL=1` only (RC 9.3.403.0 review: under the LAN opt-in
 * the dashboard API, Socrates and every sibling handler answered any LAN host). Returns why a
 * request is refused, or null. Loopback peers get null here; pulse.ts holds them to the tailnet
 * gate as before.
 *
 * Pulse has no sign-in, and a LAN peer's headers come straight from that peer, so no header can
 * name it. The one identity Pulse already has that a LAN peer cannot forge is its socket address
 * on the tailnet: WireGuard binds a tailnet source IP to that device's node key, and this Mac
 * answers a tailnet IP through the Tailscale interface, so a spoofed source never completes the
 * TCP handshake. So a non-loopback peer passes only when:
 *  - this Mac holds a tailnet address right now (`ownTailnet`), and
 *  - the peer is one of the principal's allowed devices in the shared access list
 *    (lib/tailnet-identity.ts, the list the serve gate uses), or this machine's own
 *    tailnet address, and
 *  - the Host is one of ours (isLoopbackHostHeader), so a rebinding page in the principal's own
 *    phone browser is still refused.
 * Every other LAN caller is refused on every route, pages and static files included, except the
 * exact self-authenticating paths above. Default deny, so a module added later is covered too.
 */
export function lanCallerRefusal(
  headers: Headers,
  peerAddress: string | null | undefined,
  pathname: string,
  port: number,
  access: TailnetAccess,
  ownTailnet: ReadonlySet<string> = ownTailnetAddresses(),
): string | null {
  if (isLoopbackPeer(peerAddress)) return null; // a process on this Mac or a local proxy: the loopback gates apply
  const peer = normalizePeer(peerAddress as string);
  const ownAddress = ownTailnet.has(peer) || ownTailnet.has(`[${peer}]`);
  const listedDevice = !!access.principalLogin && access.hosts.size > 0 && access.deviceIps.has(peer);
  if (ownTailnet.size > 0 && (ownAddress || listedDevice)) {
    if (!isLoopbackHostHeader(headers.get("host"), port, access.hosts)) return "forbidden: non-loopback Host header";
    return null;
  }
  if (SELF_AUTHENTICATED_PATHS.has(pathname)) return null;
  return "forbidden: LAN caller is not one of the principal's tailnet devices";
}

/**
 * Everything pulse.ts asks of a request's caller in the default loopback-bind mode, in order:
 * the tailnet gate first, so a forged loopback Host cannot carry a tailnet caller past it, then
 * the anti-rebinding Host check. Returns why the request is refused, or null.
 */
export function callerRefusal(headers: Headers, port: number, access: TailnetAccess): string | null {
  const tailnet = tailnetCallerRefusal(headers, access);
  if (tailnet) return tailnet;
  if (!isLoopbackHostHeader(headers.get("host"), port, access.hosts)) return "forbidden: non-loopback Host header";
  return null;
}

/**
 * The gate a request from a loopback socket runs, in either bind mode. Pulse is reachable from a
 * loopback socket by a local process, by `tailscale serve` and by a page in the principal's own
 * browser that DNS-rebinds its hostname to 127.0.0.1, so a loopback peer is held to callerRefusal
 * (tailnet identity, then the Host allowlist) whether or not the LAN opt-in is on.
 *
 * Under the LAN opt-in a non-loopback peer is not judged here: lanCallerRefusal, which runs first,
 * already holds it to the principal's tailnet devices and to one of our Host names, and a LAN
 * client sends a non-loopback Host by design. Returns why the request is refused, or null.
 */
export function loopbackPeerRefusal(
  headers: Headers,
  peerAddress: string | null | undefined,
  bindAll: boolean,
  port: number,
  access: TailnetAccess,
): string | null {
  if (bindAll && !isLoopbackPeer(peerAddress)) return null;
  return callerRefusal(headers, port, access);
}
