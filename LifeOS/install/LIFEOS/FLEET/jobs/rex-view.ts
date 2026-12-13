/**
 * What a fleet box shows in Rex for one worker run (Fleet ISA F19, ISC-235/236). Copied into the run folder by
 * lib/worker.ts as view.ts and started by the play script; it imports nothing but node builtins.
 *
 *   bun view.ts open <runDir> <title> [group] [app]   open a tab for the run in this machine's Rex group, making the
 *                                               group when it is the first run; its pane runs `show`; quiet no-op
 *                                               without Rex
 *   bun view.ts show <runDir> [own] [name] [app]  print the run's events as readable lines until it ends, then linger
 *                                               and exit; with `own` (what `open` passes) the pane keeps its own tab's
 *                                               label (light and name) and ends the group when it was the last tab
 *
 * `app` is the program the run drives, in Rex's own app ids (`codex`, `claude-code`): the pane reports it as its status
 * app, which is what every Rex client picks the row's mark by (ISC-1562).
 *
 * A run's row reads like a row on the coordinator (ISC-1558, ISC-1559): one group per machine, labelled with the
 * machine's name, and a tab per run labelled with the state light and the run's name, never the model's.
 *
 * The run never depends on it: the play script writes a copy of the event stream to <runDir>/events.jsonl and an
 * `ended` file holding the exit code, and this reads only those two. It gets no brief, token or task folder.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmdirSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const EVENTS = "events.jsonl";
export const ENDED = "ended";
/** How long a finished run's session stays in the sidebar before it closes itself. */
const LINGER_MS = Number(process.env.FLEET_VIEW_LINGER_MS ?? 10 * 60_000);

/** A session title Rex shows: letters, digits, space and a few marks, at most 48 characters. Pure. */
export function viewTitle(raw: string): string {
  const t = String(raw ?? "").replace(/[^A-Za-z0-9 ._·-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 48);
  return t || "Fleet run";
}

/** Lane names a slug may end in; a run's name never carries one (ISC-1558). */
const LANES = ["sol", "astra", "neon", "carbon", "argon", "opus", "sonnet", "haiku", "fable", "grok", "codex", "claude", "gemini"];
/** The most characters of a name a sidebar row shows whole beside its light. */
const NAME_MAX = 30;

/**
 * A run's name as a row shows it (ISC-1558): the launch title without its lane ("Astra · " in front, "-astra" at the
 * end of the slug) and without a leading date, in title case, cut at a word. "Fleet Run" when nothing is left. Pure.
 */
export function runName(title: string): string {
  let s = String(title ?? "").replace(/^[^·]*·\s*/, "");
  s = s.replace(/^\d{8}(?:-\d{4,6})?[-_ ]+/, "");
  const words = s.split(/[^A-Za-z0-9]+/).filter(Boolean);
  while (words.length > 1 && LANES.includes(words[words.length - 1]!.toLowerCase())) words.pop();
  if (words.length > 1 && LANES.includes(words[0]!.toLowerCase())) words.shift();
  const out: string[] = [];
  for (const w of words) {
    const t = /^[a-z]/.test(w) ? w[0]!.toUpperCase() + w.slice(1) : w;
    if ([...out, t].join(" ").length > NAME_MAX) break;
    out.push(t);
  }
  return out.join(" ") || "Fleet Run";
}

/** The light each state puts in front of a name, the coordinator's own (hooks/lib/rex-status.ts STATE_GLYPH). */
export const LIGHT = { working: "⚙️", done: "✅", error: "❌" } as const;
/** A run's tab label: its light, then its name (ISC-1558). Pure. */
export const rowLabel = (state: keyof typeof LIGHT, name: string): string => LIGHT[state] + " " + name;

/** The label of this machine's group: its fleet name in lowercase, or its own short host name (ISC-1559). Pure. */
export function groupLabel(given: string | undefined, host = hostname()): string {
  const g = String(given ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "");
  return g || host.split(".")[0]!.toLowerCase().replace(/[^a-z0-9-]+/g, "") || "fleet";
}

/** The id of the session labelled `group` in a `rex ls --json` answer, or null. Pure. */
export function groupSession(lsJson: string, group: string): string | null {
  try {
    const hit = (JSON.parse(lsJson)?.sessions ?? []).find((s: any) => s?.label === group && /^session:[0-9a-f-]+$/.test(String(s?.session_id)));
    return hit ? String(hit.session_id) : null;
  } catch { return null; }
}

/** How many tabs a `rex window ls -s S --json` answer lists other than `own`; null when it cannot be read. Pure. */
export function otherTabs(viewJson: string, own: string | undefined): number | null {
  try {
    const w = JSON.parse(viewJson)?.windows;
    return Array.isArray(w) ? w.filter((x: any) => x?.window_id !== own).length : null;
  } catch { return null; }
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

/**
 * The program a run's pane reports to Rex (ISC-1562): the agent CLI the run drives, in Rex's own app ids, cut to the
 * characters an id has. With none given, the view's own name, which draws Rex's plain terminal tile. Pure.
 */
export function viewApp(raw: string | undefined): string {
  return String(raw ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "").slice(0, 32) || "fleet-worker";
}

/** Rex's program status protocol (OSC 7501): the sidebar light for this pane, under the run's program. Pure. */
export function statusSequence(state: "working" | "done" | "error", msg: string, app?: string): string {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const pairs = ["state=" + state, "app=" + viewApp(app)];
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
export function openArgv(rex: string, bun: string, dir: string, title: string, group = groupLabel(undefined), session: string | null = null, app = ""): string[] {
  const name = runName(viewTitle(title));
  const pane = ["--shell", "none", "-c", dir, "--", bun, "./view.ts", "show", ".", "own", name, ...(app ? [viewApp(app)] : [])];
  // The group exists: one more tab in it, without moving what is in front. Else the first run makes the group.
  return session ? [rex, "run", "-s", session, "--focus=false", ...pane] : [rex, "new", group, "--window", rowLabel("working", name), ...pane];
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

/** Where this pane sits, asked of Rex while the pane is open: once a tab is closed its block id names nothing. */
function ownPlace(rex: string): { session?: string; window?: string } {
  try {
    const w = JSON.parse(spawnSync(rex, ["whoami", "--json"], { encoding: "utf8", timeout: 8000 }).stdout);
    return { session: typeof w?.session_id === "string" ? w.session_id : process.env.REX_BLOCK, window: typeof w?.window_id === "string" ? w.window_id : undefined };
  } catch { return { session: process.env.REX_BLOCK }; }
}

/** The machine-wide lock sits in the fleet's own folder in this user's home (runs live in ~/fleet/worker/), never in the
 *  shared temp dir, where another user could hold or swap a fixed name. The name stays fixed because the lock is a mutex. */
const LOCK = join(homedir(), "fleet", "rex-view.lock");
/** One open or close at a time on this machine, so two runs never make two groups or leave an empty one (ISC-1559). */
function locked<T>(fn: () => T): T {
  const until = Date.now() + 6000;
  let held = false;
  try { mkdirSync(dirname(LOCK), { recursive: true, mode: 0o700 }); } catch { /* without the folder no lock is taken and fn runs after the wait, as before */ }
  while (!held && Date.now() < until) {
    try { mkdirSync(LOCK); held = true; } catch {
      try { if (Date.now() - statSync(LOCK).mtimeMs > 15_000) rmdirSync(LOCK); } catch { /* gone already */ }
      if (!held) spawnSync("sleep", ["0.1"]);
    }
  }
  try { return fn(); } finally { if (held) try { rmdirSync(LOCK); } catch { /* gone */ } }
}

let closing = false;
/**
 * Leave the group: with other tabs in it, close only this run's tab; as the last tab, end the group, since Rex keeps a
 * session whose last window closed as a header with nothing under it. Quiet when Rex is gone or refuses.
 */
function closeSession(rex: string | null, place: { session?: string; window?: string }): void {
  if (closing) return;
  closing = true;
  if (!rex || !place.session || !/^session:[0-9a-f-]+$/.test(place.session)) {
    const argv = closeArgv(rex, place.session);
    if (argv) spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 8000 });
    return;
  }
  locked(() => {
    const view = spawnSync(rex, ["window", "ls", "-s", place.session!, "--json"], { encoding: "utf8", timeout: 8000 }).stdout ?? "";
    const others = otherTabs(view, place.window);
    if (others !== null && others > 0 && place.window) spawnSync(rex, ["window", "close", "-s", place.session!, place.window], { stdio: "ignore", timeout: 8000 });
    else if (others === 0) { const argv = closeArgv(rex, place.session); if (argv) spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 8000 }); }
    // others === null: the group could not be read, so nothing is ended; the tab closes with its program.
  });
}

