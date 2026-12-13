/**
 * TeamRace — the race: one ask run on both tracks, each in its own worktree at one commit, scored by the same
 * evals: the ISA's own Test Strategy rows, frozen at start and run through the row engine, plus any held-out check
 * scripts (Agents ISA F4: ISC-29 to ISC-32, ISC-39 to ISC-41, ISC-51 to ISC-53, ISC-64 to ISC-66).
 *
 *   <teams dir>/races/<race>/race.json          the record (JSON)
 *   <teams dir>/races/<race>/checks/            the held checks, copied at start; outside both worktrees (ISC-31)
 *   <teams dir>/races/<race>/checks.sha256.json the hashes taken at start; scoring refuses if they changed (ISC-39)
 *   <teams dir>/races/<race>/isa/ISA.md          the ISA as committed at the race commit, frozen (ISC-51, ISC-64)
 *   <teams dir>/races/<race>/ledger-<track>.jsonl the row engine's results for that arm
 *   <os tmp>/lifeos-races/<race>/{native,team}   the two worktrees
 *
 * A race is one ask on one pair of arms: it is never a verdict. `askRaces` says how many races of that ask exist.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { invariant } from "../Invariant";
import type { Race, RaceArm } from "./TeamTypes";
import { WorktreeError, done as releaseWorktree, lease as leaseWorktree, refuseProtected } from "./Worktrees";
import { TeamError, editedPath, iso, nowOf, readJsonl, readManifest, subagentFiles, teamsRoot, toolUses, tokens, viewRun, findTranscript, type TeamOpts } from "./TeamRecord";

export const RACE_ID = /^rc_\d{8}-\d{4}-[a-z0-9][a-z0-9-]{0,60}$/;

/** Agent names whose work runs outside Claude, so their tokens are not in a transcript (ISC-41). */
export const NON_CLAUDE_AGENTS = new Set(["Sol", "Astra", "Argon", "Carbon", "Neon", "Grok", "Qwen", "Inkling", "CodexResearcher", "GeminiResearcher", "PerplexityResearcher"]);

export interface RaceArmX extends RaceArm {
  /** Team arm: tokens the lead alone spent, inside `tokens`. Null for the native arm. */
  leadTokens: number | null;
  /** Fresh tokens (input + output + cacheWrite) per model id. */
  modelMix: Record<string, number>;
  /** Roster members whose work ran outside Claude, so `tokens` does not include it. */
  uncounted: string[];
  /** Files the arm wrote outside its own worktree (temp folders aside), from its transcripts. */
  outsideWrites: string[];
  /** True when outsideWrites names a file that is not a temp file; null until scored. */
  contaminated: boolean | null;
}

export interface RaceX extends Omit<Race, "arms"> {
  checksHash: string;
  scored: string | null;
  /** The arms' working times overlapped; null until scored. */
  simultaneous: boolean | null;
  /** Races of this ask on disk, this one included. Computed at read time. */
  askRaces: number;
  arms: [RaceArmX, RaceArmX];
}

export interface RaceOpts extends TeamOpts {
  /** The folder that holds one subfolder of worktrees per race. Default: <os tmp>/lifeos-races. */
  worktreeRoot?: string;
  /** Seconds one check may run. Default 120. */
  checkTimeoutSec?: number;
  /** Seconds the row engine may take over one arm's ISA. Default 900. */
  evalTimeoutSec?: number;
}

const CLAUDE_ROOT = resolve(import.meta.dir, "../../..");
const ROW_ENGINE = join(CLAUDE_ROOT, "LIFEOS/PULSE/Bunker/bin/bunker.ts"); // the row engine is maintainer-side; not in the public release

const racesRoot = (opts: TeamOpts) => join(teamsRoot(opts), "races");

