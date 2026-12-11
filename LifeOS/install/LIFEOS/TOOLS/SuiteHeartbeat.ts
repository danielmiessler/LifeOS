#!/usr/bin/env bun
/**
 * SuiteHeartbeat — runs the LifeOS test suite against the newest commit in a throwaway clone, remembers for every
 * test unit the last commit where it passed, and names the commit that broke a unit that used to pass.
 * Runs from a scheduled Workflows definition.
 *
 *   bun SuiteHeartbeat.ts run      one heartbeat; prints one JSON value
 *   bun SuiteHeartbeat.ts status   the last recorded state; prints one JSON value
 *
 * Good is tracked per unit, never for the whole suite: the suite was already red when this was built (ISA Decisions,
 * 2026-10-28). A unit is one test file, or `typecheck:<file>` for a file with type errors. A unit that never passed
 * is pre-existing and never alerts. A unit that passed at its last-pass commit and fails now is a break: it is re-run
 * once (a pass means flaky), re-run at its last-pass commit (a failure there means flaky or broken from outside the
 * repo), and otherwise searched commit by commit to the first one that fails. Each break is one event, once.
 *
 * Everything runs in the clone. The source tree is only read: `git rev-parse` and `git fetch` from it, never a
 * checkout, stash, commit or index write there (ISC-4).
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { invariant, InvariantViolation } from "./Invariant";
import { defaultClaudeDir, getClaudeDir, lifeosPath } from "./Paths";

const SOURCE = "suite-heartbeat";
const SHA = /^[0-9a-f]{40}$/;
const LOCK_STALE_MS = 3 * 60 * 60 * 1000;
/** One test file gets at most this long. */
const FILE_TIMEOUT_MS = 5 * 60 * 1000;
/** More newly broken units than this in one run is reported as one event with no commit search. */
const MASS_BREAK = 20;

/** One group of test files run by one `bun test` call. `prefix` makes unit names relative to the repo root. */
export interface SuiteDef { name: string; cwd: string; patterns: string[]; prefix: string }

export interface UnitState { pass: boolean; lastPass: string | null; /** set once a break was reported, so it is reported once */ broken?: string }
export interface State { version: 1; head: string; ts: string; units: Record<string, UnitState> }

export interface Break {
  unit: string;
  verdict: "broken" | "flaky" | "outside";
  lastPass: string;
  firstBad: string | null;
  subject: string | null;
  session: string | null;
  range: string;
}

export interface HeartbeatResult {
  ok: boolean;
  head: string;
  units: number;
  failing: number;
  preexisting: number;
  recovered: number;
  breaks: Break[];
  error?: string;
}

export interface HeartbeatOpts {
  source: string;
  cloneDir: string;
  stateDir: string;
  suites: SuiteDef[];
  typecheck: string[] | null;
  links: string[];
  emit: (event: Record<string, unknown>) => void;
  sessionOf?: (sha: string) => string | null;
  timeoutMs?: number;
}

/** The suite package.json runs, split so each file is a unit (`test`, `test:suite`, `test:hooks`, `typecheck`). */
export const LIFEOS_SUITES: SuiteDef[] = [
  { name: "tracked", cwd: ".", patterns: ["LIFEOS/*.test.ts", "skills/*.test.ts"], prefix: "" },
  { name: "suite", cwd: ".", patterns: ["test/*.test.ts"], prefix: "" },
  { name: "hooks", cwd: "hooks", patterns: ["*.test.ts"], prefix: "hooks/" },
];
/** Untracked paths the suite needs, linked into the clone from the source tree. */
export const LIFEOS_LINKS = ["node_modules"];

// ── pure ─────────────────────────────────────────────────────────────────────

/** Per-file results from bun's junit report. A file that failed to load never appears, so callers treat absent as failing. */
export function parseJunit(xml: string, prefix = ""): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const m of xml.matchAll(/^ {2}<testsuite name="([^"]*)" file="[^"]*"[^>]*?\bfailures="(\d+)"/gm)) {
    out.set(prefix + unescapeXml(m[1]!), m[2] === "0");
  }
  return out;
}

