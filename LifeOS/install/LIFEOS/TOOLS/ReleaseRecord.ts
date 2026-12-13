#!/usr/bin/env bun
/**
 * ReleaseRecord — every deploy carries its version and CHANGELOG entry.
 *
 * Record shipped changes with their version so the release history reflects what was deployed.
 * Airlock.ts runs `check` before every deploy, so the record is kept by the deploy path itself,
 * in every repo.
 *
 *   bun ReleaseRecord.ts status  [dir] [--json]   version, last release marker, unrecorded commits
 *   bun ReleaseRecord.ts check   [dir]            exit 1 when shipping commits are not recorded or the newest release left
 *                                                 its governing ISA out of sync (no criterion change, or a change-record gap), 2 when git history cannot be read
 *
 * Code sync (ISASystem.md § Code sync): `prepare` refuses, and `check` fails, a release whose
 * shipping commits change code governed by an ISA (IsaGoverning.ts) with no criterion line added, ticked or changed
 * in that ISA over the same range. This is the ship gate, so a feature cannot reach a release with its ISA untouched.
 * Since 2026-12-05 it also reads that ISA's change record over the range (ISASystem.md § The change record), through
 * the reader the finish check uses, so a release cannot carry a new criterion that has no Decisions row.
 *   bun ReleaseRecord.ts prepare [dir] --notes "<what shipped, in plain words>" [--isc "ISC-12,ISC-13"] [--caps N] [--no-commit]
 *
 * The record: a section on top of CHANGELOG.md per release, `## <version> — <date>`, then
 * `<!-- release: <sha> -->` naming the last commit it covers, then the notes. The version
 * lives in package.json when present, else VERSION. Versions are four-level Major.Minor.Feature.Patch
 * through Version.ts (LedgerSystem.md § The scheme); a legacy three-level M.F.P is converted to M.0.F.P on
 * its next release. Bump: one feature step per Deeds cap in range, else patch + 1; a repo's first release
 * is one feature step; never minor or major (both human-gated).
 * `check` is pure git so a model outage can never block a deploy; only `prepare` calls Deeds.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { invariant } from "./Invariant";
import { changedCriteria, changedCriteriaBetween, CRITERION_ID, governingIsa, isCodeFile } from "./IsaGoverning";
import { changeRecord, commonRecord, recordGaps } from "./lib/IsaChangeRecord";
import { commitOwn } from "./CommitOwn";
import { appNameFor, recordAppRow, releaseRow } from "./ReplayAppRows";
import { formatVersion, isFourLevel, parseVersion } from "./Version";

const MARKER = /<!-- release: ([0-9a-f]{7,40}) -->/;
const MARKER_ALL = /<!-- release: ([0-9a-f]{7,40}) -->/g;
const ISC_MARKER = /<!-- isc: ([^>]*) -->/;

export type Commit = { sha: string; subject: string; files: string[]; pkgVersionOnly?: boolean };
export type Status = {
  root: string;
  version: string | null;
  versionFile: "package.json" | "VERSION" | null;
  marker: string | null;
  markerInHistory: boolean;
  unrecorded: Commit[];
};

function git(root: string, args: string[]): { ok: boolean; code: number | null; out: string; err: string } {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  return { ok: r.status === 0, code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

export function repoRoot(dir: string): string {
  const r = git(resolve(dir), ["rev-parse", "--show-toplevel"]);
  if (!r.ok || !r.out) throw new Error(`${dir} is not inside a git repository`);
  return r.out;
}

const isRecordFile = (f: string) => f.endsWith(".md") || basename(f) === "ISA.html" || f === "VERSION" || f === "LIFEOS/VERSION"; // git-root-relative: LIFEOS/VERSION when the root is ~/.claude (public issue #2450, @Hoyass)

/**
 * A commit that ships nothing: every file it touches is a doc or a record. Only the file list decides, never the
 * subject, so a `release:` subject on a code change still counts as shipping. The root package.json counts as a
 * record only when the commit changed nothing in it but the version field (`pkgVersionOnly`), as `prepare` does.
 */
export function isRecordOnly(c: Pick<Commit, "files" | "pkgVersionOnly">): boolean {
  return c.files.length > 0 && c.files.every((f) => isRecordFile(f) || (basename(f) === "package.json" && c.pkgVersionOnly === true));
}