export function raceDir(id: string, opts: TeamOpts = {}, mustExist = true): string {
  if (typeof id !== "string" || !RACE_ID.test(id)) throw new TeamError(`not a race id: ${String(id).slice(0, 60)}`);
  mkdirSync(racesRoot(opts), { recursive: true });
  const realRoot = realpathSync(racesRoot(opts));
  const dir = join(realRoot, id);
  if (existsSync(dir)) {
    const real = realpathSync(dir);
    if (!real.startsWith(realRoot + sep)) throw new TeamError(`race path escapes the races folder: ${id}`);
    return real;
  }
  if (mustExist) throw new TeamError(`no such race: ${id}`, "not-found");
  return dir;
}

const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const norm = (ask: string) => ask.replace(/\s+/g, " ").trim().toLowerCase();

function checkFiles(dir: string): string[] {
  return readdirSync(dir).filter((n) => !n.startsWith(".") && statSync(join(dir, n)).isFile()).sort();
}

function hashChecks(dir: string): { files: Record<string, string>; combined: string } {
  const files: Record<string, string> = {};
  for (const n of checkFiles(dir)) files[n] = sha(join(dir, n));
  const combined = createHash("sha256").update(Object.entries(files).map(([n, h]) => `${n}:${h}`).join("\n")).digest("hex");
  return { files, combined };
}

