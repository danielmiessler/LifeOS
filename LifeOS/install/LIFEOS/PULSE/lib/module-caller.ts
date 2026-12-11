/**
 * module-caller — the caller check a Pulse module's own handler runs before it answers.
 *
 * pulse.ts runs the same gates ahead of all routing (lib/host-guard.ts). A module that serves
 * private records, or starts work, runs them again at its own door, so the module is safe on its
 * own: a handler reached through some other path, or a server wired without those gates, still
 * answers only these callers:
 *  - a process on this Mac: the socket peer is loopback, or Pulse is bound to loopback only
 *    (the default), in which case no other machine can open the socket at all;
 *  - under the LAN opt-in (LIFEOS_PULSE_BIND_ALL=1) a non-loopback peer only when its socket
 *    address is one of the principal's tailnet devices (lanCallerRefusal, with no
 *    self-authenticated exception). With LAN access on and no socket address supplied, the
 *    caller cannot be told apart from a LAN host, so the request is refused;
 *  - a request `tailscale serve --http` proxied in only with the principal's tailnet login, from
 *    one of the principal's devices, addressed to this machine's tailnet name (F28);
 *  - a Host header that is loopback or one of this machine's own names (anti-DNS-rebinding);
 *  - for a state-changing method, no cross-site browser origin (CSRF).
 *
 * Returns why the request is refused, or null when it may proceed. Read-only: it writes nothing.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { callerRefusal, isForbiddenCrossSiteWrite, isLoopbackPeer, lanCallerRefusal, ownTailnetAddresses } from "./host-guard.ts";
import { loadTailnetAccess, type TailnetAccess } from "./tailnet-identity.ts";

const DEFAULT_PORT = 31337;
let portCache: number | null = null;

/** Pulse's port, resolved the way pulse.ts resolves it: PULSE.toml `port`, else PULSE_PORT, else 31337. */
export function pulsePort(): number {
  if (portCache !== null) return portCache;
  let port: number | null = null;
  try {
    const parsed = Bun.TOML.parse(readFileSync(join(import.meta.dir, "..", "PULSE.toml"), "utf8")) as Record<string, unknown>;
    if (typeof parsed.port === "number" && Number.isInteger(parsed.port) && parsed.port > 0) port = parsed.port;
  } catch {
    // No readable PULSE.toml: fall through to the environment, as pulse.ts would fail to start anyway.
  }
  if (port === null) {
    const env = parseInt(process.env.PULSE_PORT ?? "", 10);
    port = Number.isInteger(env) && env > 0 ? env : DEFAULT_PORT;
  }
  portCache = port;
  return port;
}

export interface ModuleCallerOptions {
  port?: number;
  access?: TailnetAccess;
  /** LAN opt-in; defaults to LIFEOS_PULSE_BIND_ALL=1, the switch pulse.ts binds 0.0.0.0 on. */
  bindAll?: boolean;
  ownTailnet?: ReadonlySet<string>;
}

/** True when Pulse is opened to the LAN (pulse.ts binds 0.0.0.0 on exactly this value). */
export function lanAccessOn(): boolean {
  return (process.env.LIFEOS_PULSE_BIND_ALL ?? "").trim() === "1";
}

/**
 * `peerAddress` is the socket's remote address (Bun's server.requestIP). Omitted, it is unknown,
 * which is accepted only while Pulse is bound to loopback.
 */
export function moduleCallerRefusal(req: Request, peerAddress?: string | null, opts: ModuleCallerOptions = {}): string | null {
  const port = opts.port ?? pulsePort();
  const access = opts.access ?? loadTailnetAccess(port);
  const bindAll = opts.bindAll ?? lanAccessOn();
  const peerKnown = typeof peerAddress === "string" && peerAddress.trim() !== "";

  if (!peerKnown) {
    if (bindAll) return "forbidden: LAN access is on and the caller's socket address is unknown";
    // Loopback bind: only a process on this Mac can have opened this socket.
  } else if (!isLoopbackPeer(peerAddress)) {
    // A pathname no self-authenticated exception matches: every module route needs a device.
    const lan = lanCallerRefusal(req.headers, peerAddress, "", port, access, opts.ownTailnet ?? ownTailnetAddresses());
    if (lan) return lan;
  }

  const caller = callerRefusal(req.headers, port, access);
  if (caller) return caller;
  if (isForbiddenCrossSiteWrite(req, port, access.hosts)) return "forbidden: cross-site state-changing request";
  return null;
}

/** The 403 a module returns for a refused caller. */
export function callerRefusedResponse(reason: string): Response {
  return Response.json({ error: reason }, { status: 403 });
}
