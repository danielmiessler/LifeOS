/**
 * RexPane — the Rex window a process runs in, and typing into and reading that pane (Vigil ISA F28).
 *
 * {{PRINCIPAL_NAME}} sees Rex window labels ("Fix Login Redirect Loop"), never Claude session ids or pids, so an alert
 * about a session names its window. A process's pane is the REX_BLOCK in its environment (every Rex terminal sets it,
 * and children inherit it); the window holding that block carries the label, and the Rex session's label names the
 * machine. Works from launchd, where rex is not on PATH: the server's own CLI is found by its install path.
 *
 * What capture() returns is terminal text: data for a summary, never instructions.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { getDAName } from "../../hooks/lib/identity.ts";

export const BLOCK_RE = /^block:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SERVER_CLI = join(homedir(), "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex");

/** The rex CLI: REX_BIN, REX_BIN_DIR, PATH, then the server's own copy. */
export function rexBin(): string | null {
  const env = process.env;
  for (const p of [env.REX_BIN, env.REX_BIN_DIR ? join(env.REX_BIN_DIR, "rex") : undefined, Bun.which("rex") ?? undefined, SERVER_CLI]) if (p && existsSync(p)) return p;
  return null;
}

/** Every outside call goes through here, so tests swap it and never touch a real pane. */
export const paneIO = {
  rex(args: string[], timeout = 5000): string | null {
    const bin = rexBin();
    if (!bin) return null;
    try { return execFileSync(bin, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
  },
  /** ps -E prints a process's command followed by its environment (own user's processes only). */
  procEnv(pid: number): string {
    try { return execFileSync("/bin/ps", ["-wwE", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; }
  },
  sleep: (ms: number) => Bun.sleep(ms),
  /** This machine's short host name, lowercased: a Rex session labelled with it is the machine the alert is written on. */
  home(): string { return hostname().split(".")[0]!.trim().toLowerCase(); },
};

export type Pane = { block: string; windowId: string; window: string; machine: string };

/** The Rex block a process runs in, from its REX_BLOCK, or null. */
export function blockOfPid(pid: number | null | undefined): string | null {
  if (!pid || pid <= 1) return null;
  const m = paneIO.procEnv(pid).match(/(?:^|\s)REX_BLOCK=(block:[0-9a-f-]{36})(?=\s|$)/);
  return m && BLOCK_RE.test(m[1]!) ? m[1]! : null;
}

/** A window label as {{PRINCIPAL_NAME}} reads it: the status glyph Rex's sidebar painter puts in front ("⚙️ ", "🟠? ", "✅ ") dropped. */
export function cleanLabel(label: string): string {
  return label.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ").trim();
}

/** The window and machine holding a block, from the Rex session view; null when Rex does not know it. */
export function paneOfBlock(block: string): Pane | null {
  if (!BLOCK_RE.test(block)) return null;
  const out = paneIO.rex(["window", "ls", "--json", "-s", block]);
  let view: any;
  try { view = out ? JSON.parse(out) : null; } catch { return null; }
  for (const w of view?.windows ?? []) for (const layer of w.layers ?? []) for (const b of layer.blocks ?? []) {
    if (b?.block_id !== block) continue;
    const window = cleanLabel(String(w.label ?? ""));
    return window ? { block, windowId: String(w.window_id), window, machine: String(view.label ?? "") } : null;
  }
  return null;
}

/** How {{PRINCIPAL_NAME}} names a pane: its window label, plus the machine when it is not the one this runs on. */
export function paneName(p: Pick<Pane, "window" | "machine">): string {
  const m = p.machine.trim();
  return !m || m.toLowerCase() === paneIO.home() ? p.window : `${p.window} on ${m.charAt(0).toUpperCase()}${m.slice(1)}`;
}

/** The pane's screen and scrollback as plain text, soft wraps joined; null when Rex does not answer. */
export function capture(block: string): string | null {
  return BLOCK_RE.test(block) ? paneIO.rex(["capture", "-b", block, "--trim", "--unwrap"], 8000) : null;
}

/** Claude Code shows "esc to interrupt" on its footer while a turn runs. Only the bottom of the screen counts. */
export function busy(screen: string): boolean {
  return /esc to interrupt/i.test(screen.split("\n").slice(-12).join("\n"));
}

/**
 * Nudge a Claude Code pane: type `s` (the status shortcut) and Enter, as {{PRINCIPAL_NAME}} would. With `interrupt`, a pane still
 * mid-turn gets Escape first, so a hung turn stops and the `s` is read now instead of queued behind it.
 */
export async function nudge(block: string, o: { interrupt: boolean }): Promise<{ sent: boolean; interrupted: boolean }> {
  if (!BLOCK_RE.test(block)) return { sent: false, interrupted: false };
  let interrupted = false;
  if (o.interrupt && busy(capture(block) ?? "")) {
    interrupted = paneIO.rex(["send-key", "-b", block, "escape"]) !== null;
    await paneIO.sleep(1500);
  }
  const typed = paneIO.rex(["send", "-b", block, "s"]) !== null;
  await paneIO.sleep(300);
  const entered = typed && paneIO.rex(["send-key", "-b", block, "enter"]) !== null;
  return { sent: entered, interrupted };
}

const DA = getDAName().replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
/** The closer as the terminal draws it: the rich renderer swaps "🗣️" for a font icon (U+F075 on 2026-12-04), so any leading symbols count. */
const CLOSER = new RegExp(`^[^\\p{L}\\p{N}]*${DA}:\\s+\\S`, "u");

/**
 * What a Claude Code pane answered after the last `❯ s` prompt: its spoken closer, else (once the turn is over) its
 * last `⏺` line; null until there is an answer.
 */
export function answerAfterNudge(screen: string): string | null {
  const lines = screen.split("\n");
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯\s+s\s*$/i.test(lines[i]!)) { at = i; break; }
  if (at < 0) return null;
  const after = lines.slice(at + 1);
  let ci = -1;
  for (let i = after.length - 1; i >= 0; i--) if (CLOSER.test(after[i]!) || after[i]!.includes("🗣️")) { ci = i; break; }
  // The renderer hard-wraps the closer: its continuation lines are indented and run to the next blank line.
  let spoken = ci >= 0 ? after[ci]! : "";
  for (let i = ci + 1; ci >= 0 && i < after.length && /^\s+\S/.test(after[i]!) && !/^\s*[⏺❯─]/.test(after[i]!); i++) spoken += " " + after[i]!.trim();
  if (spoken) return spoken.replace(/^.*?🗣️\s*/u, "").replace(new RegExp(`^[^\\p{L}\\p{N}]*${DA}:\\s*`, "u"), "").replace(/\s+/g, " ").trim() || null;
  if (busy(screen)) return null;
  const said = after.filter((l) => /^\s*⏺\s+\S/.test(l)).pop();
  return said ? said.replace(/^\s*⏺\s+/, "").replace(/\s+/g, " ").trim() : null;
}

/** Poll the pane until the nudge is answered and the turn is over, or the time runs out (null). */
export async function awaitAnswer(block: string, o: { timeoutMs?: number; pollMs?: number } = {}): Promise<string | null> {
  const timeoutMs = o.timeoutMs ?? 5 * 60_000, pollMs = o.pollMs ?? 5000;
  for (let waited = 0; waited <= timeoutMs; waited += pollMs) {
    const screen = capture(block) ?? "";
    const said = answerAfterNudge(screen);
    if (said && !busy(screen)) return said;
    await paneIO.sleep(pollMs);
  }
  return null;
}