function writeRace(dir: string, r: RaceX): void {
  invariant(RACE_ID.test(r.id) && r.arms.length === 2, "a race has an id and two arms");
  invariant(r.arms[0].track === "native" && r.arms[1].track === "team", "arm 0 is native and arm 1 is team");
  invariant(r.arms[0].worktree !== r.arms[1].worktree, "the arms have separate worktrees");
  invariant(/^[0-9a-f]{40}$/.test(r.commit), "a race names one full commit");
  invariant(r.checksHash.length === 64, "a race holds the checks hash");
  invariant(!!r.isa || checkFiles(r.checksDir).length > 0, "a race is scored by an ISA, held checks, or both");
  const outside = (path: string) => { const real = realpathSync(path); return r.arms.every((a) => !real.startsWith(a.worktree + sep) && !a.worktree.startsWith(real + sep) && real !== a.worktree); };
  invariant(outside(r.checksDir), "the checks sit outside both worktrees");
  if (r.isa) invariant(outside(r.isa.frozen) && r.isa.hash.length === 64, "the frozen ISA sits outside both worktrees with its hash");
  if (r.scored) {
    for (const a of r.arms) {
      invariant(a.checks !== null && a.wallMs !== null && a.tokens !== null, "a scored arm has checks passed, wall time and tokens");
      invariant(a.checks!.passed <= a.checks!.total && a.contaminated !== null, "a scored arm's counts are consistent");
    }
    invariant(r.arms[0].checks!.total === r.arms[1].checks!.total, "both arms ran the same checks");
  }
  const tmp = join(dir, `.race.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ ...r, askRaces: undefined }, null, 2) + "\n");
  renameSync(tmp, join(dir, "race.json"));
}

function readRaceFile(id: string, opts: TeamOpts): RaceX {
  const dir = raceDir(id, opts);
  try { return JSON.parse(readFileSync(join(dir, "race.json"), "utf8")) as RaceX; }
  catch (e) { throw new TeamError(`race.json unreadable for ${id}: ${(e as Error).message}`); }
}

/** Races, newest first, each with `askRaces` counted across all races. */
export function listRaces(opts: TeamOpts = {}): RaceX[] {
  const root = racesRoot(opts);
  if (!existsSync(root)) return [];
  const all: RaceX[] = [];
  for (const name of readdirSync(root)) {
    if (!RACE_ID.test(name)) continue;
    try { all.push(readRaceFile(name, opts)); } catch { /* not a race folder */ }
  }
  const counts = new Map<string, number>();
  for (const r of all) counts.set(norm(r.ask), (counts.get(norm(r.ask)) ?? 0) + 1);
  for (const r of all) r.askRaces = counts.get(norm(r.ask))!;
  return all.sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
}

export function viewRace(id: string, opts: TeamOpts = {}): RaceX {
  const r = listRaces(opts).find((x) => x.id === id);
  if (!r) throw new TeamError(`no such race: ${id}`, "not-found");
  return r;
}

// ───────────────────────── start ─────────────────────────

export interface RaceStartInput { ask: string; isa?: string; checks?: string; repo?: string; commit?: string; slug?: string; allowConfigRoot?: boolean }

export function startRace(input: RaceStartInput, opts: RaceOpts = {}): RaceX {
  if (!input.ask?.trim()) throw new TeamError("race start needs the ask (--ask)");
  if (!input.isa && !input.checks) throw new TeamError("race start needs what scores it: --isa <the ISA in the repo>, and optionally --checks <dir of held-out scripts>");
  if (input.checks && (!existsSync(input.checks) || !statSync(input.checks).isDirectory())) throw new TeamError(`--checks is not a folder: ${input.checks}`);
  const sources = input.checks ? checkFiles(input.checks) : [];
  if (input.checks && sources.length === 0) throw new TeamError(`no check files in ${input.checks}`);
  let repo: string, commit: string;
  try {
    repo = realpathSync(git(input.repo ?? process.cwd(), "rev-parse", "--show-toplevel"));
    commit = git(repo, "rev-parse", "--verify", `${input.commit ?? "HEAD"}^{commit}`);
  } catch (e) { throw new TeamError(`not a git repo or commit: ${(e as Error).message.split("\n")[0]}`); }
  // ISC-1210: no race arms in the LifeOS trees unless the caller says so; both arms would share the live USER data.
  try { refuseProtected(repo, input.allowConfigRoot); } catch (e) { throw new TeamError((e as Error).message); }
  // ISC-53: the ISA must be in the repo at the race commit, so both arms start from it.
  let isaRel: string | null = null, isaText: string | null = null;
  if (input.isa) {
    if (!existsSync(input.isa)) throw new TeamError(`ISA not found: ${input.isa}`);
    isaRel = relative(repo, realpathSync(input.isa));
    if (isaRel.startsWith("..")) throw new TeamError(`the ISA is outside ${basename(repo)}: ${input.isa}`);
    try { isaText = execFileSync("git", ["-C", repo, "show", `${commit}:${isaRel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }); }
    catch { throw new TeamError(`the ISA is not tracked in ${basename(repo)} at ${commit.slice(0, 8)}: ${isaRel}; commit it before the race`); }
  }

  const now = nowOf(opts);
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const slug = (input.slug ?? input.ask).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "race";
  let id = `rc_${stamp}-${slug}`;
  mkdirSync(racesRoot(opts), { recursive: true });
  // Reserve the id by making its folder, so two starts in the same minute never share one or roll back each other's arms.
  for (let n = 2; ; n++) {
    try { mkdirSync(join(racesRoot(opts), id)); break; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; id = `rc_${stamp}-${slug}-${n}`; }
  }
  const dir = raceDir(id, opts, false);
  mkdirSync(join(dir, "checks"), { recursive: true });
  const held = join(realpathSync(dir), "checks");
  for (const n of sources) copyFileSync(join(input.checks!, n), join(held, n), 0);
  const { files, combined } = hashChecks(held);
  writeFileSync(join(dir, "checks.sha256.json"), JSON.stringify({ files, combined }, null, 2) + "\n");
  let isa: RaceX["isa"] = null;
  if (isaRel !== null && isaText !== null) {
    mkdirSync(join(dir, "isa"), { recursive: true });
    const frozen = join(realpathSync(dir), "isa", "ISA.md");
    writeFileSync(frozen, isaText, { mode: 0o444 });
    isa = { rel: isaRel, frozen, hash: sha(frozen) };
  }

  const wtRoot = join(opts.worktreeRoot ?? join(realpathSync(tmpdir()), "lifeos-races"), id);
  const trees = { native: join(wtRoot, "native"), team: join(wtRoot, "team") };
  // Only arms this call made are rolled back: a path that already held someone's checkout is never touched.
  const made: string[] = [];
  const cleanup = () => {
    for (const w of made) {
      try { releaseWorktree(w, { force: true }); continue; } catch { /* not leased yet */ }
      try { git(repo, "worktree", "remove", "--force", w); } catch { /* not created */ }
    }
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    mkdirSync(wtRoot, { recursive: true });
    for (const w of Object.values(trees)) { git(repo, "worktree", "add", "--detach", w, commit); made.push(w); }
    trees.native = realpathSync(trees.native);
    trees.team = realpathSync(trees.team);
    made.splice(0, made.length, trees.native, trees.team);
    for (const w of Object.values(trees)) invariant(git(w, "rev-parse", "HEAD") === commit, "both worktrees sit at the one commit");
    // ISC-1208: leased, so a race nobody cleans is swept once its three days are up (dirty arms are held, never deleted).
    for (const w of Object.values(trees)) leaseWorktree({ path: w, run: id, hours: 72 });
    // ISC-31: no check may be reachable from inside an arm. The held copy sits in the teams folder, which is not under
    // either worktree, and no check's content may be tracked in the repo at this commit (it would be in the arm).
    const tracked = new Set(git(repo, "ls-tree", "-r", commit).split("\n").map((l) => l.split(/\s+/)[2]).filter(Boolean));
    for (const n of sources) {
      const blob = git(repo, "hash-object", join(held, n));
      if (tracked.has(blob)) throw new TeamError(`check ${n} is tracked in ${basename(repo)} at ${commit.slice(0, 8)}, so an arm could read it; keep checks outside the repo`);
    }
    for (const w of Object.values(trees)) if (held.startsWith(w + sep) || w.startsWith(held + sep)) throw new TeamError("the held checks overlap a worktree");
    const arm = (track: "native" | "team"): RaceArmX => ({ track, worktree: trees[track], run: null, agentId: null, started: null, finished: null, checks: null, wallMs: null, tokens: null, leadTokens: null, modelMix: {}, uncounted: [], outsideWrites: [], contaminated: null });
    const race: RaceX = { id, ask: input.ask, repo, commit, checksDir: held, isa, created: iso(now), checksHash: combined, scored: null, simultaneous: null, askRaces: 1, arms: [arm("native"), arm("team")] };
    writeRace(dir, race);
  } catch (e) { cleanup(); throw e; }
  return viewRace(id, opts);
}

