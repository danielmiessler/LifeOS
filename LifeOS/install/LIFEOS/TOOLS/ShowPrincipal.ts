#!/usr/bin/env bun
/**
 * ShowPrincipal.ts — show a URL or file to the principal as a NEW TAB in a window of their main Chrome profile that is
 * already open. Exclude the Interceptor test profile (PREFERENCES § Browser).
 *
 *   bun LIFEOS/TOOLS/ShowPrincipal.ts --asked <url-or-path>  add the tab, bring that window forward, prove nothing moved
 *   bun LIFEOS/TOOLS/ShowPrincipal.ts --which                print the profile it would use, open nothing
 *
 * HELD unless --asked. Use it when the user's current message requests opening an item.
 *
 * Chrome's AppleScript interface adds a tab to an existing window of the configured profile and preserves its geometry.
 * The command reads every window's frame before and after and reports changes. If the profile has no open window,
 * it prints the link. Starting another Chrome process would let Chrome choose a new window and its placement.
 *
 * Interceptor's window listing uses the suffix " - Google Chrome - <profile display name>". Set the display name with
 * PRINCIPAL_CHROME_PROFILE_NAME or the Interceptor preferences. A page title shared across profiles is ambiguous.
 *
 * Exit codes are 0 shown, 2 usage, 3 profile missing, 5 request held, 6 no matching window, 7 window geometry or count
 * changed, and 8 AppleScript failed.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { getClaudeDir } from "./Paths.ts"

const PREFS = join(getClaudeDir(), "LIFEOS", "USER", "CUSTOMIZATIONS", "SKILLS", "Interceptor", "preferences.env")
const BROWSER = "Google Chrome"

/** One `export KEY="value"` from the Interceptor preferences file, or undefined. */
function pref(key: string): string | undefined {
  if (!existsSync(PREFS)) return undefined
  const m = readFileSync(PREFS, "utf8").match(new RegExp(`^export ${key}="([^"]*)"`, "m"))
  return m?.[1]
}

/** The principal's Chrome profile directory. Pure over its inputs so the rule is testable. */
export function pickProfile(input: { override?: string; configured?: string; testProfile?: string; lastActive?: string[] }): string | undefined {
  const test = input.testProfile
  const named = input.override || input.configured
  if (named) return named === test ? undefined : named
  return (input.lastActive ?? []).filter((p) => p !== test)[0]
}

export type AxWindow = { title: string; frame: { x: number; y: number; width: number; height: number } }

/** The page title Chrome's AppleScript reports for a window, from its AX title, when the window belongs to `profileName`. */
export function pageTitle(axTitle: string, profileName: string): string | undefined {
  const suffix = ` - ${BROWSER} - ${profileName}`
  if (!axTitle.endsWith(suffix)) return undefined
  let t = axTitle.slice(0, -suffix.length)
  // Chrome inserts state segments between the page title and the browser name.
  t = t.replace(/ - High memory usage - [\d.,]+ ?[KMG]B$/, "").replace(/ - Part of group .*$/, "")
  return t
}

/**
 * The AppleScript window id that should get the tab: the first (frontmost, AppleScript lists in z-order) window whose
 * name is a page title of one of the principal's windows and of no other window. Pure so the rule is testable.
 */
export function pickWindowId(ax: AxWindow[], scriptWindows: { id: string; name: string }[], profileName: string): string | undefined {
  const mine = new Set<string>(), others = new Set<string>()
  for (const w of ax) {
    const t = pageTitle(w.title ?? "", profileName)
    if (t !== undefined) mine.add(t)
    else others.add((w.title ?? "").replace(/ - Google Chrome - [^-]+$/, "").replace(/ - (High memory usage|Part of group) .*$/, ""))
  }
  return scriptWindows.find((w) => mine.has(w.name) && !others.has(w.name))?.id
}

/** Frames as one comparable string per window, sorted. */
export function frameKey(ax: AxWindow[]): string {
  return ax.map((w) => `${w.title}|${w.frame.x},${w.frame.y},${w.frame.width},${w.frame.height}`).sort().join("\n")
}

