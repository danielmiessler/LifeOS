#!/usr/bin/env bun
/**
 * @version 1.0.0.2
 * Replaced — what this install replaced or retired, and the list every session loads.
 *
 * WHY: a replacement recorded only in files a session reads on demand, or in memory no longer loaded per prompt,
 * never reaches the model, and the old tool's config left on disk reads as live; so a session describes the
 * principal's setup in terms of a tool already replaced, and the principal corrects the same thing again and again.
 *
 * One register, LIFEOS/USER/CONFIG/replaced.json (USER data, plain JSON), says what was replaced by what, where and
 * since when. Its readers:
 *   - LoadMemory injects rosterText() into every prompt on every door, so the old name is never taken for current.
 *   - check() (run by /ic, section replaced-live) finds leftovers of a replaced thing still on this machine, and
 *     hot-layer memory entries that record a replacement the register lacks, so the next one cannot strand in a
 *     store sessions do not load.
 * The retired projects are read from LIFEOS/USER/PROJECTS_RETIRED.md, their one home, never copied here.
 *
 * A blank install injects no roster. Verification requires a readable register, even when its rows are empty.
 *
 * CLI:
 *   bun Replaced.ts list [--json]     the rows
 *   bun Replaced.ts roster            the text every session loads
 *   bun Replaced.ts check [--json]    live runners and unrecorded replacements; exit 1 on a finding, 2 on incomplete coverage
 *   bun Replaced.ts add --old NAME [--now NAME] [--role R] [--since YYYY-MM-DD] [--where W] [--note N]
 *                       [--token REGEX] [--residue PATH]... [--host NAME]... [--apply]  preview unless --apply
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { basename, delimiter, join, relative, resolve } from "node:path";
import { invariant, InvariantViolation } from "./Invariant";
import { atomicWriteJSON, atomicWriteText } from "../PULSE/lib/atomic-write";
import type { RetirementStep } from "../../skills/LifeOS/Tools/OverlaySystem";
import { getClaudeDir } from "./Paths";

export interface ReplacedRow {
  /** The name that is no longer current. */
  old: string;
  /** What replaced it; absent or null when it was retired with no successor. */
  now?: string | null;
  /** The job it did ("keyboard layer"), so a question about the job finds the row. */
  role?: string;
  since?: string;
  /** Where the replacement holds, in words ("the desktop and the laptop"). */
  where?: string;
  note?: string;
  /** Case-insensitive regex that finds the old name in text; the escaped name when absent. */
  token?: string;
  /** Paths that exist only as leftovers once the old thing is gone ("~/..." allowed). */
  residue?: string[];
  /** Host names where the replacement holds; absent means every machine. Leftovers are checked only there. */
  hosts?: string[];
}
export interface Register { rows: ReplacedRow[]; reviewed: string[]; errors: string[] }

export const ROSTER_MAX_ROWS = 24;
export const ROSTER_MAX_CHARS = 2400;
const FIELD_MAX = 200;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A memory entry that states a replacement or a retirement. */
export const STATES_REPLACEMENT = /\b(?:replac(?:ed|es|ing)|retir(?:ed|es)|uninstalled|no longer|supersed(?:ed|es)|killed off|deprecated)\b/i;

export function registerPath(): string {
  return process.env.LIFEOS_REPLACED_FILE || join(getClaudeDir(), "LIFEOS", "USER", "CONFIG", "replaced.json");
}
export function retiredProjectsPath(): string {
  return process.env.LIFEOS_RETIRED_PROJECTS_FILE || join(getClaudeDir(), "LIFEOS", "USER", "PROJECTS_RETIRED.md");
}

/** One field as a single plain line: no angle brackets (it is injected into a context block), no control characters. */
export function plain(v: unknown, max = FIELD_MAX): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\x00-\x1f\x7f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);

/** The row's finder, or null when its token is not a valid regex. */
export function tokenOf(row: ReplacedRow): RegExp | null {
  try { return new RegExp(row.token && row.token.trim() ? row.token : escapeRe(row.old), "i"); } catch { return null; }
}

/** A first add may initialize a blank install. Verification requires the file. */
export function load(path = registerPath(), required = false): Register {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !required) return { rows: [], reviewed: [], errors: [] };
    return { rows: [], reviewed: [], errors: [path + ": " + (code ?? "not valid JSON")] };
  }
  const src = parsed as { rows?: unknown; reviewed?: unknown };
  if (!Array.isArray(src?.rows)) return { rows: [], reviewed: [], errors: [`${path}: no "rows" array`] };
  const errors: string[] = [];
  const rows: ReplacedRow[] = [];
  const seen = new Set<string>();
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
  src.rows.forEach((raw, i) => {
    const r = (raw ?? {}) as ReplacedRow;
    const old = plain(r.old, 80);
    if (!old) { errors.push(`row ${i + 1}: no "old" name`); return; }
    if (seen.has(old.toLowerCase())) { errors.push(`row ${i + 1}: "${old}" is listed twice`); return; }
    for (const field of ["residue", "hosts"] as const) {
      const list = r[field];
      if (list !== undefined && (!Array.isArray(list) || list.length !== strings(list).length)) errors.push(old + ": invalid " + field);
    }
    if (r.token !== undefined && typeof r.token !== "string") errors.push(old + ": invalid token");
    const row: ReplacedRow = { old };
    if (typeof r.now === "string" && plain(r.now, 80)) row.now = plain(r.now, 80);
    for (const k of ["role", "where", "note"] as const) if (plain(r[k])) row[k] = plain(r[k]);
    if (typeof r.since === "string") { if (DAY_RE.test(r.since)) row.since = r.since; else errors.push(`"${old}": since must be YYYY-MM-DD`); }
    if (typeof r.token === "string" && r.token.trim()) row.token = r.token;
    if (!tokenOf(row)) { errors.push(`"${old}": token is not a valid regex`); return; }
    if (strings(r.residue).length) row.residue = strings(r.residue);
    if (strings(r.hosts).length) row.hosts = strings(r.hosts);
    seen.add(old.toLowerCase());
    rows.push(row);
  });
  if (src.reviewed !== undefined && (!Array.isArray(src.reviewed) || strings(src.reviewed).length !== src.reviewed.length)) errors.push("invalid reviewed list");
  const reviewed = strings(src.reviewed).filter((x) => x.trim().length >= 8);
  return { rows, reviewed, errors };
}

