#!/usr/bin/env bun
// SessionLedger: the session ledger, the local Pulse page and end-of-session receipts.
//   SessionLedger build   [--input <ndjson>] [--apply] [--profile <path>] [--user <dir>]
//   SessionLedger receipt --file <txt> [--apply --sha <hex>] [--user <dir>]
//   SessionLedger brief   <slug> [--input <ndjson>] [--profile <path>] [--user <dir>]
// Dry run by default. `build --apply` overwrites STATE/life2-sessions.json and PULSE/pages/sessions.html (generated
// files, written atomically and only under the user root). `receipt --apply` is the only writer of a PROJECT.md.
// Runs from the repository (life2/tools) and from the installed copy (hooks/life2/tools): it imports only
// ../lib and ../sessions, which sit beside tools/ in both layouts.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadProfile, type Profile } from "../lib/profile.ts";
import { buildLedger, recentSessions, renderPage, type Ledger, type LedgerConfig } from "../sessions/page.ts";
import { dayOf, toolOf } from "../sessions/flags.ts";
import { matchSession } from "../sessions/match.ts";
import { loadProjects } from "../sessions/projects.ts";
import { applyReceipt, checkReceipt, previewReceipt } from "../sessions/receipts.ts";
import { readSessions, type Api, type SourceResult } from "../sessions/source.ts";

const SYSTEM_DIRS = ["CONFIG", "CUSTOMIZATIONS", "DECISIONS", "INBOX", "STATE", "PULSE"];

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
}

class Usage extends Error {}

const homeDir = (): string => process.env.HOME || process.env.USERPROFILE || homedir();

export function defaultUser(): string {
  if (process.env.LIFE2_USER) return process.env.LIFE2_USER;
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude");
  return join(cfg, "LIFEOS", "USER");
}

export function defaultProfile(userRoot: string): string {
  return process.env.LIFE2_PROFILE || join(userRoot, "CONFIG", "LIFE2", "profile.json");
}

/** The real path of the nearest existing ancestor plus the not-yet-existing tail. */
function realish(path: string): string {
  let cur = resolve(path);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) break;
    tail.unshift(cur.slice(up.length + 1));
    cur = up;
  }
  return join(realpathSync(cur), ...tail);
}

/** Refuse a user root inside ~/.claude or ~/.config/LIFEOS, which these tools never write to. */
function assertWritable(userRoot: string): void {
  const home = homeDir();
  const forbidden = [join(home, ".claude"), join(home, ".config", "LIFEOS")].flatMap((p) => [p, realish(p)]);
  for (const candidate of [resolve(userRoot), realish(userRoot)]) {
    const low = candidate.replaceAll("\\", "/").toLowerCase();
    for (const f of forbidden) {
      const root = f.replaceAll("\\", "/").toLowerCase();
      if (low === root || low.startsWith(root + "/")) throw new Error(`refusing to write under a protected root: ${userRoot}`);
    }
  }
}

/** Atomic write of a generated file under the user root. Refuses links that lead outside it. */
function writeUnder(userRoot: string, rel: string, content: string): string {
  if (!existsSync(userRoot) || !statSync(userRoot).isDirectory()) throw new Error(`user root not found: ${userRoot}`);
  const root = realpathSync(userRoot);
  const dir = join(root, dirname(rel));
  mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);
  if (realDir !== dir) throw new Error(`refusing to write through a link: ${dirname(rel)}`);
  const target = join(realDir, rel.split("/").pop()!);
  try {
    if (lstatSync(target).isSymbolicLink()) throw new Error(`refusing to overwrite a link: ${rel}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = join(realDir, `.${rel.split("/").pop()}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    writeFileSync(tmp, content, { flag: "wx", mode: 0o644 });
    renameSync(tmp, target);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to clean
    }
    throw e;
  }
  return target;
}

