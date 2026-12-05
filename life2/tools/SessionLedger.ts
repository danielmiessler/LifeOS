#!/usr/bin/env bun
// SessionLedger: project progress across computers, end-of-session receipts and the project brief.
//   SessionLedger evidence --machine <id> [--input <ndjson>] [--apply]
//   SessionLedger github   [--days <n>] [--apply]
//   SessionLedger build    [--apply]
//   SessionLedger receipt  --file <txt> [--apply --sha <hex>]
//   SessionLedger receipts --machine <id> [--apply <n> --token <hex>]
//   SessionLedger brief    <slug>
//   options for every command: --profile <path> --user <dir>
// Every command is a dry run by default and prints JSON (brief prints text). `--apply` mutates:
//   evidence  writes STATE/life2-evidence/<machine>.json, the only file a computer contributes;
//   github    writes STATE/life2-evidence/github.json: commits and pull requests in each project's `repos:`, read with
//             `gh api` (any signed-in computer can run it; the last run wins);
//   build     merges every STATE/life2-evidence/*.json and writes STATE/life2-ledger.json, PROJECTS.md, (when a
//             project is retired) PROJECTS_RETIRED.md and one HANDOFF.md per live project. Those files go through
//             planWrite and RENDERED.json, so a hand-edited one is reported, never overwritten;
//   receipt   is the only writer of a PROJECT.md (three edits, hash checked);
//   receipts  lists the receipts this computer's sessions wrote that PROJECT.md does not record yet, each with its
//             preview read back from the local agentsview and a token over that receipt and the file's hash; --apply
//             writes the receipt only while its number still names the same receipt and file (the token matches).
//             Receipts are found by the hourly evidence run; applying one is always the user's step.
// Files are written atomically and only under the user root. Runs from the repository (life2/tools) and from the
// installed copy (hooks/life2/tools): it imports only ../lib and ../sessions, which sit beside tools/ in both layouts.
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homeDir, isProtectedReal, loadProfile, type Profile } from "../lib/profile.ts";
import { RENDERED_REL, planWrite, projectsRel, sha256, vaultRoot, type WriteAction } from "../lib/render.ts";
import { HANDOFF_FILE, nextPrompt, renderBrief, renderHandoff } from "../sessions/brief.ts";
import { GITHUB_MACHINE, buildGithubEvidence, listedRepos, readGithub, type GhRunner } from "../sessions/github.ts";
import { MACHINE_RE, buildEvidence, buildLedger, parseEvidence, type Evidence, type Ledger, type LedgerConfig, type PendingReceipt } from "../sessions/ledger.ts";
import { slugCollisions, type MatchOptions } from "../sessions/match.ts";
import { loadProjects, type Project } from "../sessions/projects.ts";
import { applyReceipt, checkReceipt, previewReceipt, type Receipt } from "../sessions/receipts.ts";
import { isRetired, renderRegistry, renderRetired } from "../sessions/registry.ts";
import { defaultApi, eachMessage, fromAgent, pinFileFor, readSessions, receiptBlocks, type Api } from "../sessions/source.ts";

/** USER-level folders whose sessions are System maintenance (in the vault layout, the vault root is added at run time). */
const SYSTEM_DIRS = ["CONFIG", "CUSTOMIZATIONS", "DECISIONS", "INBOX", "STATE", "PULSE"];
export const EVIDENCE_DIR = "STATE/life2-evidence";
export const LEDGER_REL = "STATE/life2-ledger.json";
export const REGISTRY_REL = "PROJECTS.md";
export const RETIRED_REL = "PROJECTS_RETIRED.md";
export const LOG_REL = "STATE/life2-sessions.log";
export const LOCK_REL = "STATE/.life2-build.lock";
/** A lock older than this is from a build that died; it is taken over. */
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 5_000;

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
}

class Usage extends Error {}


