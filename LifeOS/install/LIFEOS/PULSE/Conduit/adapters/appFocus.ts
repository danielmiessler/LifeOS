/**
 * app-focus adapter — the foreground application at poll time.
 *
 * Uses `/usr/bin/lsappinfo` via execFile (argument arrays, never a shell string — no
 * interpolation, per the security protocol): `lsappinfo front` for the front app's ASN,
 * then `lsappinfo info -only name <ASN>`. Captures the app NAME only, no window title
 * (window titles need Screen Recording permission; deferred to v1.1). Cheap: two short
 * lsappinfo calls per poll. Never throws — returns [] on any failure.
 *
 * Why lsappinfo and not osascript: asking System Events for the frontmost process needs
 * the macOS Automation permission. Under launchd that prompt names `bun`, so granting it
 * lets every bun process script System Events; until it is answered the call times out
 * and app-focus turns itself off. lsappinfo reads the same display name from Launch
 * Services with no permission at all (public PR #3226, @asdf8675309). The locked screen
 * reports as `loginwindow`, which is no time in any app, so it writes no event.
 *
 * macOS ONLY, and it says so now. `lsappinfo` does not exist off macOS, so on any
 * other platform every poll used to fall into the bare `catch` and return [] with no
 * log line. That hides the gap indefinitely: capture reports ok, events accumulate,
 * and the whole time model silently reads zero, because rollup derives every minute
 * from app-focus. A failure this total must be audible, so the reason is logged ONCE
 * per process — never is wrong, and every poll would drown the log.
 *
 * There is no drop-in replacement on Wayland: an unprivileged process cannot ask
 * which window has focus. GNOME's org.gnome.Shell.Introspect.GetWindows answers
 * AccessDenied, and xprop sees only XWayland clients, so it would report confidently
 * wrong apps for native ones. A Shell extension exposing focus over D-Bus is the
 * real port. Until then rollup.ts falls back to session-derived time.
 * ported from public PR #1788, @pkumaschow
 */
import { execFileSync } from "node:child_process";
import { platform } from "node:os";
import { ACTIVE_IDLE_MIN, localIdleMinutes } from "../../../LOCATION/Location.ts";
import type { ConduitConfig } from "../config.ts";
import type { ConduitEvent } from "../types.ts";

const LSAPPINFO = "/usr/bin/lsappinfo";
const LOCK_SCREEN = "loginwindow";

/** Runs a binary with an argument array and returns its stdout; injectable so tests never touch the real app list. */
export type ExecFile = (file: string, args: string[]) => string;
const execLsappinfo: ExecFile = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 5000 });

/** `lsappinfo info -only name <ASN>` prints the display name as the first quoted string. */
export function parseAppName(out: string): string {
  return out.match(/"([^"]*)"/)?.[1]?.trim() ?? "";
}

/** One line per process, not per poll — a 2-minute cron would drown the log. */
let warned = false;
function warnOnce(reason: string): void {
  if (warned) return;
  warned = true;
  console.warn(
    `[conduit:appFocus] disabled — ${reason}. No app-focus events will be captured; rollup falls back to session-derived time.`,
  );
}

/**
 * The frontmost app is attention only while someone is at the keyboard. A desktop Mac
 * stays awake with a browser or mail client in front all night, and every poll used to count
 * it, so an idle night read as nearly all consumption. No event is written once
 * input has been idle ACTIVE_IDLE_MIN minutes. An unreadable idle time (null) keeps capturing.
 */
export function isIdle(idleMin: number | null): boolean {
  return idleMin !== null && idleMin >= ACTIVE_IDLE_MIN;
}

export function capture(config: ConduitConfig, idleMin: number | null = localIdleMinutes(), run: ExecFile = execLsappinfo): ConduitEvent[] {
  if (isIdle(idleMin)) return [];
  if (platform() !== "darwin") {
    warnOnce(`app-focus requires macOS \`lsappinfo\`, host is ${platform()}`);
    return [];
  }
  try {
    const asn = run(LSAPPINFO, ["front"]).trim();
    if (!asn) return [];
    const app = parseAppName(run(LSAPPINFO, ["info", "-only", "name", asn]));
    if (!app || app === LOCK_SCREEN) return [];
    // Pin the interval this span represents onto the event, so rollup values it at the
    // interval in effect at capture time — not whatever the config says later.
    return [
      {
        ts: new Date().toISOString(),
        type: "app-focus",
        source: "appFocus",
        app,
        detail: { intervalSec: config.pollIntervalSec },
      },
    ];
  } catch (err) {
    // On macOS a throw here is a real fault (Launch Services unresponsive) — not an
    // expected platform gap, so it is worth saying out loud exactly once.
    warnOnce(`lsappinfo failed: ${String((err as Error)?.message ?? err).slice(0, 120)}`);
    return [];
  }
}