/** The retired projects' names, from the first bold cell of each table row in PROJECTS_RETIRED.md. Never throws. */
export function retiredProjects(path = retiredProjectsPath(), errors?: string[]): string[] {
  try {
    const names = [...readFileSync(path, "utf8").matchAll(/^\|\s*\*\*([^*|]+)\*\*/gm)].map((m) => plain(m[1], 60)).filter(Boolean);
    return [...new Set(names)];
  } catch (e: any) {
    if (e.code !== "ENOENT") errors?.push(path + " unreadable (" + e.code + ")");
    return [];
  }
}

/** One roster line. */
export function rosterLine(r: ReplacedRow): string {
  const parts = [r.now ? `${r.old} → ${r.now}` : `${r.old}: retired, nothing replaced it`];
  if (r.role) parts.push(r.role);
  if (r.where) parts.push(r.where);
  if (r.since) parts.push(`since ${r.since}`);
  if (r.note) parts.push(r.note);
  return `- ${parts.join(" · ")}`;
}

export const ROSTER_HEAD = "Replaced or retired on this install. The old name is never the current one: answer with the new one, and read any file, config or doc default of the old one as leftovers.";

/** The text every session loads, inside both caps; rows that do not fit are counted, never dropped silently. */
export function rosterText(reg: Register = load(), projects: string[] = retiredProjects()): string {
  if (!reg.rows.length && !projects.length) return "";
  const lines: string[] = [];
  const more = (n: number): string => `- +${n} more: bun LIFEOS/TOOLS/Replaced.ts list`;
  const tail = projects.length ? `Retired projects, none live: ${projects.join(", ")} (LIFEOS/USER/PROJECTS_RETIRED.md).`.slice(0, 700) : "";
  for (let i = 0; i < reg.rows.length; i++) {
    const line = rosterLine(reg.rows[i]!);
    const size = [ROSTER_HEAD, ...lines, line, tail].join("\n").length + more(1).length + 1;
    if (lines.length >= ROSTER_MAX_ROWS || size > ROSTER_MAX_CHARS) { lines.push(more(reg.rows.length - i)); break; }
    lines.push(line);
  }
  return [ROSTER_HEAD, ...lines, ...(tail ? [tail] : [])].join("\n");
}

export const thisHost = (): string => hostname().replace(/\.local$/i, "");
const expand = (p: string, home = homedir()): string => (p === "~" || p.startsWith("~/") ? join(home, p.slice(1)) : p);
/** True when something is at the path, a dangling link included. */
function present(p: string): boolean { try { lstatSync(p); return true; } catch (e: any) { if (e.code === "ENOENT") return false; throw e; } }

/** The entries of a hot-layer memory file (one per line after the BEGIN ENTRIES marker). Never throws. */
export function memoryEntries(path: string, errors?: string[]): string[] {
  try {
    const raw = readFileSync(path, "utf8");
    const at = raw.indexOf("BEGIN ENTRIES");
    return (at < 0 ? raw : raw.slice(at)).split("\n").map((l) => l.trim()).filter((l) => /^[A-Z]+: /.test(l));
  } catch (e: any) {
    if (e.code !== "ENOENT") errors?.push(path + " unreadable (" + e.code + ")");
    return [];
  }
}

/** Host inputs are explicit so a synthetic install never probes the operator's machine. */
export interface RunnerSources {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  /** null on a platform without launchd. */
  launchctl: () => string | null;
  processes: () => string;
  tracked: () => Set<string>;
  readText?: (path: string) => string;
  systemLaunchDirs?: string[];
  managedSettings?: string;
  services: string[];
  census: () => import("../CENSUS/index").ResolveResult;
}

function liveSources(root: string): RunnerSources {
  // The account home survives sandbox HOME redirection. Keep the configured install root.
  const probe = (cmd: string[]) => {
    const p = Bun.spawnSync(cmd, { timeout: 5000, stderr: "pipe", maxBuffer: 32 * 1024 * 1024 });
    if (!p.success || !p.stdout.length) throw Object.assign(new Error("inventory failed"), { code: p.signalCode ?? "exit " + p.exitCode });
    return p.stdout.toString();
  };
  return {
    root, home: userInfo().homedir, env: process.env,
    managedSettings: (require("./SecretCanary") as typeof import("./SecretCanary")).managedSettingsPath(),
    systemLaunchDirs: process.platform === "darwin" ? ["/Library/LaunchAgents", "/Library/LaunchDaemons"] : [],
    processes: () => probe(["ps", "-axww", "-o", "pid=,command="]),
    tracked: () => new Set(probe(["git", "-C", root, "ls-tree", "-rz", "--name-only", "HEAD"]).split("\0").filter(Boolean)),
    services: (require("./Services") as typeof import("./Services")).SERVICES.map(s => s.label),
    census: () => (require("../CENSUS/index") as typeof import("../CENSUS/index")).resolveAll({
      root, sources: ["workflows", "systems"],
    }),
    launchctl: () => {
      if (process.platform !== "darwin") return null;
      return probe(["/bin/launchctl", "list"]);
    },
  };
}