export function defaultUser(): string {
  if (process.env.LIFE2_USER) return process.env.LIFE2_USER;
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(homeDir(), ".claude");
  return join(cfg, "LIFEOS", "USER");
}

export function defaultProfile(userRoot: string): string {
  return process.env.LIFE2_PROFILE || join(userRoot, "CONFIG", "LIFE2", "profile.json");
}

/** Refuse a user root inside ~/.claude or ~/.config/LIFEOS, which these tools never write to. */
function assertWritable(userRoot: string): void {
  if (isProtectedReal(userRoot, homeDir())) throw new Error(`refusing to write under a protected root: ${userRoot}`);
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

/** The real STATE folder under the user root, created if needed; refuses a link. */
function stateDir(userRoot: string): string {
  if (!existsSync(userRoot) || !statSync(userRoot).isDirectory()) throw new Error(`user root not found: ${userRoot}`);
  const dir = join(realpathSync(userRoot), "STATE");
  mkdirSync(dir, { recursive: true });
  if (realpathSync(dir) !== dir) throw new Error("refusing to write through a link: STATE");
  return dir;
}

/** One line in the local log (never synced content: it stays in this USER tree's STATE, like the hook's lines). */
export function logLine(userRoot: string, message: string): void {
  try {
    appendFileSync(join(stateDir(userRoot), "life2-sessions.log"), `${new Date().toISOString()} ${message.replace(/\s+/g, " ").slice(0, 300)}\n`);
  } catch {
    // best effort
  }
}

/**
 * An exclusive build lock (O_EXCL file in STATE). Waits up to LIFE2_LOCK_WAIT_MS (default 5 s); a lock older than
 * 60 s is taken over. Returns a release function, or null when another build still holds it.
 */
function takeLock(userRoot: string): (() => void) | null {
  const path = join(stateDir(userRoot), ".life2-build.lock");
  const wait = Number(process.env.LIFE2_LOCK_WAIT_MS ?? LOCK_WAIT_MS);
  const until = Date.now() + (Number.isFinite(wait) && wait >= 0 ? wait : LOCK_WAIT_MS);
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o644);
      writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(path);
        } catch {
          // already gone
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - lstatSync(path).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(path);
        continue;
      }
    } catch {
      continue; // released between the two calls
    }
    if (Date.now() >= until) return null;
    Bun.sleepSync(100);
  }
}

