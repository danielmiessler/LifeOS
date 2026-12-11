#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * HookRegistry.ts — prints the one table of every hook that runs, read from the code that runs them.
 *
 * HookSystem.md points at this table instead of keeping a registry by hand, because a hand-kept list drifts from the
 * live registrations. The table is rebuilt from:
 *
 *   - settings.json `hooks` (the generated registration truth): every command, in both the direct-exec form
 *     (`$HOME/.claude/hooks/<Name>.hook.ts`) and the `bun <path>` form, plus shell lists (`a; b`, `[ … ] || c`, `sh -c '…'`);
 *   - dispatcher members: a running hook that imports another hook's `run`, loads members by name
 *     (`${name}.hook.ts`), or spawns a hook file by path. Member tools come from the dispatcher's own `Key: [names]` map,
 *     and a `new Set([...])` whose name says ADVIS downgrades that member's block to advice;
 *   - the LifeOSHooks plugin (skills/LifeOSHooks/hooks/hooks.json): its function-hook events, and every hook module its
 *     host bridge (HookBridge.ts) imports, traced verb → plugin event;
 *   - the Codex bridge (LIFEOS/CODEX/Bridge.ts): a settings registration on one of its CODEX_EVENTS that SKIP_LIST does
 *     not name also runs under Codex;
 *   - the Relay bridge (LIFEOS/RELAY/bridge/session.ts): the hook it registers per text session through `--settings`,
 *     and the hook modules whose `run` it imports.
 *
 * Each row: event, file, one-line job (the file's header comment), blocks or advises (from the code's output shapes;
 * an `async` registration can only advise), and door.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/HookRegistry.ts            print the generated block
 *   bun LIFEOS/TOOLS/HookRegistry.ts --write    replace the block between the markers in HookSystem.md
 *   bun LIFEOS/TOOLS/HookRegistry.ts --check    exit 1 when the committed block differs from fresh output
 *   --root <dir>   install root (default: two levels above this file)
 *   --home <dir>   what $HOME and ~ expand to in a command (default: os.homedir())
 *   --doc <path>   the doc holding the markers (default: <root>/LIFEOS/DOCUMENTATION/Hooks/HookSystem.md)
 *
 * Exit: 0 ok · 1 --check found drift, or the doc has no marker pair · 2 the registry could not be built, the doc
 * could not be written, or a flag is wrong. Read-only except --write, which touches only the marker-fenced block.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { invariant } from "./Invariant.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export type Effect = "blocks" | "advises" | "advises (async)" | "unknown (external)" | "file missing";

export interface Row {
  event: string;
  /** Install-relative path (`hooks/<Name>.hook.ts`) or an external program label (`~/.local/bin/x`, `rex`). */
  file: string;
  job: string;
  effect: Effect;
  doors: string[];
}

export interface HookEntry { type?: string; command?: string; url?: string; timeout?: number; async?: boolean }
export interface Registration { matcher?: string; hooks?: HookEntry[] }
export interface CodexDoor { events: readonly string[]; skip: RegExp }

export interface Install {
  root: string;
  home: string;
  settingsHooks: Record<string, Registration[]>;
  codex: CodexDoor | null;
}

export type Script = { kind: "install"; rel: string } | { kind: "external"; label: string };

/** Claude Code's lifecycle order; events the harness adds later sort after these, alphabetically. */
export const EVENT_ORDER = [
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure",
  "Notification", "SubagentStart", "SubagentStop", "Stop", "StopFailure", "PreCompact", "PostCompact",
  "ConfigChange", "SessionEnd",
] as const;

export const START_MARKER = "<!-- hook-registry:start -->";
export const END_MARKER = "<!-- hook-registry:end -->";

const PLUGIN_MANIFEST = "skills/LifeOSHooks/hooks/hooks.json";
const CODEX_BRIDGE = "LIFEOS/CODEX/Bridge.ts";
const RELAY_SESSION = "LIFEOS/RELAY/bridge/session.ts";
const DOC_PATH = "LIFEOS/DOCUMENTATION/Hooks/HookSystem.md";

// ── Source text helpers ──────────────────────────────────────────────────────