export interface BuildOptions {
  userRoot: string;
  profile: Profile;
  /** Export text to use instead of running agentsview. */
  input?: string;
  /** Test seams, passed through to the session source. */
  exportText?: string;
  api?: Api;
  configText?: string;
  now?: Date;
}

function ledgerConfig(profile: Profile, userRoot: string, now: Date): LedgerConfig {
  const s = profile.sessions;
  return {
    parallel_days: s.parallel_days,
    repeat_days: s.repeat_days,
    drift_days: s.drift_days,
    recent_days: s.brief_recent_days,
    now: now.toISOString(),
    match: { lifeRoots: [userRoot], systemDirs: SYSTEM_DIRS, mountNames: [] },
  };
}

function source(o: BuildOptions): Promise<SourceResult> {
  return readSessions({
    bin: o.profile.sessions.agentsview_bin,
    url: o.profile.sessions.agentsview_url,
    input: o.input,
    exportText: o.exportText,
    api: o.api,
    configText: o.configText,
    pin: { configured: o.profile.sessions.agentsview_version, pinFile: join(o.userRoot, "CUSTOMIZATIONS", "LIFE2", "agentsview.pin.json") },
  });
}

export async function buildOutputs(o: BuildOptions): Promise<{ ledger: Ledger; html: string }> {
  const now = o.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const projects = loadProjects(o.userRoot);
  const cfg = ledgerConfig(o.profile, o.userRoot, now);
  const src = await source(o);
  const ledger = buildLedger(src, projects, today, cfg);
  const html = renderPage(ledger, {
    agentsviewUrl: o.profile.sessions.agentsview_url,
    recent: recentSessions(src, projects, today, cfg),
    toolPath: import.meta.path,
  });
  return { ledger, html };
}

function flags(argv: string[], withValue: string[], bool: string[]): { values: Record<string, string>; on: Set<string>; rest: string[] } {
  const values: Record<string, string> = {};
  const on = new Set<string>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (withValue.includes(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Usage(`${a} needs a value`);
      values[a] = v;
    } else if (bool.includes(a)) on.add(a);
    else if (a.startsWith("--")) throw new Usage(`unknown option ${a}`);
    else rest.push(a);
  }
  return { values, on, rest };
}

const USAGE =
  "usage: SessionLedger build [--input <ndjson>] [--apply]\n" +
  "       SessionLedger receipt --file <txt> [--apply --sha <hex>]\n" +
  "       SessionLedger brief <slug> [--input <ndjson>]\n" +
  "options: --profile <path> --user <dir>";

function loadProfileOrThrow(path: string): Profile {
  if (!existsSync(path)) throw new Error(`profile not found: ${path}`);
  return loadProfile(path);
}

async function cmdBuild(argv: string[], io: IO): Promise<number> {
  const f = flags(argv, ["--input", "--profile", "--user"], ["--apply"]);
  if (f.rest.length) throw new Usage(`unexpected argument ${f.rest[0]}`);
  const userRoot = f.values["--user"] ?? defaultUser();
  const profile = loadProfileOrThrow(f.values["--profile"] ?? defaultProfile(userRoot));
  const input = f.values["--input"] ? readFileSync(f.values["--input"], "utf8") : undefined;
  if (f.on.has("--apply")) assertWritable(userRoot);
  const { ledger, html } = await buildOutputs({ userRoot, profile, input });
  if (!f.on.has("--apply")) {
    io.out(JSON.stringify(ledger, null, 2));
    return 0;
  }
  writeUnder(userRoot, "STATE/life2-sessions.json", JSON.stringify(ledger, null, 2) + "\n");
  writeUnder(userRoot, "PULSE/pages/sessions.html", html);
  io.out(JSON.stringify({ ok: true, source: ledger.source, wrote: ["STATE/life2-sessions.json", "PULSE/pages/sessions.html"] }));
  return 0;
}