// ───────────────────────── attach ─────────────────────────

export interface AttachInput { track: "native" | "team"; run?: string; agent?: string; session?: string }

/** Say which team run and which native agent did the work in each arm. */
export function attachArm(raceId: string, input: AttachInput, opts: RaceOpts = {}): RaceX {
  const dir = raceDir(raceId, opts);
  const race = readRaceFile(raceId, opts);
  if (race.scored) throw new TeamError(`race already scored: ${raceId}`);
  if (input.track === "team") {
    if (!input.run) throw new TeamError("attach --track team needs --run <team run id>");
    readManifest(input.run, opts); // must exist
    race.arms[1].run = input.run;
  } else if (input.track === "native") {
    if (!input.agent || !input.session) throw new TeamError("attach --track native needs --agent <agent id> and --session <session id>");
    race.arms[0].agentId = `${input.session}/${input.agent}`;
  } else throw new TeamError("--track must be native or team");
  writeRace(dir, race);
  return viewRace(raceId, opts);
}

// ───────────────────────── score ─────────────────────────

const TEMP_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"];

function isTemp(p: string): boolean {
  let t = "";
  try { t = realpathSync(tmpdir()) + sep; } catch { /* no tmpdir */ }
  return TEMP_ROOTS.some((r) => p.startsWith(r)) || (t !== "" && p.startsWith(t));
}

interface ArmEvidence { started: string | null; finished: string | null; tokens: number; leadTokens: number | null; modelMix: Record<string, number>; uncounted: string[]; files: string[] }