function unescapeXml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Files with type errors in Typecheck.ts output, as `typecheck:<repo-relative path>` units. Each pass prints a `▶ <label>`
 * header and reports paths relative to its own directory (the Pulse pass runs in LIFEOS/PULSE), so a path is resolved
 * against the pass it appears under, and the same file gets the same unit name from either pass.
 */
export function parseTypecheck(out: string): Set<string> {
  const files = new Set<string>();
  let base = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("▶ ")) { base = /^▶ Pulse\b/.test(line) ? "LIFEOS/PULSE" : ""; continue; }
    const m = line.match(/^([^\s(][^(]*?)\(\d+,\d+\): error TS\d+/);
    if (m) files.add(`typecheck:${posix.normalize(posix.join(base, m[1]!.trim()))}`);
  }
  return files;
}

/**
 * Typecheck.ts ran every pass and finished: its summary says how many passes ran and none was skipped. Without this a
 * crashed run (tsc missing, killed) parses as no errors, every failing file reads as recovered, and the next healthy
 * run reports each of them as a new break. Pure.
 */
export function typecheckFinished(out: string, status: number | null): boolean {
  if (/INCOMPLETE:/.test(out)) return false;
  const m = out.match(/(\d+) pass\(es\) run · (\d+) with type errors/);
  if (!m) return false;
  return (m[2] === "0") === (status === 0);
}

/**
 * Fold one run into the state. A unit seen passing gets this head as its last pass. A typecheck unit absent from the
 * failing set passed (the whole program was checked); a test unit absent from the run was deleted and is dropped.
 * A newly failing unit is a candidate break only when it has a last pass.
 */
export function classify(prev: State | null, results: Map<string, boolean>, typecheckFailing: Set<string> | null, head: string, ts: string): {
  state: State; candidates: { unit: string; lastPass: string }[]; preexisting: string[]; recovered: string[];
} {
  invariant(SHA.test(head), "classify needs a full commit id");
  const units: Record<string, UnitState> = {};
  const candidates: { unit: string; lastPass: string }[] = [];
  const preexisting: string[] = [];
  const recovered: string[] = [];
  const now = new Map(results);
  if (typecheckFailing) {
    for (const u of typecheckFailing) now.set(u, false);
    for (const u of Object.keys(prev?.units ?? {})) if (u.startsWith("typecheck:") && !typecheckFailing.has(u)) now.set(u, true);
  }
  for (const [unit, pass] of now) {
    const before = prev?.units[unit];
    // A typecheck unit never seen before was clean at the previous head, because that run checked every file.
    const priorPass = before ? before.lastPass : unit.startsWith("typecheck:") && prev && typecheckFailing ? prev.head : null;
    if (pass) {
      units[unit] = { pass: true, lastPass: head };
      if (before && !before.pass) recovered.push(unit);
    } else {
      units[unit] = { pass: false, lastPass: priorPass, ...(before?.broken ? { broken: before.broken } : {}) };
      if (priorPass === null) preexisting.push(unit);
      // Judged again every run until a break is reported: a flaky or outside verdict is not a settlement.
      else if (!before?.broken) candidates.push({ unit, lastPass: priorPass });
    }
  }
  return { state: { version: 1, head, ts, units }, candidates, preexisting, recovered };
}

/** First commit in `commits` (oldest first, all after a good commit) where `bad` is true, assuming one flip. */
export function firstBad(commits: string[], bad: (sha: string) => boolean): string | null {
  let lo = 0, hi = commits.length - 1, found: string | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bad(commits[mid]!)) { found = commits[mid]!; hi = mid - 1; } else lo = mid + 1;
  }
  return found;
}

// ── git and process ──────────────────────────────────────────────────────────

