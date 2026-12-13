#!/usr/bin/env bun
/**
 * AgentPanes.ts — watch this session's subagents in Rex or the optional herdr backend.
 *
 * The `-sw` (show work) option runs `open` before its first dispatch. Any run that delegates may use it the same way.
 *
 *   open   [--session ID] [--idle-min N]   create a "Show work·<session>" workspace without moving focus; its Overview tab runs `watch`
 *   watch  --session ID --workspace ID --pane ID   overview of the session's agents; opens a pane per new agent running `follow`
 *   follow <agent-<id>.jsonl>               draw one agent like Claude Code's transcript, report it to herdr's sidebar
 *   close  [--session ID]                   close the show-work workspace `open` made for this session
 *
 * Rex runs one tab per agent without taking focus. Close the session in Rex to end it early.
 * In herdr each `follow` pane reports itself as an agent (`pane report-agent`, source `lifeos:showwork`), so the
 * sidebar lists it with its state, model and current tool, and herdr's done notifications and `agent wait` work.
 * Agents fill tabs two at a time, side by side, each tab named for its agents.
 *
 * Sources (read-only): <projects>/<key>/<session>/subagents/agent-<id>.{jsonl,meta.json} for Agent spawns, and
 * <session>/subagents/workflows/<run>/{agent-<id>.*,journal.jsonl} for Workflow agents.
 *
 * Every process it starts runs inside a terminal pane, so closing the workspace stops it. `watch` exits
 * after --idle-min minutes with no running agent, and `follow` keeps its finished screen for --linger-min minutes.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, openSync, readSync, closeSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { getClaudeDir } from "./Paths";
import { principalTimezone } from "./lib/Timezone";
import { invariant } from "./Invariant";

// ── pure model ──────────────────────────────────────────────────────────────

export interface AgentFile {
  id: string;
  jsonl: string;
  meta: string;
  /** The workflow run id when the agent belongs to a Workflow. */
  run?: string;
}

export interface AgentMeta {
  agentType?: string;
  description?: string;
  finished?: boolean;
}

const SOURCE = "lifeos:showwork";

/** Labels the workspace this tool owns, so `close` never touches one it did not make. */
export function workspaceLabel(session: string): string {
  return `Show work·${session.slice(0, 8)}`;
}

export function ownsWorkspace(label: string, session: string): boolean {
  return label === workspaceLabel(session);
}

/** Where agent `k` (0-based) goes: two per tab, side by side. Tab numbers count agent tabs only. */
export function placement(k: number): { tab: number; cell: number } {
  return { tab: 1 + Math.floor(k / 2), cell: k % 2 };
}

/** A tab is named for the agents in it: `Explore`, `Opus + Sonnet`, `Explore ×2`. */
export function tabName(types: string[]): string {
  const unique = [...new Set(types)];
  if (unique.length === 1 && types.length > 1) return `${unique[0]} ×${types.length}`;
  return unique.join(" + ");
}

/** Every agent transcript under a session's subagents folder, Agent spawns and Workflow agents alike. */
export function discoverAgents(sessionDir: string): AgentFile[] {
  const out: AgentFile[] = [];
  const scan = (dir: string, run?: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const m = /^agent-([a-z0-9]+)\.jsonl$/.exec(name);
      if (m) out.push({ id: m[1], jsonl: join(dir, name), meta: join(dir, `agent-${m[1]}.meta.json`), run });
    }
  };
  const sub = join(sessionDir, "subagents");
  scan(sub);
  const wf = join(sub, "workflows");
  if (existsSync(wf)) for (const run of readdirSync(wf)) scan(join(wf, run), run);
  return out;
}

/** Agent ids a Workflow journal records as finished (a `result` or `failed` entry). */
export function journalFinished(journalText: string): Set<string> {
  const done = new Set<string>();
  for (const line of journalText.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if ((r.type === "result" || r.type === "failed") && r.agentId) done.add(r.agentId);
    } catch { /* a torn last line is read on the next poll */ }
  }
  return done;
}

/** True once the transcript holds the agent's handback, the harness's own end-of-work call. */
export function handedBack(records: any[]): boolean {
  return records.some((r) => r.type === "assistant" && Array.isArray(r.message?.content) &&
    r.message.content.some((b: any) => b.type === "tool_use" && b.name === "SubagentHandback"));
}

/** One line naming what a tool call is doing, from the most telling field of its input. */
export function summarizeInput(input: any): string {
  if (!input || typeof input !== "object") return "";
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ??
    input.description ?? input.skill ?? input.prompt;
  const s = typeof pick === "string" ? pick : JSON.stringify(input);
  return oneLine(clean(tildePaths(s)), 140);
}