function open(dir: string, title: string, group?: string, app = ""): void {
  const rex = rexBinary();
  if (!rex) return;
  // Bounded and quiet: a Rex that is missing, old or refuses costs the run nothing (ISC-236).
  locked(() => {
    const label = groupLabel(group);
    const session = groupSession(spawnSync(rex, ["ls", "--json"], { encoding: "utf8", timeout: 8000 }).stdout ?? "", label);
    const argv = openArgv(rex, process.execPath, dir, title, label, session, app);
    spawnSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 8000 });
  });
}

async function show(dir: string, ownsSession: boolean, name = "", app = ""): Promise<void> {
  const file = join(dir, EVENTS);
  const rex = ownsSession ? rexBinary() : null;
  const place = rex ? ownPlace(rex) : {};
  const endSession = () => closeSession(rex, place);
  /** This run's own tab says where it stands, as a row on the coordinator does (ISC-1558). */
  const label = (state: keyof typeof LIGHT) => {
    if (!rex || !name || !place.window || !place.session || !/^session:/.test(place.session)) return;
    spawnSync(rex, ["window", "rename", "-s", place.session, place.window, rowLabel(state, name)], { stdio: "ignore", timeout: 8000 });
  };
  label("working");
  // A tab closed by hand ends the pane's program too, and would leave the same empty header.
  if (ownsSession) for (const sig of ["SIGHUP", "SIGTERM"] as const) process.once(sig, () => { endSession(); process.exit(0); });
  process.stdout.write(statusSequence("working", "Running", app));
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
      process.stdout.write(statusSequence(ok ? "done" : "error", ok ? "Finished" : "Run " + why, app));
      label(ok ? "done" : "error");
      if (fd >= 0) closeSync(fd);
      await sleep(LINGER_MS);
      if (ownsSession) endSession();
      return;
    }
    await sleep(400);
  }
}

if (import.meta.main) {
  const [mode, dir, title, extra, app] = process.argv.slice(2);
  if (mode === "open" && dir) open(dir, title ?? "", extra, app);
  else if (mode === "show" && dir) await show(dir, title === "own", extra ?? "", app);
  else { console.error("view.ts: open <runDir> <title> [group] [app] | show <runDir> [own] [name] [app]"); process.exit(2); }
}