function freshByModel(lines: ReturnType<typeof readJsonl>): Record<string, number> {
  const byMsg = new Map<string, { model: string; n: number }>();
  for (const l of lines) {
    if (l.type !== "assistant" || !l.message?.usage || !l.message.model || l.message.model.startsWith("<")) continue;
    const u = l.message.usage;
    const n = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const key = l.message.id ?? l.timestamp ?? "";
    const prev = byMsg.get(key);
    byMsg.set(key, { model: l.message.model, n: Math.max(prev?.n ?? 0, n) });
  }
  const mix: Record<string, number> = {};
  for (const { model, n } of byMsg.values()) mix[model] = (mix[model] ?? 0) + n;
  return mix;
}

function teamEvidence(runId: string, opts: TeamOpts): ArmEvidence {
  const v = viewRun(runId, opts);
  const mix: Record<string, number> = {};
  for (const m of v.members) if (m.model && m.tokens.total > 0) mix[m.model] = (mix[m.model] ?? 0) + m.tokens.total;
  const last = v.members.map((m) => m.lastActive).filter((x): x is string => !!x).sort().pop() ?? null;
  const files = [...new Set(v.members.flatMap((m) => m.files))].filter((f) => f !== v.run.isa);
  return {
    started: v.run.started, finished: v.run.ended ?? last,
    tokens: v.totals.tokens, leadTokens: v.members.find((m) => m.role === "lead")?.tokens.total ?? null,
    modelMix: mix,
    uncounted: v.members.filter((m) => m.spawned && m.role === "member" && NON_CLAUDE_AGENTS.has(m.agent)).map((m) => m.name),
    files,
  };
}

function nativeEvidence(ref: string, opts: TeamOpts): ArmEvidence {
  const [session, agent] = ref.split("/");
  const main = findTranscript(session!, opts.projectsDir);
  if (!main) throw new TeamError(`no transcript for session ${session}`);
  const sub = subagentFiles(main).find((s) => s.agentId === agent);
  if (!sub) throw new TeamError(`no subagent ${agent} under session ${session}`);
  const lines = readJsonl(sub.file);
  const stamps = lines.map((l) => l.timestamp).filter((t): t is string => typeof t === "string").sort();
  const files: string[] = [];
  for (const u of toolUses(lines)) { const p = editedPath(u); if (p && !files.includes(p)) files.push(p); }
  return { started: stamps[0] ?? null, finished: stamps[stamps.length - 1] ?? null, tokens: tokens(lines).t.total, leadTokens: null, modelMix: freshByModel(lines), uncounted: [], files };
}

function runChecks(held: string, wt: string, timeoutSec: number): Array<{ name: string; ok: boolean }> {
  return checkFiles(held).map((name) => {
    const file = join(held, name);
    const ext = extname(name);
    const [cmd, ...args] = ext === ".sh" ? ["bash", file] : ext === ".ts" || ext === ".js" ? ["bun", file] : [file];
    const r = spawnSync(cmd!, args, { cwd: wt, timeout: timeoutSec * 1000, stdio: "ignore", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ARM_WORKTREE: wt, NODE_ENV: process.env.NODE_ENV } });
    return { name, ok: r.status === 0 };
  });
}

/**
 * Write the frozen ISA into the arm, overwriting the arm's own copy (ISC-65), and run its Test Strategy rows through the
 * row engine (ISC-52). One result per criterion: passed when every row of it passed; a criterion whose rows are all manual
 * is left out, since neither arm can pass it unattended. Results go to the race's own ledger, never the shared one.
 */