function readText(path: string): string | null {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * Match rules for this tree: System is the USER-level folders and, in the vault layout, the vault root except its
 * project folders. `projects` is the projects folder relative to the USER root; `vault` is the vault root or null.
 */
export function matchOptions(userRoot: string, projects: string, vault: string | null): MatchOptions {
  return {
    lifeRoots: [userRoot],
    systemDirs: vault === null ? [...SYSTEM_DIRS] : [...SYSTEM_DIRS, vault],
    systemExclude: vault === null ? [] : [projects],
    projectsDir: projects,
    mountNames: [],
  };
}

function ledgerConfig(profile: Profile, userRoot: string, now: Date): LedgerConfig {
  const s = profile.sessions;
  return {
    parallel_days: s.parallel_days,
    repeat_days: s.repeat_days,
    drift_days: s.drift_days,
    recent_days: s.brief_recent_days,
    now: now.toISOString(),
    match: matchOptions(userRoot, projectsRel(profile), vaultRoot(profile)),
    machines: Object.keys(profile.machines),
  };
}

export interface EvidenceOptions {
  userRoot: string;
  profile: Profile;
  machine: string;
  /** Export text to use instead of running agentsview. */
  input?: string;
  /** Test seams, passed through to the session source. */
  exportText?: string;
  api?: Api;
  configText?: string;
  now?: Date;
}

/** This computer's evidence: agentsview sessions matched to the projects, content dropped. */
export async function collectEvidence(o: EvidenceOptions): Promise<Evidence> {
  return (await collect(o)).evidence;
}

/** The evidence, plus the source's raw reason (for the local log only) when it was not ok. */
async function collect(o: EvidenceOptions): Promise<{ evidence: Evidence; detail: string | null }> {
  const now = o.now ?? new Date();
  const projects = loadProjects(o.userRoot, projectsRel(o.profile));
  const src = await readSessions({
    bin: o.profile.sessions.agentsview_bin,
    url: o.profile.sessions.agentsview_url,
    input: o.input,
    exportText: o.exportText,
    api: o.api,
    configText: o.configText,
    pin: { configured: o.profile.sessions.agentsview_version, pinFile: pinFileFor(o.userRoot) },
  });
  const evidence = buildEvidence(o.machine, src, projects, now.toISOString().slice(0, 10), ledgerConfig(o.profile, o.userRoot, now));
  return { evidence, detail: src.status === "ok" ? null : src.reason };
}

/** Every computer's evidence file. Unreadable or misnamed files are skipped with a warning. */
export function readEvidence(userRoot: string): { evidence: Evidence[]; warnings: string[] } {
  const dir = join(userRoot, EVIDENCE_DIR);
  const evidence: Evidence[] = [];
  const warnings: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return { evidence, warnings };
  }
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const text = readText(join(dir, name));
    const e = text === null ? null : parseEvidence(text);
    if (!e) warnings.push(`${EVIDENCE_DIR}/${name} is not a readable evidence file; skipped`);
    else if (`${e.machine}.json` !== name) warnings.push(`${EVIDENCE_DIR}/${name} holds evidence for machine ${e.machine}; skipped`);
    else evidence.push(e);
  }
  return { evidence, warnings };
}

export interface BuildResult {
  ledger: Ledger;
  projects: Project[];
  warnings: string[];
  files: { rel: string; content: string; action: WriteAction }[];
  manifest: { raw: Record<string, unknown>; files: Record<string, string> };
}

function readManifest(userRoot: string): BuildResult["manifest"] {
  const text = readText(join(userRoot, RENDERED_REL));
  try {
    const raw = text === null ? {} : (JSON.parse(text) as Record<string, unknown>);
    const files = typeof raw.files === "object" && raw.files !== null && !Array.isArray(raw.files) ? (raw.files as Record<string, string>) : {};
    return { raw: typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}, files: { ...files } };
  } catch {
    return { raw: {}, files: {} };
  }
}

/** The merged ledger and the registry files, with what planWrite says about each. Reads, never writes. */
export function planBuild(userRoot: string, profile: Profile, now: Date = new Date()): BuildResult {
  const rel = projectsRel(profile);
  const projects = loadProjects(userRoot, rel);
  const { evidence, warnings } = readEvidence(userRoot);
  for (const c of slugCollisions(projects))
    warnings.push(`slugs ${c.slugs.join(" and ")} share the agentsview project name ${c.normalised}; their sessions are matched by path, not by that name`);
  const ledger = buildLedger(evidence, projects, now.toISOString().slice(0, 10), ledgerConfig(profile, userRoot, now));
  const manifest = readManifest(userRoot);
  const wanted: { rel: string; content: string }[] = [{ rel: REGISTRY_REL, content: renderRegistry(ledger, projects, { projectsRel: rel }) }];
  // With nothing retired, a retired file this tool generated is emptied (its rows would show twice in Pulse);
  // one it never wrote is left alone.
  const ours = manifest.files[RETIRED_REL] !== undefined && readText(join(userRoot, RETIRED_REL)) !== null;
  const retired = renderRetired(ledger, projects, { projectsRel: rel, empty: ours });
  if (retired !== null) wanted.push({ rel: RETIRED_REL, content: retired });
  const today = now.toISOString().slice(0, 10);
  for (const p of projects.filter((x) => !isRetired(x)))
    wanted.push({
      rel: `${rel}/${p.slug}/${HANDOFF_FILE}`,
      content: renderHandoff(p, ledger, evidence, today, profile.sessions.brief_recent_days, rel),
    });
  const files = wanted.map((f) => ({ ...f, action: planWrite(readText(join(userRoot, f.rel)), f.content, manifest.files[f.rel] ?? null) }));
  for (const f of files)
    if (f.action === "skip-edited") warnings.push(`${f.rel} was edited by hand, so it was not regenerated; edit each PROJECT.md instead, and rename your copy to let it regenerate`);
  return { ledger, projects, warnings, files, manifest };
}

