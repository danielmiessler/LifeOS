/**
 * app-focus adapter — the foreground application at poll time.
 *
 * Uses `/usr/bin/lsappinfo` via execFile (argument array, never a shell string — no
 * interpolation, per the security protocol). Captures the app NAME only, no window
 * title (window titles need Screen Recording permission; deferred to v1.1). Cheap:
 * two ~10ms lsappinfo calls per poll. Never throws — returns [] on any failure.
 *
 * Why lsappinfo and not osascript: asking System Events for the frontmost process
 * needs the macOS Automation permission. Under launchd that prompt names `bun`, so
 * granting it lets every bun process script System Events, which can change "require
 * password to wake" or shut the Mac down. Until the prompt is answered, the call times
 * out and app-focus turns itself off. lsappinfo reads the same answer from Launch
 * Services with no permission at all, and returns the same display names.
 *
 * The locked screen reports as `loginwindow`; that is not time in any app, so it is
 * skipped rather than counted as neutral time.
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
import type { ConduitConfig } from "../config.ts";
import type { ConduitEvent } from "../types.ts";

const LSAPPINFO = "/usr/bin/lsappinfo";
const LOCK_SCREEN = "loginwindow";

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

export function capture(config: ConduitConfig): ConduitEvent[] {
  if (platform() !== "darwin") {
    warnOnce(`app-focus requires macOS \`lsappinfo\`, host is ${platform()}`);
    return [];
  }
  try {
    const opts = { encoding: "utf8" as const, timeout: 5000 };
    const asn = execFileSync(LSAPPINFO, ["front"], opts).trim();
    if (!asn) return [];
    const app = parseAppName(execFileSync(LSAPPINFO, ["info", "-only", "name", asn], opts));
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
    // On macOS a throw here is a real fault (Launch Services unresponsive), not an
    // expected platform gap, so it is worth saying out loud exactly once.
    warnOnce(`lsappinfo failed: ${String((err as Error)?.message ?? err).slice(0, 120)}`);
    return [];
  }
}