function git(repo: string, args: string[]): string {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${repo}: ${(r.stderr || "").trim().split("\n")[0]}`);
  return r.stdout.trim();
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** The clone and what it links from the source: every checkout re-links, because `git clean` removes a symlink `.gitignore` matches only as a directory. */
export interface Clone { dir: string; src: string; links: string[]; home: string; user: string }

/** Clone paths repointed into the scratch USER dir after every checkout (target relative to it). */
const SCRATCH_LINKS: Record<string, string> = { "LIFEOS/USER": "", "LIFEOS/MEMORY": "MEMORY" };

/**
 * Every ignored `node_modules` directory in the source, beside the fixed links: the suite needs each one (Pulse,
 * LIFEOS/TOOLS and several skills have their own), and a missing one makes its tests fail from the first run and
 * never be watched.
 */
export function untrackedLinks(src: string, fixed: string[]): string[] {
  let dirs: string[] = [];
  try {
    dirs = git(src, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"]).split("\n")
      .filter(p => /(^|\/)node_modules\/$/.test(p)).map(p => p.replace(/\/$/, ""));
  } catch { /* no extra links; the fixed ones still apply */ }
  return [...new Set([...fixed, ...dirs])];
}

/**
 * Make or refresh the clone at `sha`, with a scratch home emptied for this run. Tests get that home, and the clone's
 * USER and MEMORY links point into its empty USER directory to keep routine test writes in scratch state (ISC-10).
 * Only the `links` (node_modules) come from the source. Never writes the source.
 */
export function prepareClone(source: string, cloneDir: string, sha: string, links: string[]): Clone {
  const src = realpathSync(source);
  mkdirSync(dirname(cloneDir), { recursive: true });
  const base = realpathSync(dirname(cloneDir));
  const clone = join(base, basename(cloneDir));
  invariant(!inside(clone, src) && !inside(src, clone), "the heartbeat clone must live outside the source tree, and the source outside the clone");
  const home = join(base, "home");
  invariant(home !== realpathSync(homedir()) && !inside(src, home) && !inside(home, src), "the scratch home must not be the real home or overlap the source");
  if (!existsSync(join(cloneDir, ".git"))) {
    const r = spawnSync("git", ["clone", "--quiet", "--no-checkout", src, cloneDir], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git clone failed: ${(r.stderr || "").trim().split("\n")[0]}`);
  }
  git(cloneDir, ["fetch", "--quiet", src, "HEAD"]);
  invariant(git(cloneDir, ["cat-file", "-t", sha]) === "commit", "the clone fetched the source but lacks its HEAD commit");
  // Emptied every run, so one run's test writes never reach the next. The path is checked after realpath above.
  rmSync(home, { recursive: true, force: true });
  const user = join(home, ".config", "LIFEOS", "USER");
  mkdirSync(join(user, "MEMORY"), { recursive: true });
  symlinkSync(clone, defaultClaudeDir(home));
  const c: Clone = { dir: clone, src, links, home, user };
  checkout(c, sha);
  return c;
}

function checkout(c: Clone, sha: string): void {
  git(c.dir, ["checkout", "--quiet", "--force", "--detach", sha]);
  git(c.dir, ["clean", "--quiet", "-fd"]);
  for (const rel of c.links) {
    const from = join(c.src, rel), to = join(c.dir, rel);
    if (!existsSync(from)) continue;
    let present = false;
    try { lstatSync(to); present = true; } catch { /* absent */ }
    if (present) continue;
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(realpathSync(from), to);
  }
  // Checkout restores the tracked MEMORY link to the live absolute path, so both are repointed after every checkout.
  for (const [rel, target] of Object.entries(SCRATCH_LINKS)) {
    const to = join(c.dir, rel);
    try { lstatSync(to); rmSync(to, { recursive: true, force: true }); } catch { /* absent */ }
    mkdirSync(dirname(to), { recursive: true });
    symlinkSync(join(c.user, target), to);
  }
}