function cmdReceipt(argv: string[], io: IO): number {
  const f = flags(argv, ["--file", "--sha", "--user"], ["--apply"]);
  const file = f.values["--file"];
  if (!file) throw new Usage("receipt needs --file <txt>");
  if (f.on.has("--apply") && !f.values["--sha"]) throw new Usage("--apply needs --sha <hex> (take it from the preview)");
  const userRoot = f.values["--user"] ?? defaultUser();
  const text = readFileSync(file, "utf8");
  const checked = checkReceipt(userRoot, text);
  if (!checked.receipt) {
    io.out(JSON.stringify({ ok: false, errors: checked.errors, warnings: checked.warnings }, null, 2));
    return 1;
  }
  if (!f.on.has("--apply")) {
    const p = previewReceipt(userRoot, checked.receipt);
    io.out(JSON.stringify(p, null, 2));
    return p.ok ? 0 : 1;
  }
  assertWritable(userRoot);
  const r = applyReceipt(userRoot, checked.receipt, f.values["--sha"]!);
  io.out(JSON.stringify(r, null, 2));
  return r.ok ? 0 : 1;
}

async function cmdBrief(argv: string[], io: IO): Promise<number> {
  const f = flags(argv, ["--input", "--profile", "--user"], []);
  const slug = f.rest[0];
  if (!slug || f.rest.length > 1) throw new Usage("brief needs one project slug");
  const userRoot = f.values["--user"] ?? defaultUser();
  const profile = loadProfileOrThrow(f.values["--profile"] ?? defaultProfile(userRoot));
  const projects = loadProjects(userRoot);
  const project = projects.find((p) => p.slug === slug);
  if (!project) throw new Error(`unknown project '${slug.slice(0, 40)}'`);

  const lines = [`Project ${project.slug}`, `Status: ${project.current_status || "not written"}`];
  const open = project.milestones.filter((m) => m.status !== "done" && m.status !== "dropped");
  lines.push("Open milestones:");
  if (open.length) for (const m of open) lines.push(`  ${m.id} ${m.status}  ${m.title}`);
  else lines.push(project.ladder_state === "ok" ? "  none open" : `  ladder ${project.ladder_state}`);
  lines.push("Next actions:");
  if (project.next_actions.length) project.next_actions.forEach((a, i) => lines.push(`  ${i + 1}. ${a}`));
  else lines.push("  none written");

  const now = new Date();
  const days = profile.sessions.brief_recent_days;
  const input = f.values["--input"] ? readFileSync(f.values["--input"], "utf8") : undefined;
  const src = await source({ userRoot, profile, input });
  if (src.status !== "ok") lines.push(`Sessions in the last ${days} days: not tracked (${src.reason.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "[address]")})`);
  else {
    const cfg = ledgerConfig(profile, userRoot, now);
    const today = now.toISOString().slice(0, 10);
    const counts = new Map<string, number>();
    for (const r of src.rows) {
      if (matchSession(r, projects, cfg.match).project !== slug) continue;
      const day = dayOf(r.last_activity_at) || dayOf(r.ended_at) || dayOf(r.started_at);
      const gap = Math.round((Date.parse(today + "T00:00:00Z") - Date.parse(day + "T00:00:00Z")) / 86_400_000);
      if (!day || !(gap < days)) continue;
      counts.set(toolOf(r.agent), (counts.get(toolOf(r.agent)) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    lines.push(
      `Sessions in the last ${days} days: ${total}` + (total ? ` (${[...counts].sort().map(([t, n]) => `${t} ${n}`).join(", ")})` : ""),
    );
  }
  io.out(lines.join("\n"));
  return 0;
}

export async function main(argv: string[], io: IO = { out: (s) => console.log(s), err: (s) => console.error(s) }): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "build") return await cmdBuild(rest, io);
    if (cmd === "receipt") return cmdReceipt(rest, io);
    if (cmd === "brief") return await cmdBrief(rest, io);
    io.err(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`SessionLedger: ${e.message}\n${USAGE}`);
      return 2;
    }
    io.err(`SessionLedger: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