/** File text under the install root, or null when the file is absent. Any other read error propagates. */
export function readRel(root: string, rel: string): string | null {
  const p = join(root, rel);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

/**
 * Code with comments removed and string, template and regex-literal contents kept. Templates nest through `${…}`;
 * quotes ' and " end at a newline, so one stray quote cannot swallow the file; a `/` after an operator or an opening
 * bracket starts a regex literal that runs to its closing slash on the same line. Approximate by design: it feeds
 * pattern scans, never an evaluator.
 */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  // Frames: a template body, or code (the root, or a `${…}` expression with its own brace depth).
  const stack: Array<{ kind: "tpl" } | { kind: "code"; depth: number; inTemplate: boolean }> = [{ kind: "code", depth: 0, inTemplate: false }];
  let lastSignificant = "";
  while (i < src.length) {
    const frame = stack[stack.length - 1]!;
    const c = src[i]!;
    const n = src[i + 1];
    if (frame.kind === "tpl") {
      out += c;
      if (c === "\\" && n !== undefined) { out += n; i += 2; continue; }
      if (c === "`") { stack.pop(); lastSignificant = "`"; i++; continue; }
      if (c === "$" && n === "{") { out += n; stack.push({ kind: "code", depth: 0, inTemplate: true }); lastSignificant = "{"; i += 2; continue; }
      i++;
      continue;
    }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      out += " ";
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
      lastSignificant = c;
      continue;
    }
    if (c === "`") { out += c; stack.push({ kind: "tpl" }); i++; continue; }
    if (c === "/" && (lastSignificant === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        const d = src[j]!;
        if (d === "\\") { j += 2; continue; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) break;
        j++;
      }
      out += src.slice(i, Math.min(j + 1, src.length));
      i = j + 1;
      lastSignificant = "/";
      continue;
    }
    if (c === "{") frame.depth++;
    if (c === "}") {
      if (frame.depth === 0 && frame.inTemplate) { stack.pop(); out += c; lastSignificant = "}"; i++; continue; }
      frame.depth = Math.max(0, frame.depth - 1);
    }
    if (!/\s/.test(c)) lastSignificant = c;
    out += c;
    i++;
  }
  return out;
}