/** Test units run with the scratch home; the typecheck keeps the real one for bunx's cache and only reads. */
function unitEnv(c: Clone, scratch = true): Record<string, string> {
  const env: Record<string, string> = { CLAUDE_CONFIG_DIR: c.dir, LIFEOS_NOTIFICATION_CHANNEL: "headless", HOME: scratch ? c.home : homedir() };
  for (const key of ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ", "SystemRoot"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * One test file in its own `bun test`. It passes only when bun exits 0 and its report shows the file with no failures.
 * Each file gets its own process because a test that calls `process.exit` ends a shared run with exit 0 and no report,
 * silently dropping every file after it (2026-10-28: the first isolated run lost the whole tracked suite that way).
 */
function filePasses(c: Clone, cwd: string, rel: string, report: string): boolean {
  if (!existsSync(join(cwd, rel))) return false;
  rmSync(report, { force: true });
  // The ./ prefix is load-bearing: a bare relative path drops child stdout for the whole run (PREFERENCES § Gotchas).
  const r = spawnSync("bun", ["test", "--reporter=junit", `--reporter-outfile=${report}`, `./${rel}`], {
    cwd, env: unitEnv(c), stdio: "ignore", timeout: FILE_TIMEOUT_MS,
  });
  if (r.status !== 0 || !existsSync(report)) return false;
  return parseJunit(readFileSync(report, "utf8")).get(rel) === true;
}

/** Run every file of one suite, each in its own process. Every expected file is a unit. */
function runSuite(c: Clone, suite: SuiteDef, outDir: string, timeoutMs: number): Map<string, boolean> {
  const cwd = join(c.dir, suite.cwd);
  const files = git(cwd, ["ls-files", "--", ...suite.patterns]).split("\n").filter(Boolean);
  const results = new Map<string, boolean>();
  // A pathspec that matches nothing would silently drop the whole suite's units from the state.
  if (files.length === 0) throw new Error(`suite ${suite.name} matched no test files (${suite.patterns.join(" ")})`);
  const report = join(outDir, `${suite.name}.xml`);
  const started = Date.now();
  for (const f of files) {
    // Running out of time is a failed run, never a partial one: a file left unrun would read as deleted.
    if (Date.now() - started > timeoutMs) throw new Error(`suite ${suite.name} ran past ${Math.round(timeoutMs / 60000)} min after ${results.size} of ${files.length} files`);
    results.set(suite.prefix + f, filePasses(c, cwd, f, report));
  }
  return results;
}

/** Re-run one test unit in the clone at whatever commit it has checked out, exactly as the run ran it. */
function unitPasses(c: Clone, suites: SuiteDef[], unit: string, outDir: string): boolean {
  const suite = suites.find(s => s.prefix !== "" && unit.startsWith(s.prefix)) ?? suites.find(s => s.prefix === "") ?? suites[0]!;
  const rel = suite.prefix ? unit.slice(suite.prefix.length) : unit;
  return filePasses(c, join(c.dir, suite.cwd), rel, join(outDir, "unit.xml"));
}

function runTypecheck(c: Clone, argv: string[], timeoutMs: number): Set<string> {
  const r = spawnSync(argv[0]!, argv.slice(1), { cwd: c.dir, env: unitEnv(c, false), encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs });
  if (r.error) throw new Error(`typecheck did not run: ${r.error.message}`);
  const out = `${r.stdout}\n${r.stderr}`;
  if (!typecheckFinished(out, r.status)) throw new Error(`typecheck did not finish every pass (exit ${r.status}${r.signal ? `, ${r.signal}` : ""})`);
  return parseTypecheck(out);
}

/** The session that committed `sha`, from CommitOwn's Replay `commit` row, when one exists. */
export function replaySession(sha: string): string | null {
  try {
    const { scan } = require("../REPLAY/index") as typeof import("../REPLAY/index");
    const when = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const row = scan({ streams: ["commit"], fromDate: when }).rows.find(r => r.ref === sha.slice(0, 12));
    return typeof row?.session === "string" ? row.session : null;
  } catch { return null; }
}

// ── state ────────────────────────────────────────────────────────────────────

export function readState(stateDir: string): State | null {
  try {
    const s = JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8")) as State;
    return s && s.version === 1 && SHA.test(s.head) ? s : null;
  } catch { return null; }
}

function writeState(stateDir: string, state: State): void {
  invariant(SHA.test(state.head), "state.json written without a full commit id");
  invariant(Object.values(state.units).every(u => typeof u.pass === "boolean" && (u.lastPass === null || SHA.test(u.lastPass))), "state.json unit with a malformed last pass");
  invariant(Object.values(state.units).every(u => !u.broken || !u.pass), "a passing unit still marked broken");
  invariant(Object.values(state.units).every(u => !u.pass || u.lastPass === state.head), "a passing unit must have this head as its last pass");
  mkdirSync(stateDir, { recursive: true });
  const tmp = join(stateDir, `.state.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(state) + "\n");
  renameSync(tmp, join(stateDir, "state.json"));
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * One heartbeat at a time. The lock holds `<pid> <ms>`; a holder that died (a step killed at its timeout skips
 * `finally`) or is past three hours is stale, and the lock is replaced through a fresh exclusive create.
 */
function takeLock(stateDir: string): boolean {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, "run.lock");
  const mine = `${process.pid} ${Date.now()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(lock, mine, { flag: "wx" }); return true; } catch { /* held */ }
    let pid = 0, at = 0;
    try { [pid, at] = readFileSync(lock, "utf8").trim().split(/\s+/).map(Number) as [number, number]; } catch { continue; }
    if (alive(pid) && Date.now() - at < LOCK_STALE_MS) return false;
    rmSync(lock, { force: true });
  }
  return false;
}

// ── the heartbeat ────────────────────────────────────────────────────────────

function event(severity: "info" | "medium", title: string, summary: string, ref: string, dedup: string): Record<string, unknown> {
  return { id: randomUUID(), source: SOURCE, ts: new Date().toISOString(), kind: "infra", severity, title, summary, ref, url: null, privacy_class: "personal", dedup_key: dedup };
}

function reachable(dir: string, sha: string, head: string): boolean {
  try { git(dir, ["cat-file", "-e", `${sha}^{commit}`]); git(dir, ["merge-base", "--is-ancestor", sha, head]); return true; } catch { return false; }
}

/**
 * Diagnose one candidate break in the clone and leave it checked out at `head`. A unit that cannot be run alone
 * (typecheck files) is reported with its range only. The first failing commit counts only when
 * it fails twice more and its parent passes twice, so one flaky test cannot send the search to a random commit.
 */
function diagnose(opts: HeartbeatOpts, c: Clone, unit: string, lastPass: string, head: string, outDir: string): Break {
  const range = `${lastPass.slice(0, 12)}..${head.slice(0, 12)}`;
  const base = { unit, lastPass, range, firstBad: null, subject: null, session: null };
  if (unit.startsWith("typecheck:")) return { ...base, verdict: "broken" };
  // The last pass is gone (amended or rewritten away): nothing in the range can be blamed.
  if (!reachable(c.dir, lastPass, head)) return { ...base, verdict: "outside" };
  const passes = () => unitPasses(c, opts.suites, unit, outDir);
  try {
    if (passes()) return { ...base, verdict: "flaky" };
    checkout(c, lastPass);
    if (!passes()) return { ...base, verdict: "outside" };
    const commits = git(c.dir, ["rev-list", "--reverse", `${lastPass}..${head}`]).split("\n").filter(Boolean);
    const bad = firstBad(commits, sha => { checkout(c, sha); return !passes(); });
    if (!bad) return { ...base, verdict: "flaky" };
    checkout(c, bad);
    const stillBad = !passes() && !passes();
    checkout(c, `${bad}^`);
    const parentGood = passes() && passes();
    if (!stillBad || !parentGood) return { ...base, verdict: "flaky" };
    return { ...base, verdict: "broken", firstBad: bad, subject: git(c.dir, ["log", "-1", "--format=%s", bad]), session: (opts.sessionOf ?? replaySession)(bad) };
  } finally {
    checkout(c, head);
  }
}

export function runHeartbeat(opts: HeartbeatOpts): HeartbeatResult {
  const timeoutMs = opts.timeoutMs ?? 150 * 60 * 1000;
  const head = git(opts.source, ["rev-parse", "HEAD"]);
  invariant(SHA.test(head), "source HEAD is not a full commit id");
  if (!takeLock(opts.stateDir)) return { ok: true, head, units: 0, failing: 0, preexisting: 0, recovered: 0, breaks: [], error: "skipped: another heartbeat is running" };
  try {
    const c = prepareClone(opts.source, opts.cloneDir, head, untrackedLinks(realpathSync(opts.source), opts.links));
    const outDir = join(opts.stateDir, "reports");
    mkdirSync(outDir, { recursive: true });
    const results = new Map<string, boolean>();
    for (const s of opts.suites) for (const [u, p] of runSuite(c, s, outDir, timeoutMs)) results.set(u, p);
    const tc = opts.typecheck ? runTypecheck(c, opts.typecheck, timeoutMs) : null;
    const prev = readState(opts.stateDir);
    const { state, candidates, preexisting, recovered } = classify(prev, results, tc, head, new Date().toISOString());
    // Many units breaking at once is one cause (a dependency, the environment), never many: one event, no search.
    const mass = candidates.length > MASS_BREAK;
    const breaks: Break[] = mass
      ? candidates.map(x => ({ unit: x.unit, verdict: "broken", lastPass: x.lastPass, firstBad: null, subject: null, session: null, range: `${x.lastPass.slice(0, 12)}..${head.slice(0, 12)}` }))
      : candidates.map(x => diagnose(opts, c, x.unit, x.lastPass, head, outDir));
    // Events before state: a refused event throws here, the state keeps no `broken` mark, and the next run tries again.
    if (mass) {
      opts.emit(event("medium", `${candidates.length} tests broke at once`, `${candidates.length} units that used to pass fail at ${head.slice(0, 12)}, for example ${candidates.slice(0, 5).map(x => x.unit).join(", ")}. That many at once is one cause, such as a dependency or the environment, so no commit search ran.`, head.slice(0, 12), `${SOURCE}:mass:${head.slice(0, 12)}`));
    } else {
      for (const b of breaks.filter(b => b.verdict === "broken")) {
        const at = b.firstBad ? `${b.firstBad.slice(0, 12)} "${b.subject}"${b.session ? ` (session ${b.session})` : ""}` : `somewhere in ${b.range}`;
        opts.emit(event("medium", `Test broke: ${b.unit}`, `${b.unit} passed at ${b.lastPass.slice(0, 12)} and fails at ${head.slice(0, 12)}. First failing commit: ${at}.`, b.unit, `${SOURCE}:break:${b.unit}:${(b.firstBad ?? b.range).slice(0, 25)}`));
      }
    }
    for (const b of breaks) if (b.verdict === "broken") state.units[b.unit] = { ...state.units[b.unit]!, broken: b.firstBad ?? b.range };
    writeState(opts.stateDir, state);
    const failing = Object.values(state.units).filter(u => !u.pass).length;
    const broken = breaks.filter(b => b.verdict === "broken").length;
    opts.emit(event("info", `Suite heartbeat: ${broken} new break${broken === 1 ? "" : "s"}`, `${Object.keys(state.units).length} units at ${head.slice(0, 12)}: ${failing} failing, ${preexisting.length} never passed, ${recovered.length} recovered, ${broken} newly broken.`, head.slice(0, 12), `${SOURCE}:run:${head.slice(0, 12)}`));
    return { ok: true, head, units: Object.keys(state.units).length, failing, preexisting: preexisting.length, recovered: recovered.length, breaks };
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    opts.emit(event("medium", "Suite heartbeat could not run", msg.slice(0, 300), head.slice(0, 12), `${SOURCE}:error:${head.slice(0, 12)}`));
    return { ok: false, head, units: 0, failing: 0, preexisting: 0, recovered: 0, breaks: [], error: msg };
  } finally {
    rmSync(join(opts.stateDir, "run.lock"), { force: true });
  }
}

function liveEmit(ev: Record<string, unknown>): void {
  const { writeEventOnce } = require("../REPLAY/index") as typeof import("../REPLAY/index");
  const r = writeEventOnce(ev as never);
  if (!r.ok) throw new Error(`${SOURCE}: event refused: ${(r as { refused?: string }).refused}`);
}

if (import.meta.main) {
  const cmd = process.argv[2];
  const stateDir = lifeosPath("MEMORY", "STATE", "suite-heartbeat");
  if (cmd === "status") {
    console.log(JSON.stringify(readState(stateDir)));
  } else if (cmd === "run") {
    const source = getClaudeDir();
    const r = runHeartbeat({
      source, cloneDir: join(homedir(), ".cache", "lifeos", "suite-heartbeat", "clone"), stateDir,
      suites: LIFEOS_SUITES, typecheck: ["bun", "LIFEOS/TOOLS/Typecheck.ts"], links: LIFEOS_LINKS, emit: liveEmit,
    });
    console.log(JSON.stringify(r));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error("usage: bun SuiteHeartbeat.ts run|status");
    process.exit(2);
  }
}