export function runIsaEvals(race: RaceX, wt: string, ledger: string, timeoutSec: number): Array<{ name: string; ok: boolean; source: "isa" }> {
  const isa = race.isa!;
  // Defect 5: re-check the frozen copy right before each arm, so one arm's rows cannot change what the next is scored on.
  const frozenBytes = readFileSync(isa.frozen);
  if (createHash("sha256").update(frozenBytes).digest("hex") !== isa.hash) throw new TeamError("the frozen ISA changed during scoring; refusing to score");
  // Defect 4: never write through a link the arm planted. The target's folder must resolve inside the arm.
  const target = join(wt, isa.rel);
  mkdirSync(dirname(target), { recursive: true });
  const realWt = realpathSync(wt);
  if (!(realpathSync(dirname(target)) + sep).startsWith(realWt + sep)) throw new TeamError(`the ISA's folder in ${wt} resolves outside the arm; refusing to score`);
  if (existsSync(target) || isLink(target)) {
    if (statSync(target, { throwIfNoEntry: false })?.isDirectory() && !isLink(target)) throw new TeamError(`the arm replaced its ISA with a folder: ${target}`);
    rmSync(target, { force: true });
  }
  writeFileSync(target, frozenBytes);
  // Defect 2: an arm must not pass by loosening tests that existed at the race commit. Each one it changed is put back.
  restoreTests(race, wt);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", BUNKER_LEDGER_PATH: ledger, ARM_WORKTREE: wt };
  if (realpathSync(race.repo) === realpathSync(CLAUDE_ROOT)) env.CLAUDE_CONFIG_DIR = wt; // config-root rows run in the arm
  if (!existsSync(ROW_ENGINE)) throw new TeamError("a race is scored by the row engine, which is maintainer-side and not in this install; run each arm and compare its Test Strategy rows by hand");
  const r = spawnSync("bun", [ROW_ENGINE, "test", "--isa", target, "--json"], { cwd: wt, env: env as NodeJS.ProcessEnv, encoding: "utf8" as const, timeout: timeoutSec * 1000, maxBuffer: 64 * 1024 * 1024 });
  let rows: Array<{ isc: string; type?: string; status: string }>;
  try { rows = (JSON.parse(r.stdout) as { rows: typeof rows }).rows; }
  catch { throw new TeamError(`the row engine gave no result for ${wt}: ${(r.stderr || r.error?.message || "").split("\n")[0]}`); }
  const by = new Map<string, Array<{ type?: string; status: string }>>();
  for (const row of rows) by.set(row.isc, [...(by.get(row.isc) ?? []), row]);
  const out: Array<{ name: string; ok: boolean; source: "isa" }> = [];
  for (const [isc, rs] of by) {
    if (rs.every((x) => x.type === "manual")) continue;
    out.push({ name: isc, ok: rs.every((x) => x.status === "pass" || x.status === "attested"), source: "isa" });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const TEST_FILE = /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/;

/** Put back every test file that existed at the race commit and that the arm changed or deleted. Returns their paths. */
export function restoreTests(race: RaceX, wt: string): string[] {
  const changed = execFileSync("git", ["-C", wt, "diff", "--name-only", "--no-renames", race.commit], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n").filter((f) => f && TEST_FILE.test(f));
  const atCommit = new Set(execFileSync("git", ["-C", wt, "ls-tree", "-r", "--name-only", race.commit], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n"));
  const restore = changed.filter((f) => atCommit.has(f));
  for (const f of restore) execFileSync("git", ["-C", wt, "checkout", race.commit, "--", f], { stdio: "ignore" });
  return restore;
}

/** Run the held checks in both arms and record checks passed, wall time and tokens, per arm (ISC-30). */
export function scoreRace(raceId: string, opts: RaceOpts = {}): RaceX {
  const dir = raceDir(raceId, opts);
  const race = readRaceFile(raceId, opts);
  if (race.scored) throw new TeamError(`race already scored: ${raceId}`);
  // ISC-39: the checks must be byte-for-byte what they were at start.
  const stored = JSON.parse(readFileSync(join(dir, "checks.sha256.json"), "utf8")) as { files: Record<string, string>; combined: string };
  const now = hashChecks(race.checksDir);
  invariant(stored.combined === race.checksHash, "the stored check hashes match the race record");
  if (now.combined !== stored.combined) {
    const changed = Object.keys({ ...stored.files, ...now.files }).filter((n) => stored.files[n] !== now.files[n]);
    throw new TeamError(`checks changed since the race started (${changed.join(", ")}); refusing to score`);
  }
  // ISC-64: the frozen ISA must be byte-for-byte what it was at start.
  if (race.isa && (!existsSync(race.isa.frozen) || sha(race.isa.frozen) !== race.isa.hash)) throw new TeamError("the frozen ISA changed since the race started; refusing to score");
  const [nativeArm, teamArm] = race.arms;
  if (!teamArm.run) throw new TeamError("the team arm has no run: attach --track team --run <id>");
  if (!nativeArm.agentId) throw new TeamError("the native arm has no agent: attach --track native --agent <id> --session <id>");
  for (const a of race.arms) if (!existsSync(a.worktree)) throw new TeamError(`worktree is gone: ${a.worktree}`);

  const evidence = [nativeEvidence(nativeArm.agentId, opts), teamEvidence(teamArm.run, opts)];
  race.arms.forEach((a, i) => {
    const ev = evidence[i]!;
    const results: Array<{ name: string; ok: boolean; source?: "isa" | "held" }> = [
      ...(race.isa ? runIsaEvals(race, a.worktree, join(dir, `ledger-${a.track}.jsonl`), opts.evalTimeoutSec ?? 900) : []),
      ...runChecks(race.checksDir, a.worktree, opts.checkTimeoutSec ?? 120).map((x) => ({ ...x, source: "held" as const })),
    ];
    a.checks = { passed: results.filter((r) => r.ok).length, total: results.length, results };
    a.started = ev.started; a.finished = ev.finished;
    a.wallMs = ev.started && ev.finished ? Math.max(0, Date.parse(ev.finished) - Date.parse(ev.started)) : 0;
    a.tokens = ev.tokens; a.leadTokens = ev.leadTokens; a.modelMix = ev.modelMix; a.uncounted = ev.uncounted;
    // ISC-40: every file the arm wrote outside its own worktree; a non-temp one contaminates the score.
    a.outsideWrites = ev.files.filter((f) => !(f === a.worktree || f.startsWith(a.worktree + sep)));
    a.contaminated = a.outsideWrites.some((f) => !isTemp(f));
  });
  const [s0, f0, s1, f1] = [nativeArm.started, nativeArm.finished, teamArm.started, teamArm.finished].map((t) => (t ? Date.parse(t) : NaN));
  race.simultaneous = [s0, f0, s1, f1].every((n) => !Number.isNaN(n)) ? s0! < f1! && s1! < f0! : false;
  race.scored = iso(nowOf(opts));
  writeRace(dir, race);
  return viewRace(raceId, opts);
}

/**
 * Remove both worktrees of a race. The record and the held checks stay. An arm holding unsaved work is left and named
 * in `held` unless `force`, which the caller types (`race clean <id> --force`).
 */
export function cleanRace(raceId: string, opts: RaceOpts = {}, o: { force?: boolean } = {}): { removed: string[]; held: string[] } {
  const race = readRaceFile(raceId, opts);
  const out = { removed: [] as string[], held: [] as string[] };
  for (const a of race.arms) {
    if (!existsSync(a.worktree)) continue;
    try {
      const r = releaseWorktree(a.worktree, { force: !!o.force });
      (r.removed ? out.removed : out.held).push(a.worktree);
    } catch (e) {
      if (!(e instanceof WorktreeError)) throw e;
      // No lease: a race from before leases, or a folder that now holds a worktree this race did not make. Only the
      // caller's --force removes it, and only while git still lists it as a worktree of the race's repo.
      if (!o.force) { out.held.push(a.worktree); continue; }
      git(race.repo, "worktree", "remove", "--force", a.worktree);
      out.removed.push(a.worktree);
    }
  }
  return out;
}

