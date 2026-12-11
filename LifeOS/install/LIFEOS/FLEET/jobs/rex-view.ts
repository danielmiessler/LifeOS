/**
 * What a fleet box shows in Rex for one worker run (Fleet ISA F19, ISC-235/236). Copied into the run folder by
 * lib/worker.ts as view.ts and started by the play script; it imports nothing but node builtins.
 *
 *   bun view.ts open <runDir> <title>   start a Rex session on this machine whose pane runs `show`; quiet no-op without Rex
 *   bun view.ts show <runDir> [own]      print the run's events as readable lines until it ends, then linger and exit;
 *                                        with `own` (what `open` passes) the pane also ends the session it was opened in
 *
 * The run never depends on it: the play script writes a copy of the event stream to <runDir>/events.jsonl and an
 * `ended` file holding the exit code, and this reads only those two. It gets no brief, token or task folder.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EVENTS = "events.jsonl";
export const ENDED = "ended";
/** How long a finished run's session stays in the sidebar before it closes itself. */
const LINGER_MS = Number(process.env.FLEET_VIEW_LINGER_MS ?? 10 * 60_000);

/** A session title Rex shows: letters, digits, space and a few marks, at most 48 characters. Pure. */
export function viewTitle(raw: string): string {
  const t = String(raw ?? "").replace(/[^A-Za-z0-9 ._·-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 48);
  return t || "Fleet run";
}

const one = (s: unknown, max = 220) => {
  const flat = String(s ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
};
/** A shell command as codex reports it, unwrapped from its login-shell wrapper. Pure. */
export function bareCommand(cmd: string): string {
  const s = /^\S*\/(?:zsh|bash|sh) -lc '([\s\S]*)'$/.exec(cmd.trim());
  if (s) return s[1]!.replace(/'\\''/g, "'");
  const d = /^\S*\/(?:zsh|bash|sh) -lc "([\s\S]*)"$/.exec(cmd.trim());
  return d ? d[1]!.replace(/\\(["\\$`])/g, "$1") : cmd;
}
const DIM = "\x1b[2m", RESET = "\x1b[0m", BLUE = "\x1b[34m", GREEN = "\x1b[32m", RED = "\x1b[31m", YELLOW = "\x1b[33m";

/**
 * The readable lines for one event line from a codex (`exec --json`) or Claude Code (`stream-json`) run; none for
 * events that say nothing a person needs. Pure.
 */
export function renderEvent(line: string): string[] {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return []; }
  const item = ev?.item;
  // codex
  if (ev?.type === "item.completed" && item) {
    if (item.type === "agent_message") return [BLUE + "● " + RESET + one(item.text, 600)];
    if (item.type === "reasoning") return [DIM + "  " + one(item.text, 200) + RESET];
    if (item.type === "command_execution") {
      const ok = item.exit_code === 0;
      return [(ok ? GREEN : RED) + "$ " + RESET + one(bareCommand(item.command ?? "")) + (ok ? "" : RED + "  (exit " + one(item.exit_code, 12) + ")" + RESET)];
    }
    if (item.type === "file_change") return (item.changes ?? []).map((c: any) => YELLOW + "✎ " + RESET + one(c.path) + DIM + " " + one(c.kind, 20) + RESET);
    if (item.type === "web_search") return [DIM + "⌕ " + one(item.query) + RESET];
    return [];
  }
  if (ev?.type === "turn.completed" && ev.usage) return [DIM + "  turn done · " + one(ev.usage.output_tokens ?? 0, 20) + " tokens out" + RESET];
  if (ev?.type === "error" || ev?.type === "turn.failed") return [RED + "✗ " + RESET + one(ev.message ?? ev.error?.message ?? "error")];
  // Claude Code
  if (ev?.type === "assistant" && Array.isArray(ev.message?.content)) {
    const out: string[] = [];
    for (const c of ev.message.content) {
      if (c?.type === "text" && one(c.text)) out.push(BLUE + "● " + RESET + one(c.text, 600));
      else if (c?.type === "tool_use") {
        const i = c.input ?? {};
        const what = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.description ?? "";
        out.push(GREEN + "→ " + RESET + one(c.name, 40) + (what ? " " + DIM + one(what, 160) + RESET : ""));
      }
    }
    return out;
  }
  if (ev?.type === "result") return [(ev.is_error ? RED + "✗ " : GREEN + "✓ ") + RESET + "result" + (ev.num_turns ? DIM + " · " + one(ev.num_turns, 12) + " turns" + RESET : "")];
  return [];
}

/** Rex's program status protocol (OSC 7501): the sidebar light for this pane. Pure. */
export function statusSequence(state: "working" | "done" | "error", msg: string): string {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const pairs = ["state=" + state, "app=fleet-worker"];
  const m = one(msg, 140);
  if (m) pairs.push("msg=" + b64(m));
  return "\x1b]7501;" + pairs.join(":") + "\x1b\\";
}

/** The rex CLI on this machine: Fleet's install puts it in ~/.local/bin; else whatever PATH has. */
export function rexBinary(home = homedir(), exists: (p: string) => boolean = existsSync): string | null {
  const own = join(home, ".local", "bin", "rex");
  if (exists(own)) return own;
  const found = spawnSync("sh", ["-c", "command -v rex"], { encoding: "utf8" }).stdout?.trim();
  return found || null;
}

/**
 * The argv that opens the run's session: a terminal in the run folder running `show`, started without a login shell.
 * The viewer's own arguments never name the run folder, because the Claude supervisor ends every process whose
 * arguments do; the view has to outlive the run to show how it ended. Pure.
 */
export function openArgv(rex: string, bun: string, dir: string, title: string): string[] {
  const t = viewTitle(title);
  return [rex, "new", t, "--window", t, "--shell", "none", "-c", dir, "--", bun, "./view.ts", "show", ".", "own"];
}

/**
 * The argv that ends a run's session, named by its session id or by the pane's block id (Rex takes a block id wherever
 * a session goes). Rex keeps a session whose last window closed, as a header with nothing under it, so the pane that
 * owns a run's session ends it. Null with no Rex or no such id. Pure.
 */
export function closeArgv(rex: string | null, target: string | undefined): string[] | null {
  if (!rex || !target || !/^(?:session|block):[0-9a-f-]+$/.test(target)) return null;
  return [rex, "kill", target];
}

/** The session this pane sits in, asked of Rex while the pane is open: once a tab is closed its block id names nothing. */
function ownSession(rex: string): string | undefined {
  try {
    const id = JSON.parse(spawnSync(rex, ["whoami", "--json"], { encoding: "utf8", timeout: 8000 }).stdout)?.session_id;
    return typeof id === "string" ? id : process.env.REX_BLOCK;
  } catch { return process.env.REX_BLOCK; }
}

let closing = false;
/** End the session a run's pane was opened in; quiet when Rex is gone or refuses. */
function closeSession(rex: string | null, target: string | undefined): void {
  if (closing) return;
  closing = true;
  const argv = closeArgv(rex, target);
  if (argv) spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 8000 });
}

function open(dir: string, title: string): void {
  const rex = rexBinary();
  if (!rex) return;
  const argv = openArgv(rex, process.execPath, dir, title);
  // Bounded and quiet: a Rex that is missing, old or refuses costs the run nothing (ISC-236).
  spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 8000 });
}

async function show(dir: string, ownsSession: boolean): Promise<void> {
  const file = join(dir, EVENTS);
  const rex = ownsSession ? rexBinary() : null;
  const session = rex ? ownSession(rex) : undefined;
  const endSession = () => closeSession(rex, session);
  // A tab closed by hand ends the pane's program too, and would leave the same empty header.
  if (ownsSession) for (const sig of ["SIGHUP", "SIGTERM"] as const) process.once(sig, () => { endSession(); process.exit(0); });
  process.stdout.write(statusSequence("working", "Running"));
  process.stdout.write(DIM + "Fleet worker run · " + (process.cwd().split("/").pop() ?? "") + RESET + "\n\n");
  let fd = -1, at = 0, buf = "";
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (;;) {
    if (fd < 0 && existsSync(file)) { try { fd = openSync(file, "r"); } catch { /* not yet */ } }
    if (fd >= 0) {
      const chunk = Buffer.alloc(65536);
      let n: number;
      while ((n = readSync(fd, chunk, 0, chunk.length, at)) > 0) {
        at += n; buf += chunk.subarray(0, n).toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          for (const out of renderEvent(line)) process.stdout.write(out + "\n");
        }
      }
    }
    const endedFile = join(dir, ENDED);
    if (existsSync(endedFile) || !existsSync(file) && fd >= 0) {
      let code = NaN;
      try { code = Number(readFileSync(endedFile, "utf8").trim()); } catch { /* the run folder is already gone */ }
      const ok = code === 0;
      const why = Number.isNaN(code) ? "lost its connection to the coordinator" : ok ? "finished" : "ended with exit " + code;
      process.stdout.write("\n" + (ok ? GREEN + "✓ " : RED + "✗ ") + RESET + "Run " + why + DIM + " · this pane closes in " + Math.round(LINGER_MS / 60_000) + " min" + RESET + "\n");
      process.stdout.write(statusSequence(ok ? "done" : "error", ok ? "Finished" : "Run " + why));
      if (fd >= 0) closeSync(fd);
      await sleep(LINGER_MS);
      if (ownsSession) endSession();
      return;
    }
    await sleep(400);
  }
}

if (import.meta.main) {
  const [mode, dir, title] = process.argv.slice(2);
  if (mode === "open" && dir) open(dir, title ?? "");
  else if (mode === "show" && dir) await show(dir, title === "own");
  else { console.error("view.ts: open <runDir> <title> | show <runDir> [own]"); process.exit(2); }
}