/**
 * Strips escape sequences and control characters (newlines kept), so transcript content, which can carry
 * untrusted web and tool output, never resets the scroll region, clears the screen or sets the title.
 */
export function clean(s: string): string {
  return s
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b[@-_]?/g, "")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Home paths read as `~/…`, the way Claude Code shows them, so narrow panes keep the part that matters. */
export function tildePaths(s: string, home = homedir()): string {
  return home ? s.split(home + "/").join("~/") : s;
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Cut to `width` terminal columns with an ellipsis; wide characters count as two. */
function fit(s: string, width: number): string {
  if (width <= 0) return "";
  if (Bun.stringWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = Bun.stringWidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** Cut to `width` at a word boundary when one is near, for names a person reads. */
function fitWords(s: string, width: number): string {
  if (s.length <= width) return s;
  const cut = s.slice(0, width - 1);
  if (s[width - 1] === " ") return `${cut}…`;
  const space = cut.lastIndexOf(" ");
  return `${space > width / 2 ? cut.slice(0, space) : cut}…`;
}

/** `claude-opus-5-5` → `Opus 5.5`; anything else is shown as given. */
export function modelLabel(id: string | undefined): string {
  if (!id) return "";
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(id);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

/** Context size: the last assistant message's input plus cache-read plus cache-creation tokens. */
export function ctxTokens(records: any[]): number {
  for (let i = records.length - 1; i >= 0; i--) {
    const u = records[i]?.type === "assistant" ? records[i].message?.usage : undefined;
    if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  }
  return 0;
}

export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function nextSeq(last: number, now: number): number {
  return Math.max(last + 1, now);
}

// Tokyo Night, the palette the herdr theme and Helm already use.
const HEX = { text: "#c0caf5", meta: "#828bb8", blue: "#7aa2f7", coral: "#d77757", green: "#9ece6a", red: "#f7768e" };
type Paint = (hex: keyof typeof HEX, s: string, bold?: boolean) => string;
const painter = (color: boolean): Paint => (hex, s, bold = false) => {
  if (!color || !s) return s;
  const h = HEX[hex];
  const rgb = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).join(";");
  return `\x1b[${bold ? "1;" : ""}38;2;${rgb}m${s}\x1b[0m`;
};

function toolResultText(content: any): string {
  return clean(Array.isArray(content) ? content.map((x: any) => x?.text ?? "").join("\n") : String(content ?? ""));
}

/**
 * The lines one transcript record draws, in Claude Code's own idiom: `● text`, `● Tool(arg)`, `  ⎿  result`.
 * The opening brief and thinking draw nothing. Every line fits `width`.
 */
export interface RenderState { lastText?: string; handbackIds?: Set<string>; pending?: Map<string, { name: string; arg: string }> }

/**
 * A tool call that carries an id waits for its result and draws with it, so parallel calls still read
 * call-then-result in pairs, and the bullet turns green or red the way Claude Code's does.
 */
export function renderRecord(rec: any, width: number, color = true, state: RenderState = {}): string[] {
  const p = painter(color);
  const content = rec?.message?.content;
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  const body = (prefix: string, text: string) => fit(text, width - prefix.length);
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (rec.type === "assistant" && b.type === "text" && b.text?.trim()) {
      state.lastText = b.text.trim();
      const lines = clean(b.text.trim()).split("\n");
      lines.slice(0, 12).forEach((l: string, i: number) =>
        out.push(i === 0 ? `${p("text", "●")} ${p("text", body("● ", l))}` : `  ${p("text", body("  ", l))}`));
      if (lines.length > 12) out.push(p("meta", `  … +${lines.length - 12} lines`));
    } else if (rec.type === "assistant" && b.type === "tool_use") {
      if (b.name === "SubagentHandback") {
        // Its tool result is the harness's receipt, never news; the result branch skips it by id.
        if (b.id) (state.handbackIds ??= new Set()).add(b.id);
        out.push(`${p("green", "●")} ${p("green", "Handback", true)}`);
        // The handback usually repeats the final text just drawn; draw it only when it says something new.
        const msgText = String(b.input?.message ?? "").trim();
        if (!msgText || msgText === state.lastText) continue;
        const msg = clean(msgText).split("\n");
        out.push(...msg.slice(0, 10).map((l: string) => `  ${p("text", body("  ", l))}`));
        if (msg.length > 10) out.push(p("meta", `  … +${msg.length - 10} lines`));
      } else {
        const name = String(b.name);
        const arg = body(`● ${name}()`, summarizeInput(b.input));
        if (b.id) (state.pending ??= new Map()).set(b.id, { name, arg });
        else out.push(`${p("blue", "●")} ${p("text", name, true)}${p("meta", `(${arg})`)}`);
      }
    } else if (rec.type === "user" && b.type === "tool_result") {
      if (b.tool_use_id && state.handbackIds?.has(b.tool_use_id)) continue;
      const call = b.tool_use_id ? state.pending?.get(b.tool_use_id) : undefined;
      if (call) {
        state.pending!.delete(b.tool_use_id);
        out.push(`${p(b.is_error ? "red" : "green", "●")} ${p("text", call.name, true)}${p("meta", `(${call.arg})`)}`);
      }
      const lines = toolResultText(b.content).split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
      const pre = "  ⎿  ";
      if (b.is_error) {
        out.push(`${p("meta", pre)}${p("red", body(pre, `Error: ${lines[0] ?? ""}`))}`);
      } else if (!lines.length) {
        out.push(`${p("meta", pre)}${p("meta", "(no output)")}`);
      } else {
        out.push(`${p("meta", pre)}${p("text", body(pre, lines[0].trim()))}`);
        if (lines.length > 1) out.push(p("meta", `     … +${lines.length - 1} lines`));
      }
    }
  }
  return out;
}

/** The pane's opening box: agent type and model, its task, its working directory. */
export function header(m: { type: string; model: string; task: string; cwd: string }, width: number, color = true): string[] {
  const p = painter(color);
  const W = Math.max(12, Math.min(width, 72));
  const inner = W - 4;
  const row = (plain: string, paint: (s: string) => string) => {
    const s = fit(clean(plain), inner);
    return `${p("meta", "│")} ${paint(s)}${" ".repeat(Math.max(0, inner - Bun.stringWidth(s)))} ${p("meta", "│")}`;
  };
  // An agent named for its model (`Haiku` on Haiku 5.5) shows the model once.
  const who = m.model && m.model.startsWith(m.type) ? `✻ ${m.model}` : `✻ ${m.type}${m.model ? ` · ${m.model}` : ""}`;
  return [
    p("meta", `╭${"─".repeat(W - 2)}╮`),
    row(who, (s) => p("coral", s, true)),
    row(m.task, (s) => p("text", s)),
    row(m.cwd, (s) => p("meta", s)),
    p("meta", `╰${"─".repeat(W - 2)}╯`),
  ];
}

const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** The footer pinned under the transcript. */
export function footer(s: { done: boolean; elapsedMs: number; tools: number; ctx: number; frame: number }, color = true, width = Infinity): string {
  const p = painter(color);
  const tail = ` · ${s.tools} tool${s.tools === 1 ? "" : "s"} · ${fmtTokens(s.ctx)} ctx`;
  const head = s.done ? `✓ Done in ${fmtElapsed(s.elapsedMs)}` : `${SPIN[s.frame % SPIN.length]} Working… ${fmtElapsed(s.elapsedMs)}`;
  // The footer sits on the last row, outside the scroll region, where a wrap would overprint it on every redraw.
  if (Bun.stringWidth(head + tail) > width) return p(s.done ? "green" : "coral", fit(head + tail, width), true);
  if (s.done) return `${p("green", `✓ Done in ${fmtElapsed(s.elapsedMs)}`, true)}${p("meta", tail)}`;
  return `${p("coral", `${SPIN[s.frame % SPIN.length]} Working…`, true)}${p("meta", ` ${fmtElapsed(s.elapsedMs)}${tail}`)}`;
}

/** `herdr pane report-agent` argv: working until the agent is done, then idle. */
export function stateReport(r: { pane: string; type: string; done: boolean; seq: number }): string[] {
  return ["pane", "report-agent", r.pane, "--source", SOURCE, "--agent", r.type, "--state", r.done ? "idle" : "working", "--seq", String(r.seq)];
}

/** `herdr pane report-metadata` argv: the sidebar name, `model` and `doing` tokens, and 24-hour state labels. */
export function metadataReport(r: {
  pane: string; type: string; task: string; model: string; doing: string;
  startedHHmm: string; doneHHmm?: string; seq: number; room: number;
}): string[] {
  const argv = ["pane", "report-metadata", r.pane, "--source", SOURCE, "--agent", r.type,
    "--display-agent", fitWords(`${r.type}: ${r.task}`, r.room)];
  if (r.model) argv.push("--token", `model=${r.model}`);
  argv.push("--token", `doing=${r.doneHHmm ? "✓ done" : r.doing}`);
  argv.push("--state-label", `working=working since ${r.startedHHmm}`);
  if (r.doneHHmm) argv.push("--state-label", `idle=✓ done ${r.doneHHmm}`);
  argv.push("--seq", String(r.seq));
  return argv;
}

/** What one agent's transcript says so far: model, tools used, context, current tool, start and end. */
export interface AgentStats {
  model: string; tools: number; ctx: number; doing: string; handedBack: boolean; startMs?: number; endMs?: number; cwd?: string;
}

export const emptyStats = (): AgentStats => ({ model: "", tools: 0, ctx: 0, doing: "", handedBack: false });

/** Folds one record into the stats, so a pane pays for each record once instead of rescanning the transcript. */
export function foldStats(st: AgentStats, r: any): AgentStats {
  const ts = r?.timestamp ? Date.parse(r.timestamp) : NaN;
  if (st.startMs === undefined && !Number.isNaN(ts)) st.startMs = ts;
  st.cwd ??= r?.cwd;
  if (r?.type !== "assistant") return st;
  if (r.message?.model) st.model = modelLabel(r.message.model);
  const u = r.message?.usage;
  if (u) st.ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  for (const b of Array.isArray(r.message?.content) ? r.message.content : []) {
    if (b?.type !== "tool_use") continue;
    if (b.name === "SubagentHandback") { st.handedBack = true; if (!Number.isNaN(ts)) st.endMs = ts; continue; }
    st.tools++;
    st.doing = oneLine(`${b.name} ${summarizeInput(b.input)}`, 60);
  }
  return st;
}

export function statsOf(records: any[]): AgentStats {
  return records.reduce(foldStats, emptyStats());
}

// ── io ──────────────────────────────────────────────────────────────────────

const SELF = import.meta.path;

function herdr(args: string[]): any {
  const p = Bun.spawnSync(["herdr", ...args], { stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString();
  if (p.exitCode !== 0) throw new Error(`herdr ${args[0]} ${args[1] ?? ""} failed: ${p.stderr.toString().trim() || out.trim()}`);
  try { return JSON.parse(out); } catch { return out; }
}

/** A sidebar report: capped at two seconds, and a failure never touches the pane. */
function report(argv: string[]): void {
  try { Bun.spawnSync(["herdr", ...argv], { stdout: "ignore", stderr: "ignore", timeout: 2000 }); } catch { /* ignored by design */ }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function hhmm(ms: number): string {
  let timeZone: string | undefined;
  try { timeZone = principalTimezone(); } catch { /* fall back to the machine's zone */ }
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(ms);
}

/** Room the sidebar's agent row has for the display name, from herdr's own sidebar width. */
function sidebarRoom(model: string): number {
  let width = 34;
  try {
    const m = /^\s*sidebar_width\s*=\s*(\d+)/m.exec(readFileSync(join(homedir(), ".config", "herdr", "config.toml"), "utf8"));
    if (m) width = Number(m[1]);
  } catch { /* default width */ }
  return Math.max(12, width - 4 - (model ? model.length + 3 : 0));
}

export function findSessionDir(session: string, projectsDir = join(getClaudeDir(), "projects")): string | null {
  if (!existsSync(projectsDir)) return null;
  for (const key of readdirSync(projectsDir)) {
    const d = join(projectsDir, key, session);
    if (existsSync(d) && statSync(d).isDirectory()) return d;
  }
  return null;
}

function readMeta(path: string): AgentMeta {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; }
}

function isFinished(a: AgentFile, finishedRuns: Map<string, Set<string>>): boolean {
  if (readMeta(a.meta).finished) return true;
  if (a.run && finishedRuns.get(a.run)?.has(a.id)) return true;
  return false;
}

function runFinished(sessionDir: string): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  const wf = join(sessionDir, "subagents", "workflows");
  if (!existsSync(wf)) return m;
  for (const run of readdirSync(wf)) {
    const j = join(wf, run, "journal.jsonl");
    m.set(run, existsSync(j) ? journalFinished(readFileSync(j, "utf8")) : new Set());
  }
  return m;
}

/** Reads a growing JSONL file from where it left off; a torn last line, or a character torn across reads, waits for the next poll. */
export class Tail {
  offset = 0;
  carry: Buffer = Buffer.alloc(0);
  constructor(readonly file: string) {}
  poll(): any[] {
    const size = existsSync(this.file) ? statSync(this.file).size : 0;
    if (size <= this.offset) return [];
    const fd = openSync(this.file, "r");
    const buf = Buffer.alloc(size - this.offset);
    readSync(fd, buf, 0, buf.length, this.offset);
    closeSync(fd);
    this.offset = size;
    // Split on the newline byte before decoding, so a multibyte character is never cut in half.
    const all = Buffer.concat([this.carry, buf]);
    const last = all.lastIndexOf(0x0a);
    if (last < 0) { this.carry = all; return []; }
    this.carry = Buffer.from(all.subarray(last + 1));
    const fresh: any[] = [];
    for (const line of all.subarray(0, last).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      try { fresh.push(JSON.parse(line)); } catch { /* skipped */ }
    }
    return fresh;
  }
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function requireHerdr(): void {
  if (process.env.HERDR_ENV !== "1") {
    console.error("AgentPanes needs a Rex block or a herdr pane. Nothing opened.");
    process.exit(2);
  }
}

function sessionArg(argv: string[]): string {
  const s = arg(argv, "--session") ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!s) { console.error("AgentPanes: no --session and no CLAUDE_CODE_SESSION_ID."); process.exit(2); }
  return s;
}

/** Where a running watcher records its pid, so a reused workspace can tell whether anyone is still watching. */
function watcherPidFile(session: string): string {
  const dir = join(getClaudeDir(), "LIFEOS", "MEMORY", "STATE", "showwork");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${session.replace(/[^A-Za-z0-9-]/g, "")}.pid`);
}

function watcherAlive(session: string): boolean {
  try {
    const pid = Number(readFileSync(watcherPidFile(session), "utf8"));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

function watchCommand(session: string, ws: string, pane: string, idle: string, firstTab: number): string {
  return `bun ${shellQuote(SELF)} watch --session ${shellQuote(session)} --workspace ${shellQuote(ws)} --pane ${shellQuote(pane)} ` +
    `--idle-min ${shellQuote(idle)} --first-tab ${firstTab}`;
}

/** Keep transcripts and labels out of shell source. Only the dedicated watcher starts followers. */
export function rexWatchArgs(session: string, idle: string, existing?: string): string[] {
  const label = "Show work·" + session;
  const watch = ["--shell=none", "--", process.execPath, SELF, "watch", "--session", session, "--rex", "--workspace", label, "--idle-min", idle];
  return existing
    ? ["run", "--session", existing, "--focus=false", "--label", "Overview", ...watch]
    : ["new", label, "--window", "Overview", ...watch];
}

export function rexFollowArgs(workspace: string, title: string, file: string): string[] {
  return ["run", "--session", workspace, "--focus=false", "--label", oneLine(title, 40),
    "--shell=none", "--", process.execPath, SELF, "follow", file];
}

function rex(args: string[]): string {
  invariant(args[0] === "ls" || args[0] === "new" || args[0] === "run", "show work can only list or create Rex terminals");
  const p = Bun.spawnSync(["rex", "--autostart=false", ...args], { timeout: 5000, stderr: "pipe" });
  if (!p.success) throw new Error("Rex show work failed: " + p.stderr.toString().trim());
  return p.stdout.toString();
}

function cmdOpen(argv: string[]): void {
  const session = sessionArg(argv);
  const idle = arg(argv, "--idle-min") ?? "20";
  if (process.env.REX_BLOCK) {
    const label = "Show work·" + session;
    const sessions = JSON.parse(rex(["ls", "--json"])).sessions;
    const mine = sessions.filter((s: { label: string }) => s.label === label);
    if (mine.length > 1) throw new Error("Ambiguous Rex show-work session");
    const existing = mine[0]?.session_id;
    if (!existing || !watcherAlive(session)) rex(rexWatchArgs(session, idle, existing));
    console.log(JSON.stringify({ workspace: label, reused: !!existing }));
    return;
  }
  requireHerdr();
  const spaces = herdr(["workspace", "list"])?.result?.workspaces ?? [];
  const existing = spaces.find((w: any) => ownsWorkspace(w.label ?? "", session));
  if (existing) {
    const ws = existing.workspace_id;
    if (watcherAlive(session)) {
      console.log(JSON.stringify({ workspace: ws, reused: true }));
      return;
    }
    // The watcher stops after its idle time; a later -sw restarts it in the Overview pane, and its agents start on a fresh tab.
    const tabs = herdr(["tab", "list", "--workspace", ws])?.result?.tabs ?? [];
    const overview = tabs.find((t: any) => t.label === "Overview") ?? tabs[0];
    const panes = herdr(["pane", "list", "--workspace", ws])?.result?.panes ?? [];
    const pane = panes.find((p: any) => p.tab_id === overview?.tab_id)?.pane_id;
    if (!pane) throw new Error(`AgentPanes: no Overview pane in ${ws}`);
    herdr(["pane", "run", pane, watchCommand(session, ws, pane, idle, Math.max(1, tabs.length))]);
    console.log(JSON.stringify({ workspace: ws, pane, reused: true, restarted: true }));
    return;
  }
  const created = herdr(["workspace", "create", "--label", workspaceLabel(session), "--cwd", process.cwd(), "--no-focus"]).result;
  const ws = created.workspace.workspace_id;
  const pane = created.root_pane.pane_id;
  herdr(["tab", "rename", created.tab.tab_id, "Overview"]);
  herdr(["pane", "run", pane, watchCommand(session, ws, pane, idle, 1)]);
  herdr(["pane", "rename", pane, "Overview"]);
  console.log(JSON.stringify({ workspace: ws, pane, reused: false }));
}

interface AgentTab { tab: string; cells: string[]; types: string[] }

/** The pane for agent number `k`: opens a tab for every second agent and splits the first cell right for the next. */
function placePane(ws: string, tabs: Map<number, AgentTab>, k: number, type: string): string {
  const { tab, cell } = placement(k);
  let t = tabs.get(tab);
  if (!t) {
    const created = herdr(["tab", "create", "--workspace", ws, "--label", tabName([type]), "--cwd", process.cwd(), "--no-focus"]).result;
    t = { tab: created.tab.tab_id, cells: [created.root_pane.pane_id], types: [type] };
    tabs.set(tab, t);
    return t.cells[0];
  }
  const pane = herdr(["pane", "split", t.cells[0], "--direction", "right", "--ratio", "0.5", "--cwd", process.cwd(), "--no-focus"]).result.pane.pane_id;
  t.cells[cell] = pane;
  t.types.push(type);
  herdr(["tab", "rename", t.tab, tabName(t.types)]);
  return pane;
}

async function cmdWatch(argv: string[]): Promise<void> {
  const session = sessionArg(argv);
  const ws = arg(argv, "--workspace")!;
  const inRex = argv.includes("--rex");
  invariant(!inRex || ws === "Show work·" + session, "Rex watcher needs its dedicated session");
  const idleMs = Number(arg(argv, "--idle-min") ?? "20") * 60_000;
  // A restarted watcher places its agents after the tabs an earlier one filled.
  const offset = 2 * (Math.max(1, Number(arg(argv, "--first-tab") ?? "1")) - 1);
  const p = painter(true);
  const pidFile = watcherPidFile(session);
  invariant(session.length > 0 && process.pid > 0, "watcher must identify a session and process");
  writeFileSync(pidFile, String(process.pid));
  process.on("exit", () => {
    process.stdout.write("\x1b[?25h");
    try { if (readFileSync(pidFile, "utf8") === String(process.pid)) rmSync(pidFile); } catch { /* already gone */ }
  });
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  // The session folder appears only with the first spawn, so it is looked up until found.
  let sessionDir = findSessionDir(session);
  const tabs = new Map<number, AgentTab>();
  const shown = new Map<string, { type: string; task: string; tail: Tail; st: AgentStats }>();
  let placed = 0;
  // Agents that already finished before the watcher started stay out of the panes.
  const startedAt = Date.now();
  let lastBusy = Date.now();

  while (true) {
    sessionDir ??= findSessionDir(session);
    const agents = sessionDir ? discoverAgents(sessionDir) : [];
    const fin = sessionDir ? runFinished(sessionDir) : new Map();
    let running = 0;
    for (const a of agents) {
      const done = isFinished(a, fin);
      if (!done) running++;
      if (shown.has(a.id)) continue;
      let mtime = 0;
      try { mtime = statSync(a.jsonl).mtimeMs; } catch { continue; }
      if (done && mtime < startedAt) continue;
      const meta = readMeta(a.meta);
      const type = meta.agentType ?? "agent";
      const task = meta.description ?? a.id;
      try {
        if (inRex) rex(rexFollowArgs(ws, `${type}: ${task}`, a.jsonl));
        else {
          const pane = placePane(ws, tabs, placed + offset, type);
          placed++;
          herdr(["pane", "run", pane, `bun ${shellQuote(SELF)} follow ${shellQuote(a.jsonl)}`]);
          herdr(["pane", "rename", pane, oneLine(`${type}: ${task}`, 40)]);
        }
      } catch (e) {
        console.error(String(e));
      }
      shown.set(a.id, { type, task, tail: new Tail(a.jsonl), st: emptyStats() });
    }
    if (running > 0) lastBusy = Date.now();

    const cols = process.stdout.columns || 100;
    const lines: string[] = [];
    let working = 0;
    const rows: string[] = [];
    for (const a of agents) {
      const s = shown.get(a.id);
      if (!s) continue;
      for (const r of s.tail.poll()) foldStats(s.st, r);
      const st = s.st;
      const done = isFinished(a, fin);
      if (!done) working++;
      const mark = done ? p("green", "✓") : p("blue", "●");
      let end = Date.now();
      if (done) { try { end = st.endMs ?? statSync(a.jsonl).mtimeMs; } catch { /* keep now */ } }
      const elapsed = st.startMs ? fmtElapsed(end - st.startMs) : "";
      const right = `${st.model.padEnd(10)} ${elapsed.padStart(7)}  ${String(st.tools).padStart(3)} tools  ${fmtTokens(st.ctx).padStart(5)} ctx`;
      const room = Math.max(10, cols - right.length - 6);
      const left = fit(clean(`${s.type}: ${s.task}`), room);
      rows.push(` ${mark} ${p("text", left + " ".repeat(Math.max(0, room - Bun.stringWidth(left))), true)} ${p("meta", right)}`);
      if (!done && st.doing) rows.push(`   ${p("meta", "⎿  ")}${p("meta", fit(st.doing, cols - 8))}`);
    }
    lines.push(`${p("coral", "✻ Show work", true)} ${p("meta", `· session ${session.slice(0, 8)}`)}`);
    lines.push(`${p("blue", `${working} working`, true)}${p("meta", " · ")}${p("green", `${shown.size - working} done`, true)}`);
    lines.push("", ...rows);
    if (!shown.size) lines.push(p("meta", "  Waiting for the first agent…"));
    process.stdout.write(`\x1b[?25l\x1b[H\x1b[2J${lines.join("\n")}\n`);
    if (Date.now() - lastBusy > idleMs) {
      process.stdout.write(`\n${p("meta", `No agent running for ${idleMs / 60_000} min; overview stopped. The next -sw restarts it here.`)}\n`);
      return;
    }
    await Bun.sleep(1000);
  }
}

/** A scroll region above a two-line footer, so the transcript scrolls and the footer stays put. */
class PinnedScreen {
  rows = process.stdout.rows || 40;
  cols = process.stdout.columns || 100;
  private last = "";
  private ended = false;
  private w(s: string) { process.stdout.write(s); }
  setup(): void {
    this.w("\x1b[?25l\x1b[H\x1b[2J");
    this.region();
  }
  /**
   * Sets the scroll region from the current size. On a resize the old footer rows are wiped first (after a grow
   * they sit inside the region), and the cursor goes to the region's last row, never below it, since DECSTBM homes it.
   */
  region(resize = false): void {
    const old = this.rows;
    this.rows = process.stdout.rows || this.rows;
    this.cols = process.stdout.columns || this.cols;
    const wipe = resize ? [old - 1, old].filter((r) => r >= 1 && r <= this.rows).map((r) => `\x1b[${r};1H\x1b[2K`).join("") : "";
    this.w(`${wipe}\x1b[1;${Math.max(2, this.rows - 2)}r${resize ? `\x1b[${Math.max(1, this.rows - 2)};1H` : ""}`);
    if (this.last) this.footer(this.last);
  }
  /** Each line erases to its end, so a shorter line never leaves part of an older one behind. */
  print(lines: string[]): void {
    for (const l of lines) this.w(`${l}\x1b[K\n`);
  }
  footer(text: string): void {
    this.last = text;
    const rule = painter(true)("meta", "─".repeat(this.cols));
    this.w(`\x1b7\x1b[${this.rows - 1};1H\x1b[2K${rule}\x1b[${this.rows};1H\x1b[2K${text}\x1b8`);
  }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.w(`\x1b[r\x1b[${this.rows};1H\n\x1b[?25h`);
  }
}

async function cmdFollow(argv: string[]): Promise<void> {
  const file = argv[0];
  if (!file || !existsSync(file)) { console.error(`AgentPanes follow: no transcript at ${file}`); process.exit(2); }
  const lingerMs = Number(arg(argv, "--linger-min") ?? "20") * 60_000;
  const id = /agent-([a-z0-9]+)\.jsonl$/.exec(file)?.[1] ?? "";
  const metaPath = join(dirname(file), `agent-${id}.meta.json`);
  const journal = join(dirname(file), "journal.jsonl");
  const meta = readMeta(metaPath);
  const type = meta.agentType ?? "agent";
  const task = meta.description ?? id;
  const pane = process.env.REX_BLOCK ? undefined : process.env.HERDR_PANE_ID;

  const screen = new PinnedScreen();
  const tail = new Tail(file);
  const st = emptyStats();
  const drawn: RenderState = {};
  let headerDrawn = false;
  let lastGrowth = Date.now();
  let seq = 0;
  let reported = { done: false, doing: "", at: 0 };
  let done = false;
  let frame = 0;
  const openedAt = Date.now();

  const elapsed = () => (done ? st.endMs ?? lastGrowth : Date.now()) - (st.startMs ?? openedAt);
  const drawFooter = () => screen.footer(footer({ done, elapsedMs: elapsed(), tools: st.tools, ctx: st.ctx, frame: frame++ }, true, screen.cols));
  // Throttled to one doing-change a second; called every tick, so a change made inside the throttle still lands.
  const sendReports = (force = false) => {
    if (!pane) return;
    const changed = done !== reported.done || (st.doing !== reported.doing && Date.now() - reported.at > 1000);
    if (!force && !changed) return;
    seq = nextSeq(seq, Date.now());
    report(stateReport({ pane, type, done, seq }));
    seq = nextSeq(seq, Date.now());
    report(metadataReport({
      pane, type, task, model: st.model, doing: st.doing, startedHHmm: hhmm(st.startMs ?? openedAt),
      doneHHmm: done ? hhmm(st.endMs ?? Date.now()) : undefined, seq, room: sidebarRoom(st.model),
    }));
    reported = { done, doing: st.doing, at: Date.now() };
  };
  // Every way out restores the terminal: signals, the normal exits and an uncaught error alike.
  process.on("exit", () => screen.end());
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.stdout.on("resize", () => { screen.region(true); drawFooter(); });

  screen.setup();
  setInterval(() => { if (!done) drawFooter(); }, 100);
  sendReports(true);

  while (true) {
    const fresh = tail.poll();
    if (fresh.length) {
      lastGrowth = Date.now();
      for (const r of fresh) foldStats(st, r);
      // A finished agent that is resumed goes back to working.
      if (done) done = false;
      // The header waits for the first model reply, which is the first record that names the model.
      if (!headerDrawn && st.model) {
        screen.print([...header({ type, model: st.model, task, cwd: tildePaths(st.cwd ?? process.cwd()) }, screen.cols), ""]);
        headerDrawn = true;
      }
      if (headerDrawn) for (const rec of fresh) screen.print(renderRecord(rec, screen.cols, true, drawn));
    }
    sendReports();
    let finished = st.handedBack || Boolean(readMeta(metaPath).finished);
    if (!finished && existsSync(journal)) {
      try { finished = journalFinished(readFileSync(journal, "utf8")).has(id); } catch { /* read on the next tick */ }
    }
    if (finished && !done && Date.now() - lastGrowth > 2000) {
      done = true;
      drawFooter();
      sendReports(true);
    }
    if (done && Date.now() - lastGrowth > lingerMs) process.exit(0);
    if (!done && Date.now() - lastGrowth > 30 * 60_000) {
      screen.footer(painter(true)("meta", fit("No output for 30 min; stopped following.", screen.cols)));
      done = true;
      sendReports(true);
      process.exit(0);
    }
    await Bun.sleep(300);
  }
}

function cmdClose(argv: string[]): void {
  if (process.env.REX_BLOCK) {
    console.log("Close the Show work·" + sessionArg(argv) + " session in Rex to stop watching.");
    return;
  }
  requireHerdr();
  const session = sessionArg(argv);
  const spaces = herdr(["workspace", "list"])?.result?.workspaces ?? [];
  const mine = spaces.filter((w: any) => ownsWorkspace(w.label ?? "", session));
  for (const w of mine) herdr(["workspace", "close", w.workspace_id]);
  console.log(JSON.stringify({ closed: mine.map((w: any) => w.workspace_id) }));
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "open") cmdOpen(rest);
  else if (cmd === "watch") await cmdWatch(rest);
  else if (cmd === "follow") await cmdFollow(rest);
  else if (cmd === "close") cmdClose(rest);
  else {
    console.log("usage: AgentPanes.ts open [--session ID] [--idle-min N] | watch … | follow <agent.jsonl> [--linger-min N] | close [--session ID]");
    process.exit(cmd ? 2 : 0);
  }
}