export interface GithubOptions {
  userRoot: string;
  profile: Profile;
  /** Days of commits and pull requests to read. */
  days: number;
  /** Test seam for `gh`. */
  gh?: GhRunner;
  now?: Date;
}

/** GitHub evidence for every repository a project lists, content dropped. */
export function collectGithub(o: GithubOptions): { evidence: Evidence; repos: number; detail: string | null } {
  const now = o.now ?? new Date();
  const projects = loadProjects(o.userRoot, projectsRel(o.profile));
  const repos = listedRepos(projects);
  const since = new Date(now.getTime() - o.days * 86_400_000).toISOString();
  const result = readGithub(repos, since, o.gh, now.toISOString());
  const evidence = buildGithubEvidence(result, projects, now.toISOString().slice(0, 10), ledgerConfig(o.profile, o.userRoot, now));
  return { evidence, repos: repos.length, detail: result.status === "ok" ? null : result.reason };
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
  "usage: SessionLedger evidence --machine <id> [--input <ndjson>] [--apply]\n" +
  "       SessionLedger github [--days <n>] [--apply]\n" +
  "       SessionLedger build [--apply]\n" +
  "       SessionLedger receipt --file <txt> [--apply --sha <hex>]\n" +
  "       SessionLedger receipts --machine <id> [--apply <n> --token <hex>]\n" +
  "       SessionLedger brief <slug>\n" +
  "options: --profile <path> --user <dir>";

function loadProfileOrThrow(path: string): Profile {
  if (!existsSync(path)) throw new Error(`profile not found: ${path}`);
  return loadProfile(path);
}

function context(values: Record<string, string>): { userRoot: string; profile: Profile } {
  const userRoot = values["--user"] ?? defaultUser();
  return { userRoot, profile: loadProfileOrThrow(values["--profile"] ?? defaultProfile(userRoot)) };
}

async function cmdEvidence(argv: string[], io: IO): Promise<number> {
  const f = flags(argv, ["--machine", "--input", "--profile", "--user"], ["--apply"]);
  if (f.rest.length) throw new Usage(`unexpected argument ${f.rest[0]}`);
  const machine = f.values["--machine"];
  if (!machine) throw new Usage("evidence needs --machine <id>");
  const { userRoot, profile } = context(f.values);
  if (!MACHINE_RE.test(machine)) throw new Error("--machine must be letters, digits, dash or underscore");
  if (machine === GITHUB_MACHINE) throw new Error(`--machine ${GITHUB_MACHINE} is reserved for SessionLedger github`);
  if (!Object.hasOwn(profile.machines, machine)) throw new Error(`machine ${machine} is not in the profile`);
  const input = f.values["--input"] ? readFileSync(f.values["--input"], "utf8") : undefined;
  if (f.on.has("--apply")) assertWritable(userRoot);
  const { evidence, detail } = await collect({ userRoot, profile, machine, input });
  const path = `${EVIDENCE_DIR}/${machine}.json`;
  if (!f.on.has("--apply")) {
    io.out(JSON.stringify({ apply: false, path, evidence }, null, 2));
    return 0;
  }
  writeUnder(userRoot, path, JSON.stringify(evidence, null, 2) + "\n");
  if (detail !== null) logLine(userRoot, `SessionLedger: evidence ${machine}: ${evidence.source_reason}: ${detail}`);
  io.out(JSON.stringify({ apply: true, ok: true, path, source: evidence.source }, null, 2));
  return 0;
}

function cmdGithub(argv: string[], io: IO, gh?: GhRunner): number {
  const f = flags(argv, ["--days", "--profile", "--user"], ["--apply"]);
  if (f.rest.length) throw new Usage(`unexpected argument ${f.rest[0]}`);
  const days = Number(f.values["--days"] ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Usage("--days must be a whole number from 1 to 365");
  const { userRoot, profile } = context(f.values);
  if (f.on.has("--apply")) assertWritable(userRoot);
  const { evidence, repos, detail } = collectGithub({ userRoot, profile, days, gh });
  const path = `${EVIDENCE_DIR}/${GITHUB_MACHINE}.json`;
  if (!f.on.has("--apply")) {
    io.out(JSON.stringify({ apply: false, path, repos, evidence }, null, 2));
    return 0;
  }
  writeUnder(userRoot, path, JSON.stringify(evidence, null, 2) + "\n");
  if (detail !== null) logLine(userRoot, `SessionLedger: github: ${evidence.source_reason}: ${detail}`);
  io.out(JSON.stringify({ apply: true, ok: true, path, repos, source: evidence.source }, null, 2));
  return 0;
}

function cmdBuild(argv: string[], io: IO): number {
  const f = flags(argv, ["--profile", "--user"], ["--apply"]);
  if (f.rest.length) throw new Usage(`unexpected argument ${f.rest[0]}`);
  const { userRoot, profile } = context(f.values);
  const apply = f.on.has("--apply");
  if (apply) assertWritable(userRoot);
  const release = apply ? takeLock(userRoot) : () => {};
  if (!release) {
    logLine(userRoot, "SessionLedger: build skipped: another build holds STATE/.life2-build.lock");
    io.out(JSON.stringify({ apply: true, ok: true, skipped: "locked" }, null, 2));
    return 0;
  }
  try {
    return buildWith(userRoot, profile, apply, io);
  } finally {
    release();
  }
}

function buildWith(userRoot: string, profile: Profile, apply: boolean, io: IO): number {
  const b = planBuild(userRoot, profile);
  const writes = [{ path: LEDGER_REL, action: "write" }, ...b.files.map((x) => ({ path: x.rel, action: x.action }))];
  if (!apply) {
    io.out(JSON.stringify({ apply: false, ledger: b.ledger, warnings: b.warnings, writes }, null, 2));
    return 0;
  }
  writeUnder(userRoot, LEDGER_REL, JSON.stringify(b.ledger, null, 2) + "\n");
  let recorded = false;
  for (const x of b.files) {
    if (x.action === "skip-edited") continue;
    if (x.action === "create" || x.action === "update") writeUnder(userRoot, x.rel, x.content);
    const hash = sha256(x.content);
    if (b.manifest.files[x.rel] !== hash) {
      b.manifest.files[x.rel] = hash;
      recorded = true;
    }
  }
  if (recorded) writeUnder(userRoot, RENDERED_REL, JSON.stringify({ ...b.manifest.raw, files: b.manifest.files }, null, 2) + "\n");
  io.out(JSON.stringify({ apply: true, ok: true, machines: b.ledger.machines, warnings: b.warnings, writes }, null, 2));
  return 0;
}

function cmdReceipt(argv: string[], io: IO): number {
  const f = flags(argv, ["--file", "--sha", "--user", "--profile"], ["--apply"]);
  const file = f.values["--file"];
  if (!file) throw new Usage("receipt needs --file <txt>");
  if (f.on.has("--apply") && !f.values["--sha"]) throw new Usage("--apply needs --sha <hex> (take it from the preview)");
  const { userRoot, profile } = context(f.values);
  const rel = projectsRel(profile);
  const text = readFileSync(file, "utf8");
  const checked = checkReceipt(userRoot, text, undefined, rel);
  if (!checked.receipt) {
    io.out(JSON.stringify({ ok: false, errors: checked.errors, warnings: checked.warnings }, null, 2));
    return 1;
  }
  if (!f.on.has("--apply")) {
    const p = previewReceipt(userRoot, checked.receipt, rel);
    io.out(JSON.stringify(p, null, 2));
    return p.ok ? 0 : 1;
  }
  assertWritable(userRoot);
  const r = applyReceipt(userRoot, checked.receipt, f.values["--sha"]!, rel);
  io.out(JSON.stringify(r, null, 2));
  return r.ok ? 0 : 1;
}

export interface ReviewItem {
  n: number;
  project: string;
  machine: string;
  session: string;
  milestone: string;
  status: string;
  date: string;
  agent: string;
  /** The receipt's one-line summary, read back from the session for this review; never stored. */
  did: string | null;
  ok: boolean;
  errors: string[];
  warnings: string[];
  already_applied: boolean;
  diff: string;
  sha256_before: string;
  /** Hash over the session, the full receipt and sha256_before: what --apply must be given. "" when it cannot apply. */
  token: string;
  receipt: Receipt | null;
}

/** Binds an apply to the exact receipt that was reviewed and to the PROJECT.md it was previewed against. */
const reviewToken = (session: string, r: Receipt, before: string): string => sha256(JSON.stringify({ session, receipt: r, sha256_before: before }));

const sameKey = (r: Receipt, p: PendingReceipt, slug: string): boolean =>
  r.project === slug && r.milestone === p.milestone && r.status === p.status && r.date === p.date && r.agent === p.agent;

/**
 * This computer's receipts that PROJECT.md does not record yet, numbered from 1 in a stable order (oldest first),
 * each with the full receipt read back from its session in the local agentsview and a preview of the change.
 */
export async function reviewReceipts(userRoot: string, profile: Profile, machine: string, api?: Api, now: Date = new Date()): Promise<ReviewItem[]> {
  const rel = projectsRel(profile);
  const projects = loadProjects(userRoot, rel);
  const { evidence } = readEvidence(userRoot);
  const ledger = buildLedger(evidence, projects, now.toISOString().slice(0, 10), ledgerConfig(profile, userRoot, now));
  const pending = ledger.projects.flatMap((pp) => pp.receipts_pending.filter((r) => r.machine === machine).map((r) => ({ slug: pp.slug, r })));
  pending.sort((a, b) => (a.r.date < b.r.date ? -1 : a.r.date > b.r.date ? 1 : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const source = api ?? defaultApi(profile.sessions.agentsview_url);
  const items: ReviewItem[] = [];
  for (const [i, { slug, r }] of pending.entries()) {
    const base = { n: i + 1, project: slug, machine, session: r.session, milestone: r.milestone, status: r.status, date: r.date, agent: r.agent };
    let found: Receipt | null = null;
    let failed: string | null = null;
    try {
      await eachMessage(source, r.session, (content, role, day) => {
        if (!fromAgent(role)) return;
        for (const block of receiptBlocks(content, day)) {
          const c = checkReceipt(userRoot, block, now, rel);
          if (c.receipt && sameKey(c.receipt, r, slug)) found = c.receipt; // the last matching block wins
        }
      });
    } catch (e) {
      failed = `the session could not be read from agentsview: ${e instanceof Error ? e.message : String(e)}`;
    }
    const receipt = found as Receipt | null;
    if (!receipt) {
      const why = failed ?? "the receipt was not found in the session, or no longer passes the project and step checks";
      items.push({ ...base, did: null, ok: false, errors: [why], warnings: [], already_applied: false, diff: "", sha256_before: "", token: "", receipt: null });
      continue;
    }
    const p = previewReceipt(userRoot, receipt, rel);
    const token = p.ok ? reviewToken(r.session, receipt, p.sha256_before) : "";
    items.push({ ...base, did: receipt.did, ok: p.ok, errors: p.errors, warnings: p.warnings, already_applied: p.already_applied, diff: p.diff, sha256_before: p.sha256_before, token, receipt });
  }
  return items;
}

async function cmdReceipts(argv: string[], io: IO, api?: Api): Promise<number> {
  const f = flags(argv, ["--machine", "--apply", "--token", "--profile", "--user"], []);
  if (f.rest.length) throw new Usage(`unexpected argument ${f.rest[0]}`);
  const machine = f.values["--machine"];
  if (!machine) throw new Usage("receipts needs --machine <id>");
  if (!MACHINE_RE.test(machine)) throw new Error("--machine must be letters, digits, dash or underscore");
  const applyN = f.values["--apply"];
  if (applyN !== undefined && !/^[0-9a-f]{64}$/.test(f.values["--token"] ?? "")) throw new Usage("--apply needs --token <hex> (take it from the list)");
  if (applyN !== undefined && !/^[1-9][0-9]*$/.test(applyN)) throw new Usage("--apply takes the receipt's number from the list");
  const { userRoot, profile } = context(f.values);
  const items = await reviewReceipts(userRoot, profile, machine, api);
  if (applyN === undefined) {
    io.out(JSON.stringify({ machine, pending: items.map(({ receipt: _r, ...rest }) => rest) }, null, 2));
    return 0;
  }
  const item = items.find((x) => x.n === Number(applyN));
  if (!item) {
    io.out(JSON.stringify({ ok: false, errors: [`no receipt number ${applyN}; list them again`] }, null, 2));
    return 1;
  }
  if (!item.receipt || !item.ok) {
    io.out(JSON.stringify({ ok: false, n: item.n, errors: item.errors }, null, 2));
    return 1;
  }
  if (item.token !== f.values["--token"]) {
    io.out(JSON.stringify({ ok: false, n: item.n, kind: "conflict", errors: ["the waiting list or the project file changed since this receipt was reviewed; list again"] }, null, 2));
    return 1;
  }
  assertWritable(userRoot);
  const r = applyReceipt(userRoot, item.receipt, item.sha256_before, projectsRel(profile));
  io.out(JSON.stringify({ n: item.n, project: item.project, ...r, next: r.changed ? "SessionLedger build --apply" : null }, null, 2));
  return r.ok ? 0 : 1;
}

function cmdBrief(argv: string[], io: IO): number {
  const f = flags(argv, ["--profile", "--user"], []);
  const slug = f.rest[0];
  if (!slug || f.rest.length > 1) throw new Usage("brief needs one project slug");
  const { userRoot, profile } = context(f.values);
  const now = new Date();
  const projects = loadProjects(userRoot, projectsRel(profile));
  const project = projects.find((p) => p.slug === slug);
  if (!project) throw new Error(`unknown project '${slug.slice(0, 40)}'`);
  const { evidence } = readEvidence(userRoot);
  const today = now.toISOString().slice(0, 10);
  const ledger = buildLedger(evidence, projects, today, ledgerConfig(profile, userRoot, now));
  const prompt = nextPrompt(project, ledger);
  io.out(
    renderBrief(project, ledger, evidence, today, profile.sessions.brief_recent_days, projectsRel(profile)) +
      "\nNEXT PROMPT (copy it into the next session)\n" +
      (prompt ?? "none: no step is doing or todo in PROJECT.md"),
  );
  return 0;
}

export async function main(
  argv: string[],
  io: IO = { out: (s) => console.log(s), err: (s) => console.error(s) },
  gh?: GhRunner,
  api?: Api,
): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "evidence") return await cmdEvidence(rest, io);
    if (cmd === "github") return cmdGithub(rest, io, gh);
    if (cmd === "build") return cmdBuild(rest, io);
    if (cmd === "receipt") return cmdReceipt(rest, io);
    if (cmd === "receipts") return await cmdReceipts(rest, io, api);
    if (cmd === "brief") return cmdBrief(rest, io);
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