export function lastMarker(changelog: string | null): string | null {
  return changelog?.match(MARKER)?.[1] ?? null;
}

/** Every release marker, newest first. */
export function allMarkers(changelog: string | null): string[] {
  return changelog ? [...changelog.matchAll(MARKER_ALL)].map((m) => m[1]!) : [];
}

/** The day the code-sync rule began; release sections dated earlier predate it and are not held to it. */
export const CODE_SYNC_SINCE = "2026-10-24";

/**
 * The first whole day under the change-record rule, which landed during 2026-12-04. A commit dated earlier was made
 * before the rule existed and is never charged for it at ship.
 */
export const CHANGE_RECORD_SINCE = "2026-12-05";

/** The date on the newest release section header (`## 1.2.3 — 2026-10-24`), or null. */
export function newestSectionDate(changelog: string | null): string | null {
  return changelog?.match(/^## \S+ — (\d{4}-\d{2}-\d{2})/m)?.[1] ?? null;
}

/** The criteria the newest release section names (`<!-- isc: ISC-1, ISC-2 -->`), empty when it names none. */
export function newestIscs(changelog: string | null): string[] {
  if (!changelog) return [];
  const start = changelog.search(/^## /m);
  if (start < 0) return [];
  const next = changelog.slice(start + 3).search(/^## /m);
  const section = next < 0 ? changelog.slice(start) : changelog.slice(start, start + 3 + next);
  return parseIscs(section.match(ISC_MARKER)?.[1] ?? "");
}

export function parseIscs(list: string): string[] {
  return [...new Set(list.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter((x) => CRITERION_ID.test(x)))];
}

/** The ISAs inside this repo that govern code the commits touch, each with the files of theirs that changed. */
function owedIsas(repo: string, commits: Commit[]): Map<string, Set<string>> {
  const owed = new Map<string, Set<string>>();
  for (const c of commits) {
    for (const f of c.files) {
      if (!isCodeFile(join(repo, f))) continue;
      const isa = governingIsa(join(repo, f));
      if (!isa || !(isa === repo || isa.startsWith(repo + "/"))) continue;
      if (!owed.has(isa)) owed.set(isa, new Set());
      owed.get(isa)!.add(f);
    }
  }
  return owed;
}

const fileList = (files: Set<string>) => [...files].slice(0, 5).join(", ") + (files.size > 5 ? `, …and ${files.size - 5} more` : "");

/**
 * Code sync at ship time (ISASystem.md § Code sync): when the shipping commits in `from..HEAD` change code governed
 * by an ISA, the release names the criteria it ships (`iscs`), and at least one of them has its criterion line
 * added, ticked or changed in that ISA over the same range. Naming them is what stops an unrelated tick (a prior
 * release's acceptance landing after it) from passing for this release. The ISA's change record over the range is
 * read too (changeRecordProblem). Null when both hold; else the message.
 * A first release (`from` null) has no range to compare and is not checked.
 */
export function isaProblem(root: string, from: string | null, iscs: string[] = []): string | null {
  if (!from) return null;
  const repo = realpathSync(repoRoot(root));
  const pkgRel = relative(repo, join(root, "package.json"));
  const shipping = commitsSince(root, from, releaseScope(root, repo), pkgRel).filter((c) => !isRecordOnly(c));
  const missing: string[] = [];
  for (const [isa, files] of owedIsas(repo, shipping)) {
    const d = git(repo, ["diff", `${from}..HEAD`, "--", relative(repo, isa)]);
    if (!d.ok) throw new Error(`could not diff ${relative(repo, isa)} over ${from.slice(0, 7)}..HEAD (git exited ${d.code ?? "on a signal"}); the ISA cannot be called in sync`);
    const changed = changedCriteria(d.out);
    // A note added on a criterion's wrapped lines changes that criterion too; the diff alone only sees its first line.
    const rel = relative(repo, isa);
    const was = git(repo, ["show", `${from}:${rel}`]);
    const now = git(repo, ["show", `HEAD:${rel}`]);
    if (was.ok && now.ok) for (const id of changedCriteriaBetween(was.out, now.out)) changed.add(id);
    if (iscs.some((id) => changed.has(id))) continue;
    // Naming stays required (an unrelated tick must not pass), but the refusal lists what did change so the
    // fix is one rerun, never a hunt through the ISA diff.
    const seen = changed.size ? ` (criteria changed in this range: ${[...changed].join(", ")})` : " (no criterion line changed in this range)";
    const why = !iscs.length
      ? `the release names no criteria${seen}`
      : `none of ${iscs.join(", ")} had its criterion line added, ticked or changed there${seen}`;
    missing.push(`  ${relative(repo, isa)} — code changed (${fileList(files)}), but ${why}`);
  }
  const sync = missing.length
    ? `the ISA is not in sync with the code this release ships (ISASystem.md § Code sync):\n${missing.join("\n")}\nAdd or tick the criteria for what changed, with their evidence, commit the ISA, and name them on the release: prepare … --isc "ISC-12,ISC-13".`
    : null;
  const record = changeRecordProblem(root, from, shipping);
  return sync && record ? `${sync}\n${record}` : sync ?? record;
}

/**
 * The change record at ship time (ISASystem.md § The change record): an ISA whose governed code ships in commits
 * dated on or after CHANGE_RECORD_SINCE carries, over that stretch, what the one reader (lib/IsaChangeRecord.ts)
 * asks of a turn. Three things keep it from stopping a release that owes nothing. A commit made before the rule is
 * never charged: the ISA at HEAD is compared with the ISA at the last release and at each newest commit in range
 * made before the rule (a branch merged late gives more than one), and only what is new against every one of them
 * is new. An ISA that existed at none of them is skipped, as the finish check skips one new this turn. And no Errata
 * ledger is read, because on a shared ISA a teammate's id lives on their machine. The read spans the whole stretch,
 * so one Decisions row covers every criterion opened in it: this is a floor, never proof that each change had its
 * own row. A merge commit lists no files (as everywhere in this record), and an ISA moved with its code reads as new.
 */
export function changeRecordProblem(root: string, from: string, shipping?: Commit[]): string | null {
  const repo = realpathSync(repoRoot(root));
  const log = git(repo, ["log", "--format=%H%x09%cs%x09%P", `${from}..HEAD`]);
  if (!log.ok) throw new Error(`could not read the commit dates ${from.slice(0, 7)}..HEAD in ${repo} (git exited ${log.code ?? "on a signal"}); the change record cannot be called whole`);
  const range = log.out ? log.out.split("\n").map((l) => { const [sha, day, parents] = l.split("\t"); return { sha: sha!, day: day!, parents: (parents ?? "").split(" ").filter(Boolean) }; }) : [];
  const underRule = new Set(range.filter((c) => c.day >= CHANGE_RECORD_SINCE).map((c) => c.sha));
  const commits = (shipping ?? commitsSince(root, from, releaseScope(root, repo), relative(repo, join(root, "package.json"))).filter((c) => !isRecordOnly(c))).filter((c) => underRule.has(c.sha));
  const owed = owedIsas(repo, commits);
  if (!owed.size) return null;
  // The older history the range holds: every commit made before the rule that no other such commit descends from.
  const byId = new Map(range.map((c) => [c.sha, c]));
  const older = range.filter((c) => !underRule.has(c.sha));
  const covered = new Set<string>();
  for (const c of older) {
    const walk = [...c.parents];
    while (walk.length) {
      const p = walk.pop()!;
      if (covered.has(p) || !byId.has(p)) continue;
      covered.add(p);
      walk.push(...byId.get(p)!.parents);
    }
  }
  const bases = [from, ...older.filter((c) => !covered.has(c.sha)).map((c) => c.sha)];
  const lines: string[] = [];
  for (const [isa, files] of owed) {
    const rel = relative(repo, isa);
    /** The ISA's text at a revision; null when that revision has no such file. A read git refuses throws. */
    const at = (rev: string): string | null => {
      const ls = git(repo, ["ls-tree", "--name-only", rev, "--", rel]);
      if (!ls.ok) throw new Error(`could not read ${rel} at ${rev.slice(0, 7)} (git exited ${ls.code ?? "on a signal"}); the change record cannot be called whole`);
      if (!ls.out) return null;
      const show = git(repo, ["show", `${rev}:${rel}`]);
      if (!show.ok) throw new Error(`could not read ${rel} at ${rev.slice(0, 7)} (git exited ${show.code ?? "on a signal"}); the change record cannot be called whole`);
      return show.out;
    };
    const now = at("HEAD");
    const before = bases.map(at).filter((t): t is string => t !== null);
    if (now === null || !before.length) continue;
    let gaps: string[];
    if (before.includes(now)) {
      // An ISA untouched since the last release is already refused by the code-sync check, in words that say how to fix it.
      gaps = bases.length === 1 ? [] : [`Nothing in it changed in the commits dated ${CHANGE_RECORD_SINCE} or later, while code it governs did (${fileList(files)}).`];
    } else gaps = recordGaps(commonRecord(before.map((t) => changeRecord(t, now))));
    for (const g of gaps) lines.push(`  ${rel} — ${g}`);
  }
  if (!lines.length) return null;
  return `the change record is not whole for the code this release ships (ISASystem.md § The change record):\n${lines.join("\n")}\nAdd what is missing to the ISA, commit it, and run this again.`;
}

/** True when the commit's package.json differs from its parent's in the version field alone; any doubt is false (shipping). */
function packageVersionOnly(root: string, sha: string, pkgRel = "package.json"): boolean {
  const read = (rev: string): Record<string, unknown> | null => {
    const r = git(root, ["show", `${rev}:${pkgRel}`]);
    if (!r.ok) return null;
    try { const j = JSON.parse(r.out) as unknown; return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : null; } catch { return null; }
  };
  const now = read(sha), before = read(`${sha}^`);
  if (!now || !before) return false;
  return versionOnlyChange(before, now);
}

/** True when two parsed package manifests differ in their "version" field alone; shared with Review's tier (Review ISA ISC-593). Pure. */
export function versionOnlyChange(before: Record<string, unknown>, now: Record<string, unknown>): boolean {
  const { version: _a, ...restNow } = now;
  const { version: _b, ...restBefore } = before;
  return isDeepStrictEqual(restNow, restBefore);
}

/** Every commit past the marker. A history that cannot be read throws: an unreadable range is never an empty one. */
function commitsSince(root: string, marker: string | null, scope: string[] = [], pkgRel = "package.json"): Commit[] {
  const range = marker ? `${marker}..HEAD` : "HEAD";
  const r = git(root, ["log", "--format=%x00%H%x09%s", "--name-only", range, ...(scope.length > 0 ? ["--", ...scope.map((p) => `:(top)${p}`)] : [])]);
  if (!r.ok) throw new Error(`could not read the git history ${range} in ${root} (git exited ${r.code ?? "on a signal"}: ${r.err.split("\n")[0] || "no message"}); the record cannot be called current`);
  if (!r.out) return [];
  return r.out.split("\0").filter(Boolean).map((block) => {
    const [head, ...rest] = block.split("\n");
    const [sha, ...subj] = head!.split("\t");
    const files = rest.map((l) => l.trim()).filter(Boolean);
    const c: Commit = { sha: sha!, subject: subj.join("\t"), files };
    if (files.includes(pkgRel) && files.every((f) => f === pkgRel || isRecordFile(f))) c.pkgVersionOnly = packageVersionOnly(root, c.sha, pkgRel);
    return c;
  });
}

/** Is the marker an ancestor of HEAD? git's exit 1 is no; a marker this repo does not have is no; any other failure throws. */
function markerIsAncestor(root: string, marker: string): boolean {
  const r = git(root, ["merge-base", "--is-ancestor", marker, "HEAD"]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  if (!git(root, ["rev-parse", "--verify", "-q", `${marker}^{commit}`]).ok) return false;
  throw new Error(`could not read the git history between ${marker.slice(0, 7)} and HEAD in ${root} (git exited ${r.code ?? "on a signal"}: ${r.err.split("\n")[0] || "no message"}); the record cannot be called current`);
}

export function readVersion(root: string): { version: string | null; file: Status["versionFile"] } {
  const pkg = join(root, "package.json");
  if (existsSync(pkg)) {
    const v = (JSON.parse(readFileSync(pkg, "utf8")) as { version?: unknown }).version;
    if (typeof v === "string") return { version: v, file: "package.json" };
  }
  const vf = join(root, "VERSION");
  if (existsSync(vf)) return { version: readFileSync(vf, "utf8").trim() || null, file: "VERSION" };
  return { version: null, file: null };
}

/**
 * The folder that owns the release record: the nearest folder from dir up to the repo root whose package.json has a
 * version, or that holds a VERSION file. A deployable inside a larger repo (a Worker under ~/.claude) keeps its own
 * CHANGELOG and version there instead of the whole repo's; with none on the way up, the repo root, as before.
 */
export function recordRoot(dir: string): string {
  const repo = repoRoot(dir);
  let d = realpathSync(resolve(dir));
  while (d === repo || d.startsWith(repo + "/")) {
    if (readVersion(d).version !== null) return d;
    if (d === repo) break;
    d = dirname(d);
  }
  return repo;
}

/**
 * The paths whose commits a record covers, relative to the repo root: everything for a repo-root record; for a
 * nested one, its package.json "releaseScope" (paths relative to the record folder, such as ".." for the code it
 * imports beside it), else the record folder alone.
 */
export function releaseScope(root: string, repo: string): string[] {
  if (root === repo) return [];
  let declared: unknown;
  try { declared = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { releaseScope?: unknown }).releaseScope; } catch { declared = undefined; }
  const list = Array.isArray(declared) && declared.length > 0 && declared.every((p) => typeof p === "string" && p.length > 0) ? (declared as string[]) : ["."];
  const paths = list.map((p) => {
    const rel = relative(repo, resolve(root, p));
    invariant(!rel.startsWith(".."), `releaseScope path ${p} in ${root}/package.json leaves the repo`);
    return rel;
  });
  // A path that is the repo root covers everything; `:(top).` would match nothing, and the record would see no commit.
  return paths.includes("") ? [] : paths;
}

export function status(dir: string): Status {
  const root = recordRoot(dir);
  const repo = repoRoot(dir);
  const clPath = join(root, "CHANGELOG.md");
  const marker = lastMarker(existsSync(clPath) ? readFileSync(clPath, "utf8") : null);
  const markerInHistory = marker ? markerIsAncestor(root, marker) : false;
  const { version, file } = readVersion(root);
  const pkgRel = relative(repo, join(root, "package.json"));
  const unrecorded = (marker && markerInHistory ? commitsSince(root, marker, releaseScope(root, repo), pkgRel) : []).filter((c) => !isRecordOnly(c));
  return { root, version, versionFile: file, marker, markerInHistory, unrecorded };
}

/**
 * Next version, always four-level: a first release is one feature step; caps add one feature step each; else a
 * patch. A legacy three-level M.F.P reads as M.0.F.P, so it converts on this bump. Never minor or major.
 */
export function nextVersion(current: string | null, caps: number, firstRelease: boolean): string {
  const v = parseVersion(current ?? "0.0.0.0");
  invariant(v, `version "${current}" is not Major.Minor.Feature.Patch (or legacy M.F.P); fix it by hand before a release record`);
  invariant(Number.isInteger(caps) && caps >= 0, `cap count must be a non-negative integer, got ${caps}`);
  if (firstRelease || caps > 0) return formatVersion({ ...v, feature: v.feature + Math.max(caps, 1), patch: 0 });
  return formatVersion({ ...v, patch: v.patch + 1 });
}

/** The CHANGELOG with a release section on top; everything that was there stays byte-identical below it. */
export function insertSection(changelog: string | null, section: string): string {
  if (changelog === null) return `# Changelog\n\n${section}`;
  const firstLine = changelog.indexOf("\n");
  if (changelog.startsWith("# ") && firstLine > 0) {
    const head = changelog.slice(0, firstLine + 1);
    const rest = changelog.slice(firstLine + 1).replace(/^\n+/, "");
    return `${head}\n${section}${rest}`;
  }
  return `${section}${changelog}`;
}

export function sectionFor(version: string, date: string, sha: string, notes: string, iscs: string[] = []): string {
  const isc = iscs.length ? `<!-- isc: ${iscs.join(", ")} -->\n` : "";
  return `## ${version} — ${date}\n<!-- release: ${sha} -->\n${isc}\n${notes.trim()}\n\n`;
}

/** Deeds caps whose commit is one of `shas`, or null when Deeds could not run. */
function countCaps(root: string, shas: string[], oldestIso: string): number | null {
  const days = Math.max(1, Math.ceil((Date.now() - Date.parse(oldestIso)) / 86_400_000) + 1);
  const r = spawnSync("deeds", ["analyze", root, "--since", `${days}d`, "--json"], { encoding: "utf8", timeout: 300_000, maxBuffer: 1 << 26 });
  if (r.status !== 0) return null;
  try {
    const caps = (JSON.parse(r.stdout) as { data?: { caps?: { sha?: string }[] } }).data?.caps ?? [];
    return caps.filter((c) => c.sha && shas.some((s) => s.startsWith(c.sha!))).length;
  } catch {
    return null;
  }
}

/** A package.json's text with its version field set, every other byte unchanged. */
function withPkgVersion(text: string, version: string): string {
  const next = text.replace(/("version"\s*:\s*")[^"]*(")/, (_m, a, b) => `${a}${version}${b}`);
  invariant(next !== text || text.includes(`"version": "${version}"`), "package.json version field not rewritten");
  return next;
}

function writeVersion(root: string, file: Status["versionFile"], version: string): string {
  invariant(isFourLevel(version), `refusing to write a version that is not four-level: ${version}`);
  if (file === "package.json") {
    const p = join(root, "package.json");
    writeFileSync(p, withPkgVersion(readFileSync(p, "utf8"), version));
    return "package.json";
  }
  writeFileSync(join(root, "VERSION"), `${version}\n`);
  return "VERSION";
}

/** A file as HEAD has it, bytes exact, or null when HEAD has no such file. Paths are relative to root. */
function headText(root: string, path: string): string | null {
  const r = spawnSync("git", ["show", `HEAD:./${path}`], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
}

/** Stages text as path's index entry without touching the working tree. */
function stageText(root: string, path: string, text: string): void {
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, encoding: "utf8", input: text });
  invariant(blob.status === 0, `git hash-object failed for ${path}: ${blob.stderr}`);
  // --cacheinfo reads its path from the top of the repo, not from root, so a nested record folder needs its prefix.
  const prefix = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const upd = spawnSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${prefix}${path}`], { cwd: root, encoding: "utf8" });
  invariant(upd.status === 0, `git update-index failed for ${path}: ${upd.stderr}`);
}

function localDate(): string {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

export function prepare(dir: string, notes: string, opts: { caps?: number; commit?: boolean; iscs?: string[] } = {}): { version: string; files: string[]; capsUsed: number | null; note?: string } {
  invariant(notes.trim().length >= 10, "--notes must say what shipped, in plain words");
  const s = status(dir);
  const firstRelease = !s.marker || !s.markerInHistory;
  if (!firstRelease && s.unrecorded.length) {
    const problem = isaProblem(s.root, s.marker, opts.iscs ?? []);
    if (problem) throw new Error(problem);
  }
  const head = git(s.root, ["rev-parse", "HEAD"]).out;
  invariant(/^[0-9a-f]{40}$/.test(head), "could not read HEAD");
  let caps = opts.caps ?? null;
  let note: string | undefined;
  if (caps === null && !firstRelease && s.unrecorded.length) {
    const oldest = git(s.root, ["log", "-1", "--format=%cI", s.unrecorded.at(-1)!.sha]).out;
    caps = countCaps(s.root, s.unrecorded.map((c) => c.sha), oldest);
    if (caps === null) { caps = 0; note = "Deeds could not run, so this is a patch bump; rerun with --caps N if features shipped."; }
  }
  const version = nextVersion(s.version, caps ?? 0, firstRelease);
  const clPath = join(s.root, "CHANGELOG.md");
  const before = existsSync(clPath) ? readFileSync(clPath, "utf8") : null;
  const section = sectionFor(version, localDate(), head, notes, opts.iscs ?? []);
  const after = insertSection(before, section);
  invariant(before === null || after.endsWith(before.replace(/^# [^\n]*\n\n*/, "")), "earlier CHANGELOG content would change");
  writeFileSync(clPath, after);
  const files = ["CHANGELOG.md", writeVersion(s.root, s.versionFile, version)];
  if (opts.commit !== false) {
    // The commit carries HEAD's copy of each file with only this release's edit, so an edit someone left
    // uncommitted in package.json or CHANGELOG.md stays in the working tree and out of the release (say, a dependency
    // bump another session left in package.json, which would otherwise ride into the next releases). commitOwn
    // --staged runs the hooks and leaves every other staged entry where it was.
    for (const f of files) {
      const base = headText(s.root, f);
      const text = f === "CHANGELOG.md" ? insertSection(base, section) : f === "package.json" && base !== null ? withPkgVersion(base, version) : f === "VERSION" ? `${version}\n` : readFileSync(join(s.root, f), "utf8");
      stageText(s.root, f, text);
    }
    const c = commitOwn(files, [`release: v${version}`], s.root, { staged: true });
    invariant(c.ok, `release commit failed: ${c.error}`);
  }
  // The same release, in Replay (ISC-111).
  const commit = opts.commit !== false ? git(s.root, ["rev-parse", "HEAD"]).out : head;
  recordAppRow(releaseRow({ app: appNameFor(s.root).app, from: s.version, to: version, caps, notes, commit, repo: s.root }));
  return { version, files, capsUsed: caps, note };
}

function prepareHint(root: string): string {
  return `bun ${join(import.meta.dir, "ReleaseRecord.ts")} prepare ${JSON.stringify(root)} --notes "<what shipped, in plain words>" --isc "<the criteria it ships, when the repo has an ISA>"`;
}

/** The check Airlock runs before a deploy: null when the record covers HEAD, else why not. */
export function checkProblem(s: Status): string | null {
  if (!s.marker) return `no release record in ${s.root}/CHANGELOG.md yet. Write the first one:\n  ${prepareHint(s.root)}`;
  if (!s.markerInHistory) return `the last release marker ${s.marker.slice(0, 7)} is not in this branch's history. Write a fresh record:\n  ${prepareHint(s.root)}`;
  if (!s.unrecorded.length) return null;
  const list = s.unrecorded.slice(0, 12).map((c) => `  ${c.sha.slice(0, 7)} ${c.subject}`).join("\n");
  const more = s.unrecorded.length > 12 ? `\n  …and ${s.unrecorded.length - 12} more` : "";
  return `${s.unrecorded.length} shipping commit(s) past v${s.version ?? "?"} are not in the release record:\n${list}${more}\nRecord them (bumps the version and adds the CHANGELOG entry):\n  ${prepareHint(s.root)}`;
}

/**
 * The full pre-deploy check: the record covers HEAD, and the newest release's range (the marker before it ..HEAD)
 * kept the ISA in sync with the code, so a hand-written CHANGELOG entry cannot ship an out-of-sync ISA.
 */
export function checkAll(dir: string): string | null {
  const s = status(dir);
  const recordProblem = checkProblem(s);
  if (recordProblem) return recordProblem;
  const clPath = join(s.root, "CHANGELOG.md");
  const changelog = existsSync(clPath) ? readFileSync(clPath, "utf8") : null;
  const previous = allMarkers(changelog)[1] ?? null;
  // A section dated before the rule began was written under the old contract; one dated after (or undated) is held to it.
  const date = newestSectionDate(changelog);
  if (date !== null && date < CODE_SYNC_SINCE) return null;
  return previous && markerIsAncestor(s.root, previous) ? isaProblem(s.root, previous, newestIscs(changelog)) : null;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const dir = rest.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--notes", "--caps", "--isc"].includes(rest[i - 1]!))) ?? process.cwd();
  try {
    if (cmd === "status") {
      const s = status(dir);
      if (rest.includes("--json")) console.log(JSON.stringify(s, null, 1));
      else console.log(`${s.root}\n  version ${s.version ?? "(none)"} in ${s.versionFile ?? "(nowhere yet)"}\n  last release ${s.marker ? s.marker.slice(0, 7) : "(none)"}\n  unrecorded shipping commits ${s.unrecorded.length}`);
    } else if (cmd === "check") {
      const problem = checkAll(dir);
      if (problem) { console.error(`release record: ${problem}`); process.exit(1); }
      console.log("release record: ok");
    } else if (cmd === "prepare") {
      const notes = flag("--notes");
      if (!notes) { console.error("prepare needs --notes \"<what shipped, in plain words>\""); process.exit(2); }
      const caps = flag("--caps");
      const r = prepare(dir, notes, { caps: caps === undefined ? undefined : Number(caps), commit: !rest.includes("--no-commit"), iscs: parseIscs(flag("--isc") ?? "") });
      console.log(`release record: v${r.version} written to ${r.files.join(", ")}${r.capsUsed !== null ? ` (${r.capsUsed} cap${r.capsUsed === 1 ? "" : "s"})` : ""}`);
      if (r.note) console.error(`release record: ${r.note}`);
    } else {
      console.error("usage: ReleaseRecord.ts status|check|prepare [dir] [--notes \"…\"] [--isc \"ISC-1,ISC-2\"] [--caps N] [--no-commit] [--json]");
      process.exit(2);
    }
  } catch (e) {
    console.error(`release record: ${(e as Error).message}`);
    process.exit(2);
  }
}