function axWindows(): AxWindow[] {
  const out = execFileSync("interceptor", ["macos", "windows", "--app", BROWSER], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] })
  const i = out.search(/^\[(?:\s|\{|\])/m)
  if (i < 0) return []
  // Browser windows only: Chrome's bubbles and popups ("Zoom: 100%") come and go on their own and carry no profile suffix.
  return (JSON.parse(out.slice(i)) as AxWindow[]).filter((w) => w && typeof w.title === "string" && w.frame && w.title.includes(` - ${BROWSER} - `))
}

function scriptWindows(): { id: string; name: string }[] {
  // One line per window: "<id>\t<name>". The URL never enters this script.
  // Inside Chrome's tell block "tab" names Chrome's tab class, so the separator is built outside it.
  const as = `set sep to character id 9
set nl to character id 10
tell application "${BROWSER}"
  set out to ""
  repeat with w in every window
    set out to out & (id of w as text) & sep & (name of w) & nl
  end repeat
  return out
end tell`
  const out = execFileSync("osascript", ["-e", as], { encoding: "utf8", timeout: 15_000 })
  return out.split("\n").filter(Boolean).map((l) => { const [id, ...rest] = l.split("\t"); return { id, name: rest.join("\t") } })
}

function addTab(windowId: string, url: string): void {
  // The URL and window id arrive as argv, never interpolated into the script.
  const as = `on run argv
  set wid to (item 1 of argv) as integer
  set u to item 2 of argv
  tell application "${BROWSER}"
    set w to window id wid
    make new tab at end of tabs of w with properties {URL:u}
    set active tab index of w to (count of tabs of w)
    set index of w to 1
    activate
  end tell
end run`
  execFileSync("osascript", ["-e", as, windowId, url], { stdio: "ignore", timeout: 15_000 })
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const asked = argv.includes("--asked")
  const arg = argv.filter((a) => a !== "--asked")[0]
  if (!arg) { console.error("usage: ShowPrincipal.ts --asked <url-or-path> | --which"); process.exit(2) }
  if (arg !== "--which" && !asked) {
    console.error("held: nothing opened. The principal's Chrome opens only when their own message this turn asked for it (pass --asked then). Put the link in the answer instead.")
    process.exit(5)
  }
  const testName = pref("INTERCEPTOR_TEST_CHROME_PROFILE_NAME") ?? "Interceptor"
  const profileName = pickProfile({
    override: process.env.PRINCIPAL_CHROME_PROFILE_NAME,
    configured: pref("PRINCIPAL_CHROME_PROFILE_NAME"),
    testProfile: process.env.SHOWPRINCIPAL_ALLOW_TEST_PROFILE ? undefined : testName,
  })
  if (!profileName) {
    console.error("no principal Chrome profile name: set PRINCIPAL_CHROME_PROFILE_NAME (as it ends each window title) in the Interceptor preferences.env")
    process.exit(3)
  }
  if (arg === "--which") { console.log(profileName); process.exit(0) }
  const target = /^[a-z]+:\/\//i.test(arg) ? arg : `file://${arg.startsWith("/") ? arg : join(process.cwd(), arg)}`

  // Titles change as pages load, so the two listings are read back to back and retried a few times.
  let before: AxWindow[] = [], wid: string | undefined
  for (let i = 0; i < 4 && !wid; i++) { if (i) Bun.sleepSync(400); before = axWindows(); wid = pickWindowId(before, scriptWindows(), profileName) }
  if (!wid) { console.error(`no open window of "${profileName}"; nothing opened. Link: ${target}`); process.exit(6) }
  try { addTab(wid, target) } catch (e) { console.error(`AppleScript failed: ${(e as Error).message}`); process.exit(8) }
  Bun.sleepSync(1200)
  const after = axWindows()
  const strip = (ws: AxWindow[]) => ws.map((w) => ({ ...w, title: "" }))   // titles change with the new tab; geometry must not
  if (after.length !== before.length || frameKey(strip(before)) !== frameKey(strip(after))) {
    console.error(`window geometry changed: ${before.length} windows before, ${after.length} after\nbefore:\n${frameKey(strip(before))}\nafter:\n${frameKey(strip(after))}`)
    process.exit(7)
  }
  console.log(`shown as a new tab in your "${profileName}" window ${wid}; no window created, moved or resized`)
}