/** Inventory wiring without executing it. Do not print command arguments or config contents. */
interface RunnerMatch { kind: string; source: string; name: string; where: string }
export function checkRunners(rows: ReplacedRow[], sources: RunnerSources, observe?: (match: RunnerMatch) => void, jobs?: ReadonlySet<string>) {
  const { root, home, env } = sources;
  const config = join(root, "LIFEOS/USER/CONFIG");
  const findings: string[] = [];
  const errors: string[] = [];
  const allow = new Set<string>();
  const extensionAllow = new Set<string>();
  const editorExtensions = join(home, ".cursor/extensions");
  // Match only publisher.name IDs, optionally followed by an editor release and target platform.
  const extensionId = (name: string) => /^([\w-]+\.[\w-]+?)(?:-\d+\.\d+\.\d+(?:-[\w-]+)?)?$/.exec(name)?.[1];
  const info: string[] = [];
  const labels = new Set(sources.services);
  const retiredLabels = new Set<string>();
  const components = new Set<string>();
  const counts: Record<string, number> = {};
  const show = (s: string) => s.replaceAll(home + "/", "~/");
  const expandHome = (s: string) => s.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
  const tokens = rows.map(row => ({ row, re: tokenOf(row) }));
  function read<T>(path: string, fn: () => T, optional = true): T | undefined {
    try { return fn(); } catch (e: any) {
      if (optional && e.code === "ENOENT") {
        try { if (!present(path)) return; } catch (err) { e = err; }
      }
      errors.push(show(path) + " unreadable or malformed (" + (e.code ?? "invalid data") + ")");
    }
  }
  function configFile(path: string, visit: (data: any) => void, optional = true) {
    read(path, () => {
      const raw = sources.readText ? sources.readText(path) : readFileSync(path, "utf8");
      const data = path.endsWith(".toml") ? Bun.TOML.parse(raw) : Bun.JSONC.parse(raw);
      if (!data || typeof data !== "object") throw new Error("invalid config");
      visit(data);
    }, optional);
  }
  configFile(join(config, "runner-allow.json"), data => {
    for (const item of data) {
      if (typeof item?.runner !== "string" || !item.runner.trim() || typeof item.reason !== "string" || !item.reason.trim())
        throw new Error("invalid exception");
      const id = show(item.runner.trim());
      allow.add(id);
      const prefix = show(editorExtensions) + "/";
      const key = extensionId(id.startsWith(prefix) ? id.slice(prefix.length) : id);
      if (key) extensionAllow.add(key);
    }
  });
  configFile(join(config, "services.json"), data => {
    const { classifyServiceRow } = require("./Services") as typeof import("./Services");
    for (const item of data) {
      if (classifyServiceRow(item) === "metadata") continue;
      if (typeof item?.label !== "string" || !item.label.trim()) throw new Error("invalid service");
      const matches = tokens.filter(t => t.re?.test(JSON.stringify(item)));
      const retired = Boolean(item.retired) || [item.status, item.state, item.title, item.install].some(s => typeof s === "string" && /\bretired\b/i.test(s));
      if (!retired && !matches.length) labels.add(item.label);
      else {
        retiredLabels.add(item.label);
        if (matches.length) observe?.({ kind: "service", name: item.label, source: join(config, "services.json"), where: "service " + item.label + " at USER/CONFIG/services.json" });
        findings.push("service " + item.label + " at USER/CONFIG/services.json: " +
          (matches.length ? matches.map(t => replacement(t.row)).join(", ") : "marked retired"));
      }
    }
  });
  const tracked = read("git ls-tree HEAD", sources.tracked, false) ?? new Set<string>();
  function trackedFile(path: string): boolean {
    const abs = resolve(root, expandHome(path));
    return read(abs, () => {
      const rel = relative(realpathSync(root), realpathSync(abs));
      return tracked.has(rel) && statSync(abs).isFile();
    }) === true;
  }
  const census = read("Census", sources.census, false) ?? { res: [], errors: {} };
  for (const name of Object.keys(census.errors)) errors.push("Census could not read " + name);
  for (const r of census.res) {
    if (!["active", "armed", "running", "installed", "live", "enabled"].includes(r.state ?? "")) continue;
    if (!["service", "tool", "hook", "workflow", "system", "capability"].includes(r.kind)) continue;
    const key = r.id.slice(r.id.indexOf(":") + 1);
    const names = [key, ...(r.aliases ?? []), r.data?.path, r.data?.label, r.data?.command];
    for (const name of names) if (typeof name === "string" && name) {
      components.add(show(name));
      if (r.kind === "service") labels.add(name);
    }
    if (r.kind === "workflow") labels.add("com.lifeos.wf." + key);
    if (r.kind === "system" && Array.isArray(r.data?.roots)) {
      for (const file of r.data.roots) if (typeof file === "string") components.add(join("LIFEOS", file));
    }
  }
  configFile(join(root, ".claude-plugin/marketplace.json"), data => {
    for (const p of data.plugins) {
      if (typeof p.source !== "string" || !p.source.startsWith("./skills/")) continue;
      const path = join(root, p.source);
      if (trackedFile(".claude-plugin/marketplace.json") && (trackedFile(join(path, "hooks/hooks.json")) || trackedFile(join(path, ".claude-plugin/plugin.json")))) {
        components.add(p.name + "@" + data.name);
        components.add(show(path));
      }
    }
  });

  const { scriptsOf, shellSegments } = require("./HookRegistry") as typeof import("./HookRegistry");
  function replacement(row: ReplacedRow) {
    return row.old + (row.now ? " replaced by " + row.now : " retired without replacement");
  }
  function localTool(command: string): boolean {
    // Anything with substitutions or ambiguous quoting needs a whole-command allowance.
    if (/[\x60]|\$\(|[<>]\(/.test(command) || !/^(?:[^'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*$/.test(command)) return false;
    const parts = shellSegments(command.replace(/\r?\n/g, ";"));
    return parts.length > 0 && parts.every(words => {
      const program = words[0]!;
      const exe = basename(program);
      if (["sh", "bash", "zsh"].includes(exe) && words[1] === "-c") return words.length === 3 && localTool(words[2]!);
      if (words.length === 1 && program === "true") return true;
      const interpreter = ["bun", "bash", "sh", "zsh", "node", "python", "python3"].includes(exe);
      // A package manager's own bin (Homebrew's versioned Cellar path, bun's ~/.bun/bin) is the same interpreter, never a local stand-in.
      if (interpreter && program.includes("/") && !/^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin|opt\/homebrew\/Cellar\/[\w.+-]+\/[\w.+-]+\/bin)\//.test(program)
        && !program.startsWith(join(sources.home, ".bun/bin") + "/")) return false;
      const file = interpreter ? words[exe === "bun" && words[1] === "run" ? 2 : 1] : program;
      if (!file || file.startsWith("-")) return false;
      return components.has(show(file)) || trackedFile(file);
    });
  }
  const codexHomes = new Set([join(home, ".codex"), env.CODEX_HOME].filter((v): v is string => !!v));
  const codexConfigs = new Set([join(root, ".codex/config.toml"), ...[...codexHomes].map(dir => join(dir, "config.toml"))]);
  const marketplaces = ["openai-bundled", "openai-primary-runtime"];
  const bundleRoots = [
    "/Applications/Codex.app/Contents/Resources",
    join(home, ".cache/codex-runtimes/codex-primary-runtime/plugins/openai-primary-runtime"),
    ...[...codexHomes].flatMap(dir => marketplaces.map(market => join(dir, "plugins/cache", market))),
  ];
  function bundledProgram(command: string): boolean {
    const path = expandHome(command);
    return path.startsWith("/") && !/[\s;&|$\x60]/.test(path) && bundleRoots.some(dir => resolve(path).startsWith(dir + "/"));
  }
  function mcpTitle(target: string): string {
    if (!/^https?:\/\//i.test(target)) return show(target.trim().split(/\s/)[0]!);
    const url = new URL(target);
    return url.origin + url.pathname;
  }
  function runner(kind: string, source: string, name: string, extra = "", needsOwner = true) {
    if (typeof name !== "string" || !name.trim()) throw new Error("invalid runner");
    counts[kind] = (counts[kind] ?? 0) + 1;
    const id = show(name.trim());
    const scripts = kind === "hook" && !/^https?:/.test(name) ? scriptsOf(name, root, home) : [];
    const title = kind === "mcp" ? mcpTitle(name) : /^https?:/.test(name) ? "endpoint" : kind === "hook"
      ? scripts.map(s => s.kind === "install" ? s.rel : s.label).join(", ") || basename(id.split(/\s/)[0]!) : id;
    const where = kind + " " + plain(title, 140) + " at " + show(source);
    const retired = tokens.filter(t => t.re?.test(name) || (extra && t.re?.test(extra)));
    if (retired.length || kind === "launchd" && jobs?.has(name)) observe?.({ kind, source, name, where });
    if (retired.length) {
      for (const { row } of retired) findings.push(where + ": " + replacement(row));
      return;
    }
    if (!needsOwner) { info.push(where); return; }
    if (allow.has(id)) return;
    if (kind === "extension" && source === editorExtensions) {
      const key = extensionId(basename(id));
      if (key && extensionAllow.has(key) && read(name, () => statSync(name).isDirectory(), false)) return;
    }
    if (kind === "launchd") {
      if (labels.has(name) && !retiredLabels.has(name)) return;
    } else {
      if (kind === "hook" || kind === "mcp") {
        if (!/^https?:/.test(name) && localTool(name)) return;
      } else {
        if (components.has(id)) return;
        if (kind === "plugin" && /^[\w.-]+@(?:claude-plugins-official|builtin)$/.test(id)) return;
        if (trackedFile(name) || [".claude-plugin/plugin.json", "hooks/hooks.json", "index.ts", "index.js"]
          .some(entry => tracked.has(relative(root, resolve(root, expandHome(name), entry))) && trackedFile(join(name, entry)))) return;
      }
    }
    findings.push(where + ": no current component or reasoned USER allowance");
  }
  function commandText(cmd: unknown, args: unknown = []): string {
    const parts = Array.isArray(cmd) ? cmd : [cmd];
    if (!Array.isArray(args) || !parts.length || ![...parts, ...args].every(s => typeof s === "string")) throw new Error("invalid command");
    return [...parts, ...args].join(" ");
  }
  function hooks(value: any, at: string): void {
    if (typeof value === "string") return runner("hook", at, value);
    if (!value || typeof value !== "object") throw new Error("invalid hooks");
    if (Array.isArray(value)) return value.forEach((item, i) => hooks(item, at + "." + i));
    if ("command" in value || value.type === "command") runner("hook", at, commandText(value.command, value.args));
    if ("url" in value || value.type === "http") {
      if (typeof value.url !== "string" || !/^https?:\/\//i.test(value.url)) throw new Error("invalid HTTP hook URL");
      runner("hook", at, value.url);
    }
    for (const [key, child] of Object.entries(value)) {
      if (["command", "args", "url", "headers", "env", "allowedEnvVars", "matcher", "statusMessage", "type", "timeout", "async", "__merge", "version", "description"].includes(key)) continue;
      if ("command" in value || "url" in value || value.type === "prompt" || value.type === "agent") continue;
      hooks(child, at + "." + key);
    }
  }
  function servers(value: any, at: string, codex: boolean) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid MCP servers");
    for (const [id, server] of Object.entries<any>(value)) {
      const source = at + "." + id;
      // A server its config switches off is not wired in, the same rule plugins follow.
      if (server && typeof server === "object" && server.enabled === false) continue;
      if (typeof server === "string") runner("mcp", source, server, id);
      else {
        if (!server || !server.command && !server.url) throw new Error("missing MCP target");
        if ("command" in server) {
          const command = commandText(server.command, server.args);
          const program = Array.isArray(server.command) ? server.command[0] : server.command;
          runner("mcp", source, command, id, !(codex && bundledProgram(program)));
        }
        if ("url" in server) runner("mcp", source, server.url, id);
      }
    }
  }
  function dirs(value: unknown, at: string): void {
    if (value === undefined) return;
    if (Array.isArray(value)) return value.forEach((p, i) => dirs(p, at + "." + i));
    if (typeof value !== "string") { errors.push(show(at) + " invalid plugin directories"); return; }
    for (const dir of value.split(delimiter).filter(Boolean)) runner("plugin", at, expandHome(dir));
  }
  function settings(path: string, required = false) {
    configFile(path, data => {
      if (Array.isArray(data)) throw new Error("expected a settings object");
      const codex = codexConfigs.has(path);
      if ("hooks" in data) {
        if (!data.hooks || typeof data.hooks !== "object") throw new Error("invalid hooks");
        // Codex stores approval hashes here. The corresponding commands live in hooks.json.
        const commands = codex ? Object.fromEntries(Object.entries(data.hooks).filter(([key]) => key !== "state")) : data.hooks;
        hooks(commands, path + "#hooks");
      }
      else if (path.endsWith("hooks.json")) hooks(data, path);
      if (data.statusLine?.type === "command" || data.statusLine?.command !== undefined) hooks(data.statusLine, path + "#statusLine");
      for (const key of ["mcpServers", "mcp_servers", "mcp"]) if (key in data) servers(data[key], path + "#" + key, codex);
      if ("notify" in data) runner("hook", path + "#notify", commandText(data.notify));
      dirs(data.env?.CLAUDE_CODE_PLUGIN_DIRS ?? data.CLAUDE_CODE_PLUGIN_DIRS, path + "#CLAUDE_CODE_PLUGIN_DIRS");
      for (const key of ["enabledPlugins", "plugins"]) {
        if (!(key in data)) continue;
        const plugins = data[key];
        if (!plugins || typeof plugins !== "object") throw new Error("invalid plugins");
        if (Array.isArray(plugins)) {
          for (const id of plugins) runner("plugin", path + "#" + key, id);
        } else for (const [id, item] of Object.entries<any>(plugins)) {
          const enabled = typeof item === "object" ? item?.enabled : item;
          if (typeof enabled !== "boolean") throw new Error("invalid plugin state");
          const bundled = codex && /^[\w.-]+@/.test(id) && marketplaces.includes(id.slice(id.indexOf("@") + 1));
          if (enabled) runner("plugin", path + "#" + key, id, "", !bundled);
        }
      }
      for (const key of ["plugin", "extensions", "packages"]) {
        if (!(key in data)) continue;
        if (!Array.isArray(data[key])) throw new Error("invalid extension list");
        for (const item of data[key]) {
          const id = typeof item === "string" ? item : Array.isArray(item) ? item[0] : item.source;
          runner("plugin", path + "#" + key, expandHome(id));
        }
      }
    }, !required);
  }
  settings(join(root, "settings.json"), true);
  settings(join(root, "settings.system.json"));
  settings(join(root, "settings.local.json"));
  settings(join(root, ".mcp.json"));
  settings(join(root, ".claude/settings.json"));
  settings(join(root, ".claude/settings.local.json"));
  if (sources.managedSettings) settings(sources.managedSettings);
  for (const file of read(root, () => readdirSync(root), false) ?? []) {
    if (/^settings\..+\.json$/.test(file) && !["settings.local.json", "settings.system.json"].includes(file)) settings(join(root, file));
  }
  settings(join(config, "settings.user.json"));
  settings(join(root, ".cursor/hooks.json"));
  settings(join(root, ".cursor/mcp.json"));
  settings(join(root, ".gemini/settings.json"));
  settings(join(root, ".codex/hooks.json"));
  dirs(env.CLAUDE_CODE_PLUGIN_DIRS, "environment CLAUDE_CODE_PLUGIN_DIRS");
  const piDirs = new Set([join(home, ".pi/agent"), env.PI_CODING_AGENT_DIR].filter((v): v is string => !!v)); // the Pi front door's home, retired 2026-10-24: read only to find the wiring it left
  const openDirs = new Set([join(root, ".opencode"), join(home, ".config/opencode"), env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, "opencode"),
    env.OPENCODE_CONFIG_DIR].filter((v): v is string => !!v));
  for (const path of codexHomes) settings(join(path, "hooks.json"));
  for (const path of codexConfigs) settings(path);
  for (const path of [".gemini/settings.json", ".gemini/hooks.json", ".cursor/hooks.json", ".cursor/settings.json", ".cursor/mcp.json", ".pi/hooks.json"]) settings(join(home, path));
  const extensions: string[] = [join(home, ".gemini/extensions"), editorExtensions];
  for (const dir of openDirs) {
    for (const file of ["opencode.json", "opencode.jsonc", "hooks.json"]) settings(join(dir, file));
    extensions.push(join(dir, "plugin"), join(dir, "plugins"));
  }
  if (env.OPENCODE_CONFIG) settings(env.OPENCODE_CONFIG, true);
  for (const dir of piDirs) {
    settings(join(dir, "settings.json"));
    settings(join(dir, "hooks.json"));
    settings(join(dir, "mcp.json"));
    extensions.push(join(dir, "extensions"), join(dir, "hooks"));
  }
  for (const dir of extensions) {
    for (const entry of read(dir, () => readdirSync(dir, { withFileTypes: true })) ?? []) {
      const path = join(dir, entry.name);
      if (/\.[cm]?[jt]s$/i.test(entry.name) || entry.isDirectory() || entry.isSymbolicLink())
        runner("extension", dir, path, read(path, () => realpathSync(path), false));
    }
  }
  function launchJob(label: string, source: string, extra = "", local = false) {
    const platform = /^(?:com\.apple\.|application\.)/.test(label);
    runner("launchd", source, label, extra, !platform && (local || label.startsWith("com.lifeos.")));
  }
  const userAgents = join(home, "Library/LaunchAgents");
  function unrelatedSystemPlist(path: string): boolean {
    // Root-only system plists may leave just the filename. Check any recoverable label and paths too.
    const paths = [path];
    if (lstatSync(path).isSymbolicLink()) paths.push(realpathSync(path));
    for (const file of paths) {
      if ([userAgents, root, join(home, ".claude")].some(dir => file.startsWith(dir + "/")) ||
          basename(file).startsWith("com.lifeos.") || tokens.some(t => t.re?.test(basename(file)))) return false;
    }
    try {
      const body = readFileSync(path, "utf8");
      return !body.includes("com.lifeos.") && !body.includes(root + "/") && !body.includes("/.claude/") &&
        !tokens.some(t => t.re?.test(body));
    } catch (e: any) {
      if (e.code === "EACCES" || e.code === "EPERM") return true;
      throw e;
    }
  }
  // null means no launchd here: a leftover plist runs nothing. undefined means launchctl failed, so plists are still read.
  const list = read("launchctl list", sources.launchctl, false);
  for (const dir of list === null ? [] : [userAgents, ...(sources.systemLaunchDirs ?? [])]) {
    for (const file of read(dir, () => readdirSync(dir)) ?? []) {
      if (!file.endsWith(".plist")) continue;
      const path = join(dir, file);
      read(path, () => {
        const p = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", path], { timeout: 3000, stderr: "pipe" });
        if (!p.success) {
          if (p.exitCode === 1 && unrelatedSystemPlist(path)) {
            info.push(show(path) + " unreadable or malformed (plutil exit 1)");
            return;
          }
          throw Object.assign(new Error("unreadable plist"), {code: p.signalCode ?? "plutil exit " + p.exitCode});
        }
        const data = JSON.parse(p.stdout.toString());
        if (!data || Array.isArray(data) || typeof data !== "object") throw new Error("invalid plist");
        if (!Object.keys(data).length) return runner("launchd", path, file, "", false);
        const { Label, Program, ProgramArguments = [], WorkingDirectory } = data;
        if (typeof Label !== "string" || !Label.trim() || !Array.isArray(ProgramArguments) ||
          !ProgramArguments.every((a: unknown) => typeof a === "string") ||
          [Program, WorkingDirectory].some(s => s !== undefined && typeof s !== "string")) throw new Error("invalid plist");
        const programs: string[] = [Program, ...ProgramArguments].filter(Boolean);
        const executable = Program || ProgramArguments[0] || "";
        const targets = [executable];
        if (["bun", "node", "sh", "zsh", "bash", "python", "python3", "env"].includes(basename(executable))) {
          targets.push(...ProgramArguments.slice(1));
        }
        const local = targets.some(arg => {
          const path = resolve(WorkingDirectory || "/", expandHome(arg));
          return path.startsWith(root + "/") || arg.includes(root + "/");
        });
        launchJob(Label, path, [file, ...programs, WorkingDirectory].join(" "), local);
      }, false);
    }
  }
  for (const line of list?.split(/\r?\n/) ?? []) {
    if (!line.trim() || /^\s*PID\s+Status\s+Label/.test(line)) continue;
    const match = /^\s*(?:-|\d+)\s+-?\d+\s+(.+?)\s*$/.exec(line);
    if (match) launchJob(match[1]!, "launchctl list");
    else errors.push("launchctl list returned an unrecognized job");
  }
  // ps flattens argv. Stop at the executable or interpreter entry point, before any data operands.
  function processTargets(line: string): string[] {
    const app = /^\/(?:[^\s/]+\/)*[^\s/]+(?: [^\s/]+)*\.app\/Contents\/MacOS\/\S+/.exec(line)?.[0];
    const words = shellSegments(app ? JSON.stringify(app) + line.slice(app.length) : line)[0] ?? [];
    const targets: string[] = [];
    let exe = "";
    for (let i = 0; i < words.length; i++) {
      const arg = words[i]!;
      if ((exe === "env" || exe === "exec") && /^\w+=/.test(arg)) continue;
      if (exe === "bun" && arg === "run") continue;
      if (arg === "-" || (/^(?:node|bun)$/.test(exe) && /^(?:-[ep]|--(?:print|eval)(?:=.*)?)$/.test(arg))
        || (/^python[\d.]*$/.test(exe) && arg === "-c")) break;
      if (/^(?:sh|zsh|bash)$/.test(exe) && /^-[a-z]*c[a-z]*$/.test(arg)) {
        const body = words[i + 1];
        if (body) words.splice(i + 1, 1, ...shellSegments(body)[0] ?? []);
        exe = "exec";
        continue;
      }
      if (arg.startsWith("-")) {
        if ((/^(?:node|bun)$/.test(exe) && /^(?:--cwd|--config|--env-file|--preload|--require|-r|--import|--loader|--experimental-loader|--tsconfig-override)$/.test(arg))
          || (exe === "sudo" && /^(?:-u|-g|--user|--group)$/.test(arg))
          || (exe === "env" && /^(?:-u|--unset|-C|--chdir)$/.test(arg))
          || (/^(?:sh|zsh|bash)$/.test(exe) && arg === "-o")) i++;
        continue;
      }
      targets.push(arg);
      if (exe && !/^(?:env|exec|sudo)$/.test(exe)) break;
      exe = basename(arg);
      if (!/^(?:env|exec|sudo|bun|bunx|node|python[\d.]*|sh|zsh|bash)$/.test(exe)) break;
    }
    return targets;
  }
  const processes = read("process list", sources.processes, false);
  for (const line of processes?.split(/\r?\n/) ?? []) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) { errors.push("unrecognized process row"); continue; }
    counts.process = (counts.process ?? 0) + 1;
    const targets = processTargets(match[2]!);
    for (const { row, re } of tokens) if (targets.some(target => re?.test(target))) {
      observe?.({ kind: "process", name: match[1]!, source: "ps", where: "process " + match[1] + " running " + basename(targets.find(t => re?.test(t))!) });
      findings.push("process " + match[1] + ": " + replacement(row));
    }
  }
  return { counts, findings, errors, info };
}

export interface CheckResult { rows: number; residueChecked: number; memoryEntries: number; runners: Record<string, number>; info: string[]; findings: string[]; errors: string[] }

/**
 * What is wrong now: a malformed register, a leftover of a replaced thing on this machine, the roster over its cap,
 * or a memory entry that records a replacement no row covers. Reads only.
 */
export function checkDetailed(opts: { register?: Register; host?: string; memoryFiles?: string[]; projects?: string[]; sources?: RunnerSources } = {}) {
  const root = opts.sources?.root ?? getClaudeDir();
  const sources = opts.sources ?? liveSources(root);
  const reg = opts.register ?? load(opts.sources ? join(root, "LIFEOS/USER/CONFIG/replaced.json") : registerPath(), true);
  const host = (opts.host ?? thisHost()).toLowerCase();
  const files = opts.memoryFiles ?? [
    join(root, "LIFEOS", "USER", "PRINCIPAL", "PRINCIPAL_MEMORY.md"),
    join(root, "LIFEOS", "USER", "DIGITAL_ASSISTANT", "DA_MEMORY.md"),
  ];
  const errors = reg.errors.map(e => "register: " + e);
  const findings: { kind: "residue" | "runner" | "memory" | "roster"; detail: string }[] = [];
  let residueChecked = 0;
  for (const r of reg.rows) {
    if (r.hosts && !r.hosts.some((h) => h.toLowerCase() === host)) continue;
    const how = (r.now ? `replaced by ${r.now}` : "retired") + (r.since ? ` ${r.since}` : "");
    for (const p of r.residue ?? []) {
      residueChecked++;
      try {
        if (present(expand(p, sources.home))) findings.push({ kind: "residue", detail: `leftover of ${r.old} still on this machine: ${p} (${how}); remove it or move it aside` });
      } catch (e: any) { errors.push(p + " unreadable (" + e.code + ")"); }
    }
  }
  const projects = opts.projects ?? retiredProjects(opts.sources ? join(root, "LIFEOS/USER/PROJECTS_RETIRED.md") : retiredProjectsPath(), errors);
  const covers = [...reg.rows.map(tokenOf).filter((t): t is RegExp => t !== null), ...projects.map((p) => new RegExp(escapeRe(p), "i"))];
  const reviewed = reg.reviewed.map((s) => s.toLowerCase());
  let entries = 0;
  for (const f of files) {
    for (const e of memoryEntries(f, errors)) {
      entries++;
      if (!STATES_REPLACEMENT.test(e)) continue;
      if (covers.some((t) => t.test(e))) continue;
      if (reviewed.some((s) => e.toLowerCase().includes(s))) continue;
      findings.push({ kind: "memory", detail: `memory records a replacement the every-session list lacks: "${e.slice(0, 150)}" (add a row with Replaced.ts add, or list a phrase of it under "reviewed")` });
    }
  }
  if (rosterText(reg, projects).split("\n").some((l) => l.startsWith("- +"))) {
    findings.push({ kind: "roster", detail: `the roster is over its cap (${ROSTER_MAX_ROWS} rows, ${ROSTER_MAX_CHARS} characters), so some rows reach no session; drop rows nobody could still mistake for current` });
  }
  const active = reg.rows.filter(r => !r.hosts || r.hosts.some(h => h.toLowerCase() === host));
  const inventory = checkRunners(active, sources);
  for (const detail of inventory.findings) findings.push({ kind: "runner", detail });
  return { rows: reg.rows.length, residueChecked, memoryEntries: entries, runners: inventory.counts,
    findings, errors: [...errors, ...inventory.errors], info: inventory.info };
}

/** Preserve the CLI and check() string findings while /ic carries the category to RC. */
export function check(opts: Parameters<typeof checkDetailed>[0] = {}): CheckResult {
  const result = checkDetailed(opts);
  return { ...result, findings: result.findings.map(f => f.detail) };
}

/** Add one row. The register is rewritten whole, atomically; an existing name is refused. */
function prepareAdd(row: ReplacedRow, path: string): { ok: false; refused: string } | { ok: true; fresh: ReplacedRow; verify(): void; apply(): void } {
  const old = plain(row.old, 80);
  if (!old) return { ok: false, refused: "--old is required" };
  if (row.since !== undefined && !DAY_RE.test(row.since)) return { ok: false, refused: "--since must be YYYY-MM-DD" };
  if (!tokenOf({ ...row, old })) return { ok: false, refused: "--token is not a valid regex" };
  const read = () => {
    if (!present(path)) return null;
    if (!lstatSync(path).isFile()) throw new Error("expected regular register: " + path);
    return readFileSync(path, "utf8");
  };
  const original = read();
  const current = load(path);
  if (current.errors.length) return { ok: false, refused: `the register has errors, fix them first: ${current.errors.join("; ")}` };
  if (current.rows.some((r) => r.old.toLowerCase() === old.toLowerCase())) return { ok: false, refused: `"${old}" is already listed` };
  const fresh: ReplacedRow = { old };
  for (const k of ["now", "role", "since", "where", "note", "token"] as const) { const v = row[k]; if (typeof v === "string" && v.trim()) fresh[k] = v.trim(); }
  if (row.residue?.length) fresh.residue = row.residue;
  if (row.hosts?.length) fresh.hosts = row.hosts;
  // Append to the file as written, so its other keys (the _note) and each row's own key order survive the rewrite.
  const raw = original !== null ? (JSON.parse(original) as Record<string, unknown>) : { version: "1.0.0.0", reviewed: current.reviewed };
  const rawRows = Array.isArray(raw.rows) ? (raw.rows as unknown[]) : [];
  invariant(rawRows.length === current.rows.length, "Replaced.add: the file's rows must be the rows load() read");
  const next = { ...raw, rows: [...rawRows, fresh] };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  invariant(next.rows.length === current.rows.length + 1, "Replaced.add: exactly one row is added");
  invariant(JSON.parse(text).rows.at(-1).old === old, "Replaced.add: the written register must end with the new row");
  const verify = () => invariant(read() === original, "register changed since preview");
  return { ok: true as const, fresh, verify, apply() {
    verify();
    invariant(next.rows.length === current.rows.length + 1, "append exactly one retirement");
    atomicWriteText(path, text, 0o600);
  } };
}

/** Low-level register writer for isolated imports. The CLI always plans wiring first. */
export function add(row: ReplacedRow, path: string): { ok: true } | { ok: false; refused: string } {
  const plan = prepareAdd(row, path);
  if (!plan.ok) return plan;
  plan.apply();
  return { ok: true };
}

type Installer = typeof import("../../skills/LifeOS/Tools/OverlaySystem");

/** Source locations, not a regex over serialized settings, authorize each edit. */
function settingsRetirement(sources: RunnerSources, namesTool: (name: string) => boolean, installer: Installer): RetirementStep {
  const { root, home, env } = sources;
  const merge = require("./MergeSettings") as typeof import("./MergeSettings");
  const { shellSegments } = require("./HookRegistry") as typeof import("./HookRegistry");
  const targetsTool = (command: string) => {
    const parts = shellSegments(command);
    if (parts.length !== 1 || /[\r\n`]|\$\(/.test(command)) return false;
    const words = parts[0]!;
    const exe = basename(words[0] ?? "");
    const script = /^(bun|node|sh|bash|zsh|python3?)$/.test(exe) ? words[exe === "bun" && words[1] === "run" ? 2 : 1] : words[0];
    return !!script && namesTool(basename(script));
  };
  const locations: string[] = [];
  const actions: string[] = [];
  function layer(path: string) {
    const read = () => {
      if (!present(path)) return null;
      if (!lstatSync(path).isFile()) throw new Error("expected regular settings: " + path);
      return readFileSync(path, "utf8");
    };
    const original = read();
    const source = original === null ? null : realpathSync(path);
    const data = JSON.parse(original ?? "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid settings: " + path);
    const start = actions.length;
    for (const key of installer.pruneWiring(data.hooks ?? {}, targetsTool)) {
      const loc = path + "#hooks." + key;
      locations.push(loc);
      actions.push("remove " + loc);
    }
    const key = "CLAUDE_CODE_PLUGIN_DIRS";
    const owner = data.env && key in data.env ? data.env : data;
    const values = owner[key];
    function prune(value: string, suffix: string) {
      return value.split(delimiter).filter((dir, i) => {
        if (!namesTool(basename(dir))) return true;
        const loc = path + "#" + key + suffix;
        locations.push(loc + "=" + dir.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home));
        actions.push("remove " + loc + " segment " + i + " (" + dir + ")");
        return false;
      }).join(delimiter);
    }
    if (values !== undefined) {
      const next = Array.isArray(values) ? values.map((v, i) => prune(v, "." + i)).filter(Boolean) : prune(values, "");
      if (next.length) owner[key] = next;
      else delete owner[key];
    }
    const changed = actions.length !== start;
    const verify = () => invariant(read() === original && (original === null || realpathSync(path) === source), "settings changed since preview: " + path);
    return { path, data, changed, verify };
  }
  const system = layer(join(root, "settings.system.json"));
  const user = layer(join(root, "LIFEOS/USER/CONFIG/settings.user.json"));
  const live = layer(join(root, "settings.json"));
  const verify = () => { system.verify(); user.verify(); live.verify(); };
  function render() {
    const base = structuredClone(system.data);
    merge.rebaseSystemRoot(base, home, root, env.LIFEOS_CONFIG_DIR);
    const result = merge.renderSettings(base, user.data, live.data, home);
    if (Object.keys(live.data).length && !merge.deepEqual(result.merged, live.data)) {
      throw new Error("MergeSettings would change unlisted settings. Reconcile settings drift before retirement.");
    }
    return result.outputJson;
  }
  const output = actions.length ? render() : null;
  const snapshot = root === getClaudeDir() ? merge.MERGE_SNAPSHOT_PATH : join(root, "LIFEOS/MEMORY/STATE/settings-merge-snapshot.json");
  if (output) actions.push("MergeSettings regenerate " + live.path + " and " + snapshot);
  return { locations, actions, verify, apply() {
    if (!output) return;
    verify();
    invariant(actions.length > 1, "a settings merge requires listed removals");
    for (const file of [system, user]) {
      file.verify();
      if (file.changed) atomicWriteJSON(file.path, file.data);
      if (present(file.path)) invariant(merge.deepEqual(JSON.parse(readFileSync(file.path, "utf8")), file.data), "merge input differs from preview");
    }
    live.verify();
    invariant(render() === output, "the settings merge must match the preview");
    atomicWriteText(live.path, output);
    atomicWriteText(snapshot, output);
  } };
}

/** One inventory drives preview and execution. No paths, labels, or commands
 * supplied by the caller are accepted as a removal plan. */
export async function retire(row: ReplacedRow, apply: boolean, report: (line: string) => void, sources?: RunnerSources & { bootout?: (label: string) => { code: number; out: string } }) {
  const path = sources ? join(sources.root, "LIFEOS/USER/CONFIG/replaced.json") : registerPath();
  const registration = prepareAdd(row, path);
  if ("refused" in registration) throw new Error(registration.refused);
  const fresh = registration.fresh;
  const steps: RetirementStep[] = [];
  const checks: Array<() => void> = [];
  const manual = new Set<string>();
  const warnings: string[] = [];
  if (!fresh.hosts || fresh.hosts.some(h => h.toLowerCase() === thisHost().toLowerCase())) {
    const host = sources ?? { ...liveSources(getClaudeDir()), home: homedir() };
    const { home, root, env } = host;
    const installer = await import("../../skills/LifeOS/Tools/OverlaySystem");
    const services = require("./Services") as typeof import("./Services");
    const trash = installer.retirementTrash(home);
    const manifest = join(root, "skills/LifeOS/install/RETIREMENTS.json");
    const original = existsSync(manifest) ? readFileSync(manifest, "utf8") : "{}";
    const agents = installer.planAgentFiles(JSON.parse(original).agentFiles ?? [], home, env, trash, fresh.old);
    const identity = new RegExp("(^|[._\\s-])" + escapeRe(fresh.old) + "([._\\s-]|$)", "i");
    const namesTool = (value: string) => identity.test(value);
    const settings = settingsRetirement(host, namesTool, installer);
    const serviceFile = join(root, "LIFEOS/USER/CONFIG/services.json");
    const registry = services.retirementServices(serviceFile, namesTool, host.services);
    const matches: RunnerMatch[] = [];
    const inventory = checkRunners([fresh], host, match => matches.push(match), registry.jobs);
    warnings.push(...inventory.errors);
    if (registry.jobs.size && inventory.errors.some(error => error.startsWith("launchctl list "))) {
      checks.push(() => { throw new Error("cannot verify loaded LifeOS jobs while launchctl is unavailable"); });
    }
    for (const reason of agents.refused) manual.add(reason);
    const owned = new Set([...settings.locations, ...agents.steps.flatMap(s => s.locations)]);
    for (const label of registry.jobs) {
      const plist = join(home, "Library/LaunchAgents", label + ".plist");
      const loaded = matches.some(m => m.kind === "launchd" && m.name === label && m.source === "launchctl list");
      const installed = matches.some(m => m.kind === "launchd" && m.name === label && m.source === plist);
      if (!loaded && !installed) continue;
      const file = installed ? installer.parkFile(home, plist, trash) : undefined;
      if (loaded && sources && !sources.bootout) throw new Error("a synthetic inventory requires a synthetic bootout");
      if (loaded) owned.add("launchctl list=" + label);
      if (file) owned.add(plist);
      const actions = [...(loaded ? ["Services uninstall: launchctl bootout gui/" + process.getuid?.() + "/" + label] : []), ...file?.actions ?? []];
      steps.push({ actions, locations: [plist], verify() { file?.verify(); }, apply() {
        registry.verify();
        file?.verify();
        invariant(registry.jobs.has(label) && actions.length > 0, "only listed launchd jobs are uninstalled");
        const result = services.defaultUninstall(label, { linux: false, retirement: { loaded, park: file?.apply, bootout: sources?.bootout } });
        if (result.code !== 0) throw new Error("bootout failed for " + label + " (exit " + result.code + ")");
      } });
    }
    for (const m of matches) {
      if (owned.has(m.source) || owned.has(m.source + "=" + m.name) || (m.kind === "extension" && owned.has(m.name)) ||
          (m.kind === "service" && registry.labels.includes(m.name))) continue;
      manual.add(m.where);
    }
    for (const p of fresh.residue ?? []) {
      const target = expand(p, home);
      if (!owned.has(target) && present(target)) manual.add(p);
    }
    steps.push(...agents.steps);
    if (settings.actions.length) steps.push(settings);
    if (registry.actions.length) steps.push({ ...registry, locations: [serviceFile] });
    if (agents.steps.length) checks.push(() => invariant(readFileSync(manifest, "utf8") === original, "installer retirement list changed since preview"));
  }
  report((apply ? "Apply" : "Preview only") + " — " + rosterLine(fresh));
  for (const step of steps) for (const action of step.actions) report("LifeOS: " + action);
  for (const item of manual) report("Principal to remove or review (untouched): " + item);
  for (const warning of warnings) report("Inventory incomplete: " + warning);
  report("Append " + fresh.old + " to " + path);
  if (!apply) return;
  registration.verify();
  for (const step of steps) step.verify();
  for (const check of checks) check();
  invariant(steps.every(s => s.actions.length > 0), "every mutation must have a preview");
  for (const step of steps) step.apply();
  registration.apply();
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  const all = (flag: string): string[] => rest.flatMap((a, i) => (a === flag && rest[i + 1] !== undefined ? [rest[i + 1]!] : []));
  const one = (flag: string): string | undefined => all(flag)[0];
  if (cmd === "list") {
    const reg = load();
    console.log(json ? JSON.stringify(reg, null, 2) : reg.rows.map(rosterLine).join("\n") || "(nothing replaced or retired is recorded)");
    if (reg.errors.length) { console.error(reg.errors.join("\n")); process.exit(1); }
  } else if (cmd === "roster") {
    console.log(rosterText());
  } else if (cmd === "check") {
    const r = check();
    const okLine = `ok: ${r.rows} rows, ${r.residueChecked} leftover paths checked on ${thisHost()}, ${r.memoryEntries} memory entries read`;
    console.log(json ? JSON.stringify(r, null, 2) : [...r.findings, ...r.errors].join("\n") || okLine);
    process.exit(r.errors.length ? 2 : r.findings.length ? 1 : 0);
  } else if (cmd === "add") {
    try {
      for (let i = 0; i < rest.length; i++) {
        const flag = rest[i]!;
        if (flag === "--apply") continue;
        if (!["--old", "--now", "--role", "--since", "--where", "--note", "--token", "--residue", "--host"].includes(flag) ||
            !rest[i + 1]?.trim() || rest[i + 1]!.startsWith("--")) throw new Error("unknown flag or missing value: " + flag);
        i++;
      }
      await retire({ old: one("--old") ?? "", now: one("--now"), role: one("--role"), since: one("--since"), where: one("--where"), note: one("--note"), token: one("--token"), residue: all("--residue"), hosts: all("--host") },
        rest.includes("--apply"), console.log);
      if (rest.includes("--apply")) console.log(rosterText());
    } catch (err) {
      if (err instanceof InvariantViolation || (err as Error).name === "InvariantViolation") throw err;
      console.error("refused: " + (err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  } else { console.error("usage: Replaced.ts list|roster|check|add (see the file header)"); process.exit(2); }
}