/** Code with import statements and dynamic import specifiers removed, so a path scan sees only runtime literals. */
function withoutImports(code: string): string {
  return code
    .replace(/^\s*import\s[^;]*?from\s*["'][^"']+["'];?/gm, "")
    .replace(/^\s*import\s*["'][^"']+["'];?/gm, "")
    .replace(/import\(\s*["'`][^"'`]+["'`]\s*\)/g, "import()");
}

function nameOf(file: string): string {
  return basename(file).replace(/\.hook\.(?:ts|sh)$/, "").replace(/\.(?:ts|sh|js|mjs)$/, "");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── Command parsing (both registration forms) ────────────────────────────────

/** Split a shell command into simple-command token lists on unquoted `;`, `&&`, `||`, `|` and `&`. */
export function shellSegments(cmd: string): string[][] {
  const segs: string[][] = [];
  let cur: string[] = [];
  let tok = "";
  let has = false;
  let q: "'" | '"' | null = null;
  const flush = (): void => { if (has) { cur.push(tok); tok = ""; has = false; } };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && i + 1 < cmd.length) tok += cmd[++i];
      else tok += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === "\\" && i + 1 < cmd.length) { tok += cmd[++i]; has = true; continue; }
    if (/\s/.test(c)) { flush(); continue; }
    const redirectAmp = c === "&" && tok.endsWith(">");
    if ((c === ";" || c === "|" || c === "&") && !redirectAmp) {
      flush();
      if ((c === "|" || c === "&") && cmd[i + 1] === c) i++;
      if (cur.length) segs.push(cur);
      cur = [];
      continue;
    }
    tok += c;
    has = true;
  }
  flush();
  if (cur.length) segs.push(cur);
  return segs;
}

const INTERPRETERS = new Set(["bun", "node", "bash", "sh", "zsh", "exec", "env"]);
const NO_SCRIPT = new Set(["true", "false", ":", "[", "[[", "test", "echo", "printf", "cd"]);

function expandHome(token: string, home: string): string {
  return token.replace(/^~(?=\/|$)/, home).replace(/\$\{HOME\}|\$HOME\b/g, home);
}

function realOr(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** The scripts one settings `command` runs: install files by relative path, anything else as an external label. */
export function scriptsOf(command: string, root: string, home: string): Script[] {
  const out: Script[] = [];
  for (const tokens of shellSegments(command)) {
    let i = 0;
    let inner: string | null = null;
    while (i < tokens.length) {
      const t = tokens[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\d*[<>]/.test(t)) { i++; continue; }
      if (INTERPRETERS.has(basename(t))) {
        i++;
        if (tokens[i] === "run") i++;
        if (tokens[i] === "-c" && i + 1 < tokens.length) { inner = tokens[i + 1]!; break; }
        while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
        continue;
      }
      break;
    }
    if (inner !== null) { out.push(...scriptsOf(inner, root, home)); continue; }
    const prog = tokens[i];
    if (prog === undefined || NO_SCRIPT.has(prog)) continue;
    const expanded = expandHome(prog, home);
    if (!isAbsolute(expanded)) { out.push({ kind: "external", label: prog }); continue; }
    const rel = installRel(expanded, root);
    if (rel !== null) { out.push({ kind: "install", rel }); continue; }
    out.push({ kind: "external", label: expanded.startsWith(home + "/") ? "~/" + expanded.slice(home.length + 1) : expanded });
  }
  return out;
}

/** The path relative to the install root, comparing both as written and with symlinks resolved; null when outside. */
function installRel(p: string, root: string): string | null {
  for (const base of [root, realOr(root)]) {
    for (const cand of [p, realOr(p)]) {
      const r = relative(base, cand);
      if (r && !r.startsWith("..") && !isAbsolute(r)) return r;
    }
  }
  return null;
}

// ── Header jobs and output shapes ────────────────────────────────────────────

function firstSentences(text: string, minWords = 6, maxChars = 180): string {
  const parts = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+(?=[A-Z`(])/);
  let acc = "";
  for (const p of parts) {
    acc = acc ? `${acc} ${p}` : p;
    if (acc.split(" ").length >= minWords) break;
  }
  if (acc.length > maxChars) acc = acc.slice(0, maxChars).replace(/\s+\S*$/, "") + " …";
  return acc;
}

/** The header comment blocks in file order: each `/* … *\/` block for code, the leading `#` run for shell. */
function headerBlocks(src: string, file: string): string[][] {
  if (file.endsWith(".sh")) {
    const lines: string[] = [];
    for (const l of src.split("\n")) {
      if (l.startsWith("#!")) continue;
      if (!l.startsWith("#")) { if (lines.length) break; continue; }
      lines.push(l.replace(/^#+\s?/, ""));
    }
    return lines.length ? [lines] : [];
  }
  // Only comments above the first declaration are the header; a JSDoc on a function deeper down is not.
  const firstDecl = src.search(/^(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type)\s/m);
  return [...src.matchAll(/\/\*\*?([\s\S]*?)\*\//g)]
    .filter((m) => firstDecl === -1 || m.index! < firstDecl)
    .map((m) => m[1]!.split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trimEnd()));
}

/** A changelog entry line: `1.10.0 (2026-10-15 …): …`. Its paragraph runs to the next blank line. */
const HISTORY_LINE = /^v?\d+\.\d+(?:\.\d+)*\s*\(/;

function jobFromBlock(lines: string[], name: string): string | null {
  const nameRe = new RegExp(`(?:^|[\\s(])${escapeRe(name)}(?:\\.hook)?(?:\\.(?:ts|sh))?\\s*(?:—|–|-|:)\\s+(.+)$`);
  let start = lines.findIndex((l) => nameRe.test(l));
  let text = "";
  if (start >= 0) {
    text = nameRe.exec(lines[start]!)![1]!;
  } else {
    let inHistory = false;
    start = lines.findIndex((l) => {
      const t = l.trim();
      if (!t) { inHistory = false; return false; }
      if (HISTORY_LINE.test(t)) { inHistory = true; return false; }
      return !inHistory && !/^@/.test(t) && !/^TRIGGER\b/.test(t) && !/^[=─-]{3,}/.test(t);
    });
    if (start < 0) return null;
    text = lines[start]!.trim();
  }
  for (let k = start + 1; k < lines.length && lines[k]!.trim() && !HISTORY_LINE.test(lines[k]!.trim()); k++) {
    if (/[.!?]\s*$/.test(text) && text.split(/\s+/).length >= 6) break;
    text += " " + lines[k]!.trim();
  }
  return firstSentences(text);
}

/** The one-line job from the file's header comment: the line naming the file, else the first prose line. */
export function jobOf(src: string | null, file: string): string {
  if (src === null) return "file missing on disk";
  const blocks = headerBlocks(src, file);
  if (!blocks.length) return "no header comment";
  for (const lines of blocks) {
    const job = jobFromBlock(lines, nameOf(file));
    if (job) return job;
  }
  return "no job line in the header comment";
}

const BLOCK_SHAPES: readonly RegExp[] = [
  /\bdecision["']?\s*:\s*["']block["']/,
  /\bpermissionDecision["']?\s*:\s*["']deny["']/,
  /\bbehavior["']?\s*:\s*["']deny["']/,
  /process\.exit\(\s*2\s*\)/,
  /["']?\bcontinue["']?\s*:\s*false\b/,
  /\{\s*deny\s*[:,}]/,
  /\bisOffered\s*:\s*false\b/,
];

/** Whether the code can emit a decision that holds the event (a block, a deny, exit 2). */
export function canBlock(src: string, file: string): boolean {
  if (file.endsWith(".sh")) return /\bexit\s+2\b/.test(src.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n"));
  const code = stripComments(src);
  return BLOCK_SHAPES.some((re) => re.test(code));
}

// ── Dispatcher members ───────────────────────────────────────────────────────

export interface Member { file: string; via: "member" | "spawned"; tools: string[]; advisory: boolean }

function hookFilesOnDisk(root: string): Set<string> {
  const dir = join(root, "hooks");
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((f) => f.endsWith(".hook.ts")).map((f) => f.replace(/\.hook\.ts$/, "")));
}

/** The hooks a running hook runs inside its own process (imported `run`, loaded by name) or spawns by path. */
export function membersOf(src: string, self: string, onDisk: ReadonlySet<string>): Member[] {
  const code = stripComments(src);
  const found = new Map<string, Member>();
  const advisoryNames = new Set<string>();
  for (const m of code.matchAll(/(\w*ADVIS\w*)\s*=\s*new\s+Set\(\s*\[([^\]]*)\]/gi)) {
    for (const s of m[2]!.matchAll(/["']([A-Za-z0-9_]+)["']/g)) advisoryNames.add(s[1]!);
  }
  const toolsOf = new Map<string, string[]>();
  for (const m of code.matchAll(/(\w+)\s*:\s*\[([^\]]*)\]/g)) {
    for (const s of m[2]!.matchAll(/["']([A-Za-z0-9_]+)["']/g)) {
      const list = toolsOf.get(s[1]!) ?? [];
      if (!list.includes(m[1]!)) list.push(m[1]!);
      toolsOf.set(s[1]!, list);
    }
  }
  const add = (name: string, via: Member["via"]): void => {
    if (name === self || !onDisk.has(name) || found.has(name)) return;
    found.set(name, { file: `hooks/${name}.hook.ts`, via, tools: via === "member" ? (toolsOf.get(name) ?? []) : [], advisory: advisoryNames.has(name) });
  };
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\/([A-Za-z0-9_]+)\.hook(?:\.ts)?["']/g)) {
    if (/(?:^|[\s,{])run(?:\s|,|$)/.test(m[1]!)) add(m[2]!, "member");
  }
  if (/\$\{[^}]+\}\.hook(?:\.ts)?/.test(code)) {
    for (const m of code.matchAll(/["']([A-Za-z0-9_]+)["']/g)) add(m[1]!, "member");
  }
  for (const m of withoutImports(code).matchAll(/\b([A-Za-z0-9_]+)\.hook\.ts\b/g)) add(m[1]!, "spawned");
  return [...found.values()];
}

// ── Row building ─────────────────────────────────────────────────────────────

class RowSet {
  private rows = new Map<string, Row>();
  add(row: Row): void {
    const key = `${row.event}\u0000${row.file}`;
    const have = this.rows.get(key);
    if (!have) { this.rows.set(key, { ...row, doors: [...row.doors] }); return; }
    for (const d of row.doors) if (!have.doors.includes(d)) have.doors.push(d);
    if (row.effect === "blocks" && have.effect === "advises") have.effect = "blocks";
  }
  list(): Row[] { return [...this.rows.values()]; }
  files(): Set<string> { return new Set(this.list().map((r) => r.file)); }
}

function eventLabel(event: string, matcher: string | undefined): string {
  return matcher && matcher !== "*" && matcher !== ".*" ? `${event} (${matcher})` : event;
}

function memberLabel(parentEvent: string, tools: string[]): string {
  if (!tools.length) return parentEvent;
  const bare = parentEvent.replace(/\s*\(.*\)$/, "");
  return `${bare} (${tools.join(", ")})`;
}

interface Ctx { root: string; onDisk: ReadonlySet<string>; rows: RowSet; src: Map<string, string | null> }

function source(ctx: Ctx, rel: string): string | null {
  if (!ctx.src.has(rel)) ctx.src.set(rel, readRel(ctx.root, rel));
  return ctx.src.get(rel)!;
}

function effectFor(ctx: Ctx, rel: string, isAsync: boolean): Effect {
  const src = source(ctx, rel);
  if (src === null) return "file missing";
  if (isAsync) return "advises (async)";
  return canBlock(src, rel) ? "blocks" : "advises";
}

/** Add a running hook's row, then its members' rows under the same event, recursively. */
function addWithMembers(ctx: Ctx, event: string, rel: string, effect: Effect, doors: string[], seen: Set<string> = new Set()): void {
  ctx.rows.add({ event, file: rel, job: jobOf(source(ctx, rel), rel), effect, doors });
  if (seen.has(rel)) return;
  seen.add(rel);
  const src = source(ctx, rel);
  if (src === null || !rel.startsWith("hooks/")) return;
  const parentBlocks = effect === "blocks";
  const inherited = doors.filter((d) => d === "Codex bridge");
  for (const m of membersOf(src, nameOf(rel), ctx.onDisk)) {
    const mEffect = effectFor(ctx, m.file, false);
    const effective: Effect = mEffect === "blocks" && (!parentBlocks || m.advisory || m.via === "spawned") ? "advises" : mEffect;
    const door = `${m.via === "member" ? "via" : "spawned by"} ${nameOf(rel)}`;
    addWithMembers(ctx, memberLabel(event, m.tools), m.file, effective, [door, ...inherited], new Set(seen));
  }
}

function addSettingsRows(ctx: Ctx, install: Install): void {
  const events = Object.keys(install.settingsHooks).sort((a, b) => eventRank(a) - eventRank(b) || a.localeCompare(b));
  for (const event of events) {
    const regs = install.settingsHooks[event];
    if (!Array.isArray(regs)) throw new Error(`settings.json hooks.${event} is not an array`);
    for (const reg of regs) {
      if (!reg || !Array.isArray(reg.hooks)) throw new Error(`settings.json hooks.${event} has a registration without a hooks array`);
      const label = eventLabel(event, reg.matcher);
      for (const h of reg.hooks) {
        const codex = install.codex && install.codex.events.includes(event) && !install.codex.skip.test(h.command ?? "");
        const doors = ["settings.json", ...(codex ? ["Codex bridge"] : [])];
        if (h.type === "http") {
          ctx.rows.add({ event: label, file: h.url ?? "(http hook)", job: "HTTP hook", effect: "unknown (external)", doors });
          continue;
        }
        if (typeof h.command !== "string") throw new Error(`settings.json hooks.${event} has a command hook with no command`);
        for (const sc of scriptsOf(h.command, install.root, install.home)) {
          if (sc.kind === "external") {
            ctx.rows.add({ event: label, file: sc.label, job: "external program, not a LifeOS file", effect: "unknown (external)", doors });
            continue;
          }
          addWithMembers(ctx, label, sc.rel, effectFor(ctx, sc.rel, h.async === true), doors);
        }
      }
    }
  }
}

function eventRank(event: string): number {
  const i = (EVENT_ORDER as readonly string[]).indexOf(event);
  return i === -1 ? EVENT_ORDER.length : i;
}

// ── LifeOSHooks plugin ───────────────────────────────────────────────────────

interface Decl { name: string; at: number }

function topLevelDecls(code: string): Decl[] {
  const out: Decl[] = [];
  const re = /^(?:export\s+)?(?:const|let|function|async\s+function)\s+([A-Za-z0-9_$]+)/gm;
  for (const m of code.matchAll(re)) out.push({ name: m[1]!, at: m.index! });
  return out;
}

function enclosing(decls: Decl[], at: number): Decl | null {
  let best: Decl | null = null;
  for (const d of decls) if (d.at <= at) best = d; else break;
  return best;
}

/** The plugin events whose handlers reach `declName`, following plain calls up to four levels. */
function eventsReaching(code: string, decls: Decl[], handlerEvents: Map<string, string[]>, declName: string, depth = 0, seen = new Set<string>()): string[] {
  if (handlerEvents.has(declName)) return handlerEvents.get(declName)!;
  if (depth >= 4 || seen.has(declName)) return [];
  seen.add(declName);
  const out: string[] = [];
  for (const m of code.matchAll(new RegExp(`\\b${escapeRe(declName)}\\s*\\(`, "g"))) {
    const d = enclosing(decls, m.index!);
    if (!d || d.name === declName) continue;
    for (const e of eventsReaching(code, decls, handlerEvents, d.name, depth + 1, seen)) if (!out.includes(e)) out.push(e);
  }
  return out;
}

function addPluginRows(ctx: Ctx, install: Install): void {
  const manifestText = readRel(install.root, PLUGIN_MANIFEST);
  if (manifestText === null) return;
  const manifest = JSON.parse(manifestText) as { modules?: unknown };
  if (!Array.isArray(manifest.modules) || manifest.modules.some((m) => typeof m !== "string")) {
    throw new Error(`${PLUGIN_MANIFEST} has no modules string array`);
  }
  for (const mod of manifest.modules as string[]) {
    const rel = relative(install.root, resolve(install.root, dirname(PLUGIN_MANIFEST), mod));
    const src = source(ctx, rel);
    if (src === null) { ctx.rows.add({ event: "(plugin)", file: rel, job: "file missing on disk", effect: "file missing", doors: ["LifeOSHooks plugin"] }); continue; }
    const code = stripComments(src);
    const handlerEvents = new Map<string, string[]>();
    const events: string[] = [];
    for (const m of code.matchAll(/\bon\(\s*"([^"]+)"\s*,\s*(?:\{[^}]*\}\s*,\s*)?([A-Za-z0-9_$]+)/g)) {
      const list = handlerEvents.get(m[2]!) ?? [];
      if (!list.includes(m[1]!)) list.push(m[1]!);
      handlerEvents.set(m[2]!, list);
      if (!events.includes(m[1]!)) events.push(m[1]!);
    }
    ctx.rows.add({ event: events.map((e) => `\`${e}\``).join(", ") || "(none registered)", file: rel, job: jobOf(src, rel), effect: canBlock(src, rel) ? "blocks" : "advises", doors: ["LifeOSHooks plugin"] });

    const decls = topLevelDecls(code);
    const verbEvents = new Map<string, string[]>();
    for (const m of code.matchAll(/\bbridge(?:Detailed)?\(\s*\$\s*,\s*\w+\s*,\s*"([\w-]+)"/g)) {
      const d = enclosing(decls, m.index!);
      const evs = d ? eventsReaching(code, decls, handlerEvents, d.name) : [];
      const list = verbEvents.get(m[1]!) ?? [];
      for (const e of evs) if (!list.includes(e)) list.push(e);
      verbEvents.set(m[1]!, list);
    }
    if (!verbEvents.size) continue;
    // The host bridge is the TOOLS file the module names that answers the most of the verbs it calls.
    const candidates = [...new Set([...code.matchAll(/(LIFEOS\/TOOLS\/[A-Za-z0-9_]+\.ts)/g)].map((m) => m[1]!))];
    let bridgeRel: string | null = null;
    let best = 0;
    for (const c of candidates) {
      const text = source(ctx, c);
      if (text === null) continue;
      const answered = [...verbEvents.keys()].filter((v) => text.includes(`case "${v}"`)).length;
      if (answered > best) { best = answered; bridgeRel = c; }
    }
    if (!bridgeRel) throw new Error(`${rel} calls host-bridge verbs (${[...verbEvents.keys()].join(", ")}) but names no TOOLS file that answers them`);
    addBridgeModules(ctx, bridgeRel, verbEvents);
  }
}

/** Every hook module the plugin's host bridge imports, one row per plugin event that reaches the importing verb. */
function addBridgeModules(ctx: Ctx, bridgeRel: string, verbEvents: Map<string, string[]>): void {
  const raw = source(ctx, bridgeRel)!;
  const code = stripComments(raw);
  const cases = [...code.matchAll(/\bcase\s+"([\w-]+)"\s*:/g)].map((m) => ({ verb: m[1]!, at: m.index! }));
  const verbAt = (at: number): string | null => {
    let v: string | null = null;
    for (const c of cases) if (c.at <= at) v = c.verb; else break;
    return v;
  };
  const caseBodies = cases.map((c, i) => ({ verb: c.verb, body: code.slice(c.at, cases[i + 1]?.at ?? code.length) }));
  const byModule = new Map<string, Set<string>>();
  const note = (name: string, verb: string | null): void => {
    const set = byModule.get(name) ?? new Set<string>();
    if (verb) set.add(verb);
    byModule.set(name, set);
  };
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:\.\.\/)+hooks\/([A-Za-z0-9_]+)\.hook(?:\.ts)?["']/g)) {
    const locals = m[1]!.split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()!.trim()).filter(Boolean);
    note(m[2]!, null);
    for (const cb of caseBodies) if (locals.some((l) => new RegExp(`\\b${escapeRe(l)}\\b`).test(cb.body))) note(m[2]!, cb.verb);
  }
  for (const m of code.matchAll(/import\(\s*["'`](?:\.\.\/)+hooks\/([A-Za-z0-9_]+)\.hook(?:\.ts)?["'`]\s*\)/g)) note(m[1]!, verbAt(m.index!));
  for (const [name, verbs] of byModule) {
    const rel = `hooks/${name}.hook.ts`;
    const effect = effectFor(ctx, rel, false);
    const byEvent = new Map<string, string[]>();
    for (const v of verbs) for (const e of verbEvents.get(v) ?? []) byEvent.set(e, [...(byEvent.get(e) ?? []), v]);
    if (!byEvent.size) {
      addWithMembers(ctx, "(plugin, verb not traced)", rel, effect, [`LifeOSHooks plugin (${basename(bridgeRel, ".ts")})`]);
      continue;
    }
    for (const [event, vs] of byEvent) addWithMembers(ctx, `\`${event}\``, rel, effect, [`LifeOSHooks plugin (${basename(bridgeRel, ".ts")} ${vs.join(", ")})`]);
  }
}

// ── Relay bridge ─────────────────────────────────────────────────────────────

function addRelayRows(ctx: Ctx, install: Install): void {
  const raw = readRel(install.root, RELAY_SESSION);
  if (raw === null) return;
  const code = stripComments(raw);
  const reg = /hooks\s*:\s*\{\s*(\w+)\s*:\s*\[\s*\{\s*matcher\s*:\s*"([^"]*)"/.exec(code);
  const label = reg ? eventLabel(reg[1]!, reg[2]) : "(Relay registration)";
  const registered = new Set<string>();
  for (const m of withoutImports(code).matchAll(/hooks\/([A-Za-z0-9_]+)\.hook\.ts\b/g)) registered.add(m[1]!);
  for (const name of registered) {
    const rel = `hooks/${name}.hook.ts`;
    addWithMembers(ctx, label, rel, effectFor(ctx, rel, false), ["Relay bridge (--settings)"]);
  }
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:\.\.\/)+hooks\/([A-Za-z0-9_]+)\.hook(?:\.ts)?["']/g)) {
    if (!/(?:^|[\s,{])run(?:\s|,|$)/.test(m[1]!)) continue;
    const rel = `hooks/${m[2]!}.hook.ts`;
    addWithMembers(ctx, "text turn (Relay)", rel, effectFor(ctx, rel, false), ["Relay bridge (import)"]);
  }
}

// ── Assembly and rendering ───────────────────────────────────────────────────

export interface Registry { rows: Row[]; unrun: string[] }

export function buildRegistry(install: Install): Registry {
  const ctx: Ctx = { root: install.root, onDisk: hookFilesOnDisk(install.root), rows: new RowSet(), src: new Map() };
  addSettingsRows(ctx, install);
  addPluginRows(ctx, install);
  addRelayRows(ctx, install);
  const files = ctx.rows.files();
  const unrun = [...ctx.onDisk].map((n) => `hooks/${n}.hook.ts`).filter((f) => !files.has(f)).sort();
  return { rows: ctx.rows.list(), unrun };
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function fileCell(file: string): string {
  return `\`${file.replace(/`/g, "")}\``;
}

export function renderBlock(reg: Registry): string {
  const lines = [
    "<!-- Generated by `bun LIFEOS/TOOLS/HookRegistry.ts --write` from settings.json, the dispatchers' member lists, the LifeOSHooks plugin, the Codex bridge and the Relay bridge. Do not edit by hand: `--check` fails when this block differs from fresh output. -->",
    "",
    "Doors: `settings.json` is a command hook the harness spawns; `via X` runs inside dispatcher X's process and `spawned by X` is started by X; `LifeOSHooks plugin` runs in-process (its host bridge verbs named), and a command hook the plugin covers stands down for that session; `Codex bridge` re-runs the settings registration under Codex; `Relay bridge` registers or imports it for a text session. Blocks means the code can emit a block, a deny or exit 2 on that event; an `async` registration and a member whose dispatcher only collects text can only advise. Matching hooks on one event run in parallel, so row order is registration order, not a sequence.",
    "",
    "| Event | File | Job | Blocks or advises | Door |",
    "|---|---|---|---|---|",
    ...reg.rows.map((r) => `| ${cell(r.event)} | ${fileCell(r.file)} | ${cell(r.job)} | ${r.effect} | ${cell(r.doors.join(" · "))} |`),
    "",
    `${reg.rows.length} rows, ${new Set(reg.rows.map((r) => r.file)).size} distinct files. ` +
      (reg.unrun.length
        ? `On disk under \`hooks/\` and run by no door: ${reg.unrun.map(fileCell).join(", ")}.`
        : "Every `hooks/*.hook.ts` on disk is run by a door."),
  ];
  return lines.join("\n");
}

// ── Doc block ────────────────────────────────────────────────────────────────

export type BlockRead = { ok: true; before: string; body: string; after: string } | { ok: false; reason: string };

/** The doc split around its one marker pair. */
export function readBlock(doc: string): BlockRead {
  const starts = doc.split(START_MARKER).length - 1;
  const ends = doc.split(END_MARKER).length - 1;
  if (starts !== 1 || ends !== 1) return { ok: false, reason: `expected one ${START_MARKER} and one ${END_MARKER}, found ${starts} and ${ends}` };
  const s = doc.indexOf(START_MARKER);
  const e = doc.indexOf(END_MARKER);
  if (e < s) return { ok: false, reason: `${END_MARKER} comes before ${START_MARKER}` };
  return { ok: true, before: doc.slice(0, s + START_MARKER.length), body: doc.slice(s + START_MARKER.length, e), after: doc.slice(e) };
}

function wrapBody(block: string): string {
  return `\n${block}\n`;
}

/** The doc with its block replaced; everything outside the markers is kept byte for byte. */
export function spliceBlock(doc: string, block: string): BlockRead & { doc?: string } {
  const parts = readBlock(doc);
  if (!parts.ok) return parts;
  return { ...parts, doc: parts.before + wrapBody(block) + parts.after };
}

export function blockIsCurrent(doc: string, block: string): BlockRead & { current?: boolean } {
  const parts = readBlock(doc);
  if (!parts.ok) return parts;
  return { ...parts, current: parts.body === wrapBody(block) };
}

function writeDoc(docPath: string, doc: string, block: string): void {
  const spliced = spliceBlock(doc, block);
  if (!spliced.ok) throw new Error(spliced.reason);
  const next = spliced.doc!;
  invariant(!block.includes(START_MARKER) && !block.includes(END_MARKER), "the generated block never carries a marker");
  invariant(next.startsWith(spliced.before) && next.endsWith(spliced.after), "--write changes only the text between the markers");
  invariant(readBlock(next).ok, "the written doc still holds exactly one marker pair");
  writeFileSync(docPath, next);
}

// ── Install loading ──────────────────────────────────────────────────────────

export async function loadInstall(root: string, home: string): Promise<Install> {
  const settingsText = readRel(root, "settings.json");
  if (settingsText === null) throw new Error(`no settings.json under ${root}`);
  const settings = JSON.parse(settingsText) as { hooks?: unknown };
  const hooks = settings.hooks ?? {};
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) throw new Error("settings.json hooks is not an object");
  let codex: CodexDoor | null = null;
  const bridgePath = join(root, CODEX_BRIDGE);
  if (existsSync(bridgePath)) {
    const mod = (await import(bridgePath)) as { CODEX_EVENTS?: unknown; SKIP_LIST?: unknown };
    if (!Array.isArray(mod.CODEX_EVENTS) || !(mod.SKIP_LIST instanceof RegExp)) {
      throw new Error(`${CODEX_BRIDGE} no longer exports CODEX_EVENTS (array) and SKIP_LIST (RegExp)`);
    }
    codex = { events: mod.CODEX_EVENTS as string[], skip: mod.SKIP_LIST };
  }
  return { root, home, settingsHooks: hooks as Record<string, Registration[]>, codex };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

interface Args { mode: "print" | "write" | "check"; root: string; home: string; doc: string | null }

function parseArgs(argv: string[]): Args | string {
  let mode: Args["mode"] = "print";
  let root = resolve(import.meta.dir, "..", "..");
  let home = homedir();
  let doc: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--write" || a === "--check") {
      const want = a === "--write" ? "write" : "check";
      if (mode !== "print" && mode !== want) return "--write and --check are exclusive";
      mode = want;
    } else if (a === "--root" || a === "--home" || a === "--doc") {
      const v = argv[++i];
      if (!v) return `${a} needs a value`;
      if (a === "--root") root = resolve(v); else if (a === "--home") home = resolve(v); else doc = resolve(v);
    } else if (a === "--help" || a === "-h") {
      return "usage: bun LIFEOS/TOOLS/HookRegistry.ts [--write | --check] [--root <dir>] [--home <dir>] [--doc <path>]";
    } else {
      return `unknown flag ${a}`;
    }
  }
  return { mode, root, home, doc };
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === "string") { process.stderr.write(`HookRegistry: ${args}\n`); return 2; }
  let block: string;
  try {
    block = renderBlock(buildRegistry(await loadInstall(args.root, args.home)));
  } catch (err) {
    process.stderr.write(`HookRegistry: could not build the registry: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (args.mode === "print") { process.stdout.write(block + "\n"); return 0; }
  const docPath = args.doc ?? join(args.root, DOC_PATH);
  if (!existsSync(docPath)) { process.stderr.write(`HookRegistry: no doc at ${docPath}\n`); return args.mode === "check" ? 1 : 2; }
  const doc = readFileSync(docPath, "utf8");
  if (args.mode === "check") {
    const r = blockIsCurrent(doc, block);
    if (!r.ok) { process.stderr.write(`HookRegistry: ${docPath}: ${r.reason}\n`); return 1; }
    if (!r.current) { process.stderr.write(`HookRegistry: the hook registry in ${docPath} differs from fresh output; run bun LIFEOS/TOOLS/HookRegistry.ts --write\n`); return 1; }
    process.stdout.write("HookRegistry: the committed registry matches fresh output\n");
    return 0;
  }
  try {
    writeDoc(docPath, doc, block);
  } catch (err) {
    if (err instanceof Error && err.name === "InvariantViolation") throw err;
    process.stderr.write(`HookRegistry: --write failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  process.stdout.write(`HookRegistry: wrote the hook registry into ${docPath}\n`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
