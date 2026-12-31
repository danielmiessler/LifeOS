/**
 * terminal-banner.ts — the desktop banner, raised by the terminal the session runs in.
 *
 * Why: on macOS, `osascript -e 'display notification'` is credited to Script Editor, so the banner
 * carries Script Editor's icon and a click opens Script Editor, never the session that spoke.
 * When the caller names its terminal (the closer hook sends `terminal: { tty, program }`), Pulse
 * writes the terminal's own notification code to that tty instead. The terminal then raises the
 * banner as itself: its own icon, a click that brings back the tab that spoke, and no banner while
 * that tab is the one in front. A terminal without such a code, or a caller that names none, keeps
 * the osascript banner, so no install is worse off.
 *
 * Codes:
 *   OSC 777 (`ESC ] 777 ; notify ; title ; body BEL`): Ghostty and terminals built on it (Rex), WezTerm.
 *   OSC 9   (`ESC ] 9 ; body BEL`): iTerm2 (one text field, so the title leads the body).
 */
import { closeSync, constants, openSync, statSync, writeSync } from "node:fs"

export type BannerCode = "osc777" | "osc9"

export interface TerminalTarget {
  /** The session's terminal device, e.g. /dev/ttys003 (macOS) or /dev/pts/3 (Linux). */
  tty: string
  /** The session's TERM_PROGRAM, e.g. rex, iTerm.app, ghostty, WezTerm. */
  program: string
}

/** The notification code a terminal turns into a banner, or null when it has none we know. */
export function bannerCode(program: string | undefined): BannerCode | null {
  const p = (program ?? "").trim().toLowerCase()
  if (p === "rex" || p === "ghostty" || p === "wezterm") return "osc777"
  if (p === "iterm.app") return "osc9"
  return null
}

const MAX_TITLE = 80
const MAX_BODY = 400

/** Text safe inside an OSC string: no C0/C1 control characters (BEL, ESC and ST end or break it). */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The exact bytes that ask the terminal for a banner. */
export function bannerSequence(code: BannerCode, title: string, message: string): string {
  const body = clean(message, MAX_BODY)
  if (code === "osc777") {
    // A semicolon ends the title field in OSC 777, so the title carries none.
    const head = clean(title, MAX_TITLE).replace(/;/g, ",")
    return `\u001b]777;notify;${head};${body}\u0007`
  }
  const head = clean(title, MAX_TITLE)
  return `\u001b]9;${head ? `${head}: ` : ""}${body}\u0007`
}

const TTY_PATH = /^\/dev\/(?:ttys\d{1,4}|pts\/\d{1,4})$/

/** A terminal device of this user: the only kind of path a banner is ever written to. */
export function isOwnTerminal(path: string, uid: number | undefined = process.getuid?.()): boolean {
  if (!TTY_PATH.test(path)) return false
  try {
    const st = statSync(path)
    return st.isCharacterDevice() && (uid === undefined || st.uid === uid)
  } catch {
    return false
  }
}

/** Parses the `terminal` field of a /notify body; anything malformed is no target. */
export function parseTerminal(value: unknown): TerminalTarget | null {
  if (!value || typeof value !== "object") return null
  const { tty, program } = value as { tty?: unknown; program?: unknown }
  if (typeof tty !== "string" || typeof program !== "string") return null
  return { tty, program }
}

/**
 * Raises the banner through the session's terminal. True when the code was written; false when
 * this terminal has no code we know, the device is not one of this user's terminals, or the write
 * failed, and the caller then falls back to its own banner.
 */
export function showTerminalBanner(target: TerminalTarget | null, title: string, message: string): boolean {
  if (!target) return false
  const code = bannerCode(target.program)
  if (!code || !isOwnTerminal(target.tty)) return false
  let fd: number | undefined
  try {
    // O_NOCTTY: never become this terminal's controlling process. O_NONBLOCK: a stuck tty never stalls Pulse.
    fd = openSync(target.tty, constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK)
    const bytes = Buffer.from(bannerSequence(code, title, message), "utf8")
    // One write, so the code reaches the terminal whole and never splits around the session's own output.
    return writeSync(fd, bytes) === bytes.length
  } catch {
    return false
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* already closed */ }
  }
}
