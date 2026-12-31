#!/usr/bin/env bun
/**
 * @version 1.0.4.4
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * WorkSweep.ts — Periodic sweep that catches what event-driven hooks miss.
 *
 * Triggered every 60 minutes by ~/Library/LaunchAgents/com.lifeos.worksweep.plist on macOS, or by the
 * com.lifeos.worksweep systemd --user timer on Linux; InstallWorkSweep.ts installs either (public issue #2725, @drpaulobernardy).
 * Also runnable on-demand:
 *
 *   bun ~/.claude/LIFEOS/TOOLS/WorkSweep.ts            # apply
 *   bun ~/.claude/LIFEOS/TOOLS/WorkSweep.ts --dry-run  # show diff only
 *   bun ~/.claude/LIFEOS/TOOLS/WorkSweep.ts --since 48h  # widen the scan window
 *
 * The board tracks unfinished work. The sweep does the following:
 *   1. Scans MEMORY/WORK/*\/ISA.md for sessions modified in the last 24h
 *   2. For each session with no github_issue: writeback AND no existing repo
 *      issue matching the slug, opens a labeled issue if the session meets
 *      the meaningful-work threshold — and CLOSES it immediately when the
 *      session is complete (a searchable record, zero board weight)
 *      An ISA that already has a github_issue is reconciled: when its session has
 *      since completed and the issue is still open, the issue is closed as a record
 *      with the same comment (public issue #2586, @udeepji)
 *   3. Adds `stale` label to issues whose ISA hasn't moved in 7d
 *   4. Writes MEMORY/STATE/work-digest.md — top priorities, overdue reminders,
 *      plus recurring status (goals without open work, stale projects and
 *      BLE cadence). Pulse and the digest show that status without adding
 *      [Goal], [Project-Check] or [BLE] issues to the board (those issue generators were retired).
 *   5. Calls RegenerateTasklist with --commit-push as the final step (skipped when a lookup failed)
 *   6. Appends one JSON line to MEMORY/OBSERVABILITY/worksweep.jsonl
 *
 * Exit: 0 when every step ran; 2 when a dedup lookup (open-issue list or slug search) failed, in
 * which case no issue is created for the affected sessions, because a failed lookup is not proof
 * the issue is absent; 1 when a gh write failed (issue create, label, close): each one prints the
 * first line of gh's stderr, counts into write_failures and the run continues, but the exit code
 * is non-zero so the scheduled run is not reported green (public issue #2413, @pybe); 2 outranks 1.
 * A fatal error also exits 1.
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, appendFileSync } from "fs";
import { getDAName } from "../../hooks/lib/identity"
import { focusLine, readGraph } from "./TelosLinks";

import { isAbsolute, join } from "path";
import { loadWorkConfig } from "../../hooks/lib/work-config";
import { phaseHasWorkStarted, phaseBracket } from "./ascent";
import { redactIssuePayload, redactWorkContent } from "./lib/WorkRedact";
import { invariant } from "./Invariant";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { getClaudeDir, getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { resolveCarrierId } from "./models";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


declare const Bun: { spawn: (cmd: string[], opts?: any) => any };

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const WORK_DIR = join(LIFEOS_DIR, "MEMORY", "WORK");
const OBS_DIR = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY");
const OBS_LOG = join(OBS_DIR, "worksweep.jsonl");
const PROJECTS_MD = join(LIFEOS_DIR, "USER", "PROJECTS.md");
const PRINCIPAL_TELOS = join(LIFEOS_DIR, "USER", "TELOS", "PRINCIPAL_TELOS.md");
const STATE_DIR = join(LIFEOS_DIR, "MEMORY", "STATE");
const BLE_AUDIT_STATE = join(STATE_DIR, "ble-last-audit.json");
// Institutionalized subtraction: the system accretes scaffolding faster than it prunes,
// so a BLE pass fires on a cadence instead of depending on someone remembering. Tune here.
const BLE_CADENCE_DAYS = 30;
// The second trigger: a carrier change. Rules that correct one model generation
// can make the next one overcorrect, so the pass is due when the model changes,
// whatever the calendar says. Any change in the resolved carrier id counts, point releases
// included — the false-alarm cost is one reminder line.
const SETTINGS_JSON = join(getClaudeDir(), "settings.json");

interface ISAFm {
  task: string;
  slug: string;
  effort: string;
  phase: string;
  mode: string;
  started: string;
  updated: string;
  project?: string;
  principal_stated_goal?: string;
  github_issue?: number;
  milestone?: string;
  milestone_progress?: string;
}

interface SweepStats {
  ts: string;
  sessions_scanned: number;
  issues_created: number;
  issues_updated: number;
  /** Open issues closed as a record because their session completed after the issue was created (public issue #2586, @udeepji). */
  issues_reconciled: number;
  issues_stale_labeled: number;
  project_checks_created: number;
  goal_issues_created: number;
  ble_reminder_created: number;
  /** Dedup lookups that could not answer; any makes the run exit 2. */
  lookup_failures: number;
  /** gh writes (issue create, label, close) that failed; any makes the run exit 1 (public issue #2413, @pybe). */
  write_failures: number;
  duration_ms: number;
  errors: string[];
}

function parseFrontmatter(content: string): ISAFm | null {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return null;
  const fm: Record<string, string | number> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) {
      const v = kv[2].replace(/^["']|["']$/g, "");
      fm[kv[1]] = /^\d+$/.test(v) ? parseInt(v, 10) : v;
    }
  }
  return fm as unknown as ISAFm;
}

function listSessionDirs(): string[] {
  if (!existsSync(WORK_DIR)) return [];
  return readdirSync(WORK_DIR)
    .map((n) => join(WORK_DIR, n))
    // existsSync first: a symlink whose target is gone makes statSync throw and killed the whole sweep (ACH-0366).
    .filter((p) => existsSync(p) && statSync(p).isDirectory() && existsSync(join(p, "ISA.md")));
}

const WORKER_SESSIONS_FILE = join(LIFEOS_DIR, "MEMORY", "STATE", "work-dispatch", "worker-sessions.jsonl");
const WORK_REGISTRY_FILE = join(LIFEOS_DIR, "MEMORY", "STATE", "work.json");

/** Session ids the Work dispatcher started (written by LIFEOS/WORK/Worker.ts). Their work is already a board card (Work ISA ISC-54). */
export function workerSessionIds(file: string = WORKER_SESSIONS_FILE): Set<string> {
  const ids = new Set<string>();
  try {
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      try { const s = JSON.parse(line)?.session; if (typeof s === "string" && s) ids.add(s); } catch { /* skip a torn line */ }
    }
  } catch { /* no file: no worker sessions */ }
  return ids;
}

/** True when the work registry ties this ISA's slug to a session the dispatcher started. */
export function isWorkerSessionSlug(slug: string, workerIds: Set<string> = workerSessionIds(), registryFile: string = WORK_REGISTRY_FILE): boolean {
  if (workerIds.size === 0) return false;
  try {
    const uuid = JSON.parse(readFileSync(registryFile, "utf-8"))?.sessions?.[slug]?.sessionUUID;
    return typeof uuid === "string" && workerIds.has(uuid);
  } catch { return false; }
}

function isMeaningfulWork(fm: ISAFm, isaPath: string): boolean {
  // Skip empty/abandoned scaffolds — no progress, no phase advance.
  // ALGORITHM sessions: the run must have left articulation. Resolved through
  // ascent.ts, never a local phase list — the list that was here held the
  // RETIRED 8-station vocabulary, so a modern `climbing` run counted as an
  // abandoned scaffold and never got an issue (2026-07-30 phase-lane sweep).
  if (fm.mode !== "native") {
    return phaseHasWorkStarted(fm.phase);
  }
  // NATIVE sessions: require ≥2 artifacts beyond ISA.md in the dir (signals real work,
  // not a placeholder native row with only the scaffold).
  try {
    const dir = isaPath.replace(/\/ISA\.md$/, "");
    const contents = readdirSync(dir).filter((n) => n !== "ISA.md" && !n.startsWith("."));
    return contents.length >= 2;
  } catch {
    return false;
  }
}

function taskOrSlug(fm: ISAFm): string {
  // Fallback when older ISAs don't have a task field — use slug as readable approximation.
  if (fm.task && fm.task !== "undefined") return fm.task;
  return fm.slug.replace(/^\d+-?\d*_?/, "").replace(/-/g, " ");
}

/** A gh lookup that could not answer. Distinct from "nothing found": callers must not treat it as absence. */
export class LookupFailed extends Error {
  constructor(message: string) { super(message); this.name = "LookupFailed"; }
}

/** stdout of a gh call parsed as a JSON array, or LookupFailed (non-zero exit, empty, unparseable, not an array). */
async function ghJsonArray(args: string[], what: string, timeout: number): Promise<unknown[]> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) throw new LookupFailed(`${what}: gh exited ${exit}${err.trim() ? ` (${err.trim().split("\n", 1)[0]})` : ""}`);
  if (!out.trim()) throw new LookupFailed(`${what}: gh returned empty output`);
  let v: unknown;
  try { v = JSON.parse(out); } catch { throw new LookupFailed(`${what}: gh returned unparseable output`); }
  if (!Array.isArray(v) || !v.every((x) => x !== null && typeof x === "object")) throw new LookupFailed(`${what}: gh returned JSON that is not an array`);
  return v;
}

/** True only for an issue record carrying the fields asked for: a positive integer number and string url and title. */
function isIssueRecord(i: unknown): i is { number: number; url: string; title: string } {
  if (i === null || typeof i !== "object" || Array.isArray(i)) return false;
  const o = i as Record<string, unknown>;
  return Number.isInteger(o.number) && (o.number as number) > 0 && typeof o.url === "string" && o.url.length > 0 && typeof o.title === "string";
}

function issueSlugMarker(slug: string): string {
  const marker = `[slug:${slug}]`;
  if (redactWorkContent(marker).total === 0) return marker;
  // One stable marker per session, even when several slugs redact to the same text.
  return `[slug:sha256-${createHash("sha256").update(marker).digest("hex")}]`;
}

/**
 * The issue (any state) whose title carries the session marker, null when none does. Throws LookupFailed when gh cannot
 * answer, including when any entry lacks its number, url or title: an entry we cannot read may be the very match,
 * so skipping it would read as "no issue yet" and create a duplicate.
 */
export async function ghIssueSearchSlug(repo: string, slug: string): Promise<{ number: number; url: string } | null> {
  const marker = issueSlugMarker(slug);
  const items = await ghJsonArray(
    ["gh", "issue", "list", "--repo", repo, "--state", "all", "--search", marker, "--limit", "3", "--json", "number,url,title"],
    `slug search ${slug}`, 8000,
  );
  if (!items.every(isIssueRecord)) throw new LookupFailed(`slug search ${slug}: an entry has no integer number, url or title`);
  const hit = items.find((i) => i.title.includes(marker));
  return hit ? { number: hit.number, url: hit.url } : null;
}

async function ghLabelsExisting(repo: string): Promise<Set<string>> {
  const proc = Bun.spawn(
    ["gh", "label", "list", "--repo", repo, "--limit", "500", "--json", "name"],
    { stdout: "pipe", stderr: "pipe", timeout: 8000 },
  );
  const out = await new Response(proc.stdout).text();
  const exit = await proc.exited;
  if (exit !== 0) return new Set();
  try {
    const arr = JSON.parse(out) as Array<{ name: string }>;
    return new Set(arr.map((l) => l.name.toLowerCase()));
  } catch {
    return new Set();
  }
}

function filterLabels(labels: string[], existing: Set<string>): string[] {
  if (existing.size === 0) return labels;
  return labels.filter((l) => existing.has(l.toLowerCase()));
}

/** Exit code for a finished run: 2 when a dedup lookup failed, else 1 when a gh write failed, else 0 (public issue #2413, @pybe). */
export function sweepExitCode(stats: Pick<SweepStats, "lookup_failures" | "write_failures">): 0 | 1 | 2 {
  if (stats.lookup_failures > 0) return 2;
  if (stats.write_failures > 0) return 1;
  return 0;
}

/** Record a failed gh write: count it, print the first line of gh's stderr, keep going (public issue #2413, @pybe). */
export function writeFailed(stats: Pick<SweepStats, "write_failures" | "errors">, what: string, stderr: string): void {
  const first = stderr.trim().split("\n", 1)[0];
  const msg = first ? `${what}: ${first}` : what;
  console.error(`[WorkSweep] write failed — ${msg}`);
  stats.errors.push(msg);
  stats.write_failures++;
}

async function ghCreateIssue(repo: string, rawTitle: string, rawBody: string, labels: string[], stats: SweepStats): Promise<{ number: number; url: string } | null> {
  // Boundary chokepoint: session frontmatter (principal_stated_goal, task text)
  // is free text — PII is stripped here so every sweep is covered at once
  // (public issue #1825, @PaulWaldo).
  const { title, body, total } = redactIssuePayload(rawTitle, rawBody);
  if (total > 0) console.error(`[WorkSweep] redacted ${total} PII match(es) before issue create`);
  const args = ["gh", "issue", "create", "--repo", repo, "--title", title, "--body", body, ...labels.flatMap((l) => ["--label", l])];
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: 10000 });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exit = await proc.exited;
  if (exit !== 0) { writeFailed(stats, "issue create", err || `gh exited ${exit}`); return null; }
  const m = out.trim().match(/\/issues\/(\d+)$/);
  if (!m) { writeFailed(stats, "issue create", `gh exited 0 but printed no issue URL: ${out.trim().slice(0, 120)}`); return null; }
  return { number: parseInt(m[1], 10), url: out.trim() };
}

/**
 * Frontmatter with `github_issue` / `github_issue_url` set (any prior pair
 * replaced), or null when the content has no frontmatter block. Pure — the
 * writer below owns the disk. Same shape as the maintainer-side work-sync hook's writer,
 * duplicated rather than imported because TOOLS never depends on hooks/.
 */
export function withIssueFrontmatter(isaContent: string, issueNumber: number, issueUrl: string): string | null {
  const fmMatch = isaContent.match(/^(---\n)([\s\S]*?)(\n---)/);
  if (!fmMatch) return null;
  const header = fmMatch[2]
    .split("\n")
    .filter((l) => !/^github_issue(_url)?:/.test(l))
    .join("\n")
    .trimEnd();
  return isaContent.replace(/^---\n[\s\S]*?\n---/, `---\n${header}\ngithub_issue: ${issueNumber}\ngithub_issue_url: ${issueUrl}\n---`);
}

/**
 * Record the created issue in the ISA so the `fm.github_issue` skip above
 * dedupes on every install — the sweep created issues but never wrote the key
 * back, and the only writer was a hook the release excludes, so a second sweep
 * on any public install re-created the same issue (public issue #1936, @pybe).
 */
export function writeIssueBackToISA(isaPath: string, issueNumber: number, issueUrl: string): void {
  invariant(Number.isInteger(issueNumber) && issueNumber > 0, `issue number must be a positive integer, got ${issueNumber}`);
  invariant(/^https:\/\//.test(issueUrl), `issue url must be https, got ${issueUrl}`);
  // Re-read the ISA after the gh round trip so write-back preserves edits made while gh was running.
  if (!existsSync(isaPath)) {
    console.error(`[WorkSweep] ${isaPath}: gone before write-back — github_issue not written`);
    return;
  }
  const updated = withIssueFrontmatter(readFileSync(isaPath, "utf-8"), issueNumber, issueUrl);
  if (updated === null) {
    console.error(`[WorkSweep] ${isaPath}: no frontmatter block — github_issue not written back`);
    return;
  }
  writeFileSync(isaPath, updated);
}

async function ghAddLabel(repo: string, issueNumber: number, label: string, stats: SweepStats): Promise<boolean> {
  const proc = Bun.spawn(
    ["gh", "issue", "edit", String(issueNumber), "--repo", repo, "--add-label", label],
    { stdout: "ignore", stderr: "pipe", timeout: 8000 },
  );
  const [err, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) { writeFailed(stats, `label #${issueNumber} ${label}`, err || `gh exited ${exit}`); return false; }
  return true;
}

/** Every open issue. Throws LookupFailed when gh cannot answer; an empty repo is [], never a failure. */
export async function ghListOpenIssues(repo: string): Promise<Array<{ number: number; title: string; labels: string[]; updatedAt: string }>> {
  const arr = await ghJsonArray(
    ["gh", "issue", "list", "--repo", repo, "--state", "open", "--limit", "500", "--json", "number,title,labels,updatedAt"],
    "open-issue list", 10000,
  ) as Array<{ number: number; title: string; labels?: Array<{ name: string }>; updatedAt: string }>;
  if (!arr.every((i) => typeof i.title === "string" && Number.isInteger(i.number))) throw new LookupFailed("open-issue list: an entry has no title or number");
  return arr.map((i) => ({ number: i.number, title: i.title, labels: (i.labels ?? []).map((l) => l.name), updatedAt: i.updatedAt }));
}

// Classify a session's work into a canonical Type:* label from its task text.
// Replaces the old hardcoded Type:queue so swept items say what they actually
// are (research / feature / problem / project / decision), making the work list
// filterable instead of a pile of undifferentiated "captured idea" rows. Order is
// most-specific-first; genuinely ambiguous text falls back to Type:queue.
// Canonical Type set lives in USER/WORK/labels.yml.
export function classifyType(text: string): string {
  const t = (text || "").toLowerCase();
  const has = (...kw: string[]) => kw.some((k) => t.includes(k));
  // Structural prefixes win — WorkSweep's own sub-sweeps mint these and the type
  // is unambiguous from the marker (a TELOS goal is a multi-month project; a
  // stalled-project nudge is friction to resolve).
  if (t.includes("[goal:") || t.startsWith("[goal]")) return "Type:project";
  if (t.includes("[project-check]")) return "Type:decision"; // "is this paused/done?" — a status decision
  if (has("fix ", "fixed", "broken", "bug", "regression", "troubleshoot", "debug", "repair", "outage", "failing", "wedge", "secure", "harden", "patch", "permanently fix", "stalled")) return "Type:problem";
  if (has("research", "investigate", "analyze", "analysis", "audit", "explore", "figure out", "deep dive", "deep research", "understand", "evaluate", "comparison", "explain", "mine ", "recommend", "assess", "review", "study", "feasibility", "options")) return "Type:research";
  if (has("decide", "decision", "should i", "choose", "pick between", "keep-or-delete", "keep or delete")) return "Type:decision";
  if (has("platform", "multi-week", "major application", "new major", "pipeline", "subsystem", "migrate", "migration", "end-to-end", "convert", "scale ", "rollout", "rework", "release ")) return "Type:project";
  if (has("build", "implement", "ship", "create", "add ", "upgrade", "redesign", "rewrite", "wire", "make ", "design", "generate", "integrate", "refactor", "deploy", "fix-up", "set up", "stand up", "lock ", "get ", "operational", "show ", "propagate", "draft", "statusline", "roster", "webhook", "csv", "enable", "support", "example section", "clean up", "unify", "extract", "replace", "dedupe", "install", "skill")) return "Type:feature";
  return "Type:queue"; // genuinely uncategorizable → stays a triage item
}

async function ghCloseIssue(repo: string, issueNumber: number, comment: string, stats: SweepStats): Promise<boolean> {
  const proc = Bun.spawn(
    ["gh", "issue", "close", String(issueNumber), "--repo", repo, "--comment", comment],
    { stdout: "ignore", stderr: "pipe", timeout: 10000 },
  );
  const [err, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) { writeFailed(stats, `close #${issueNumber}`, err || `gh exited ${exit}`); return false; }
  return true;
}

/** The comment a completed session's issue is closed with, at creation and on reconcile. */
export const RECORD_CLOSE_COMMENT = "Session complete — captured as record. See the session ISA for its history. This closed issue does not appear in the active work queue.";

export function isSessionComplete(fm: Pick<ISAFm, "phase" | "milestone_progress">): boolean {
  const m = String(fm.milestone_progress ?? "").match(/^(\d+)\/(\d+)$/);
  const msDone = !!m && m[1] === m[2] && Number(m[2]) > 0;
  return phaseBracket(fm.phase) === "cairn" || msDone;
}

/**
 * The issue number to close for an ISA that already has one: its session is complete and that issue is still in the
 * open list. An issue that is already closed (absent from the open list) is left alone.
 */
export function issueToReconcile(fm: Pick<ISAFm, "github_issue" | "phase" | "milestone_progress">, openIssues: Array<{ number: number }>): number | null {
  const n = Number(fm.github_issue);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (!isSessionComplete(fm)) return null;
  return openIssues.some((i) => i.number === n) ? n : null;
}

async function sweepSessions(
  repo: string,
  sinceMs: number,
  existingLabels: Set<string>,
  projectProperty: (p: string | undefined) => string,
  dryRun: boolean,
  maxCreate: number,
  stats: SweepStats,
  openIssues: Array<{ number: number; title: string }>,
): Promise<void> {
  const cutoff = Date.now() - sinceMs;
  const dirs = listSessionDirs();
  const workerIds = workerSessionIds();
  for (const dir of dirs) {
    const isaPath = join(dir, "ISA.md");
    const mtime = statSync(isaPath).mtimeMs;
    if (mtime < cutoff) continue;
    stats.sessions_scanned++;

    const content = readFileSync(isaPath, "utf-8");
    const fm = parseFrontmatter(content);
    if (!fm || !fm.slug) continue;
    if (isWorkerSessionSlug(fm.slug, workerIds)) continue; // a dispatcher-started session is its card, never a capture issue
    if (fm.github_issue) {
      // Already synced. A session first captured mid-run is created Status:in-progress and would stay open forever
      // after its ISA completes, so close it now as the record it has become.
      const open = issueToReconcile(fm, openIssues);
      if (open !== null) {
        if (dryRun) {
          console.log(`~ would close #${open} (session ${fm.slug} complete) as record`);
          stats.issues_reconciled++;
        } else if (await ghCloseIssue(repo, open, RECORD_CLOSE_COMMENT, stats)) {
          console.log(`~ closed #${open} (session ${fm.slug} complete) as record`);
          stats.issues_reconciled++;
        }
      }
      continue;
    }

    if (!isMeaningfulWork(fm, isaPath)) continue;
    const marker = issueSlugMarker(fm.slug);
    // Dedup layer 1: REST issue list, no search-index lag. A duplicate pair
    // once came from gh search not yet indexing a just-created issue.
    if (openIssues.some((i) => i.title.includes(marker))) continue;
    // Dedup layer 2: gh search across all states (catches closed records). A search that could
    // not answer is not "absent": skip this session rather than risk a duplicate issue.
    let existing: { number: number; url: string } | null;
    try {
      existing = await ghIssueSearchSlug(repo, fm.slug);
    } catch (e) {
      if (!(e instanceof LookupFailed)) throw e;
      console.error(`[WorkSweep] ${e.message} — not creating an issue for ${fm.slug}`);
      stats.errors.push(e.message);
      stats.lookup_failures++;
      continue;
    }
    if (existing) continue;

    const isNative = fm.mode === "native";
    // Board-truth: a completed session arrives as a closed record (Status:done,
    // closed on create); an in-flight one is genuinely being worked, never "queued".
    const isComplete = isSessionComplete(fm);
    const titlePrefix = isNative ? "[Native]" : "[Sweep]";
    const title = `${titlePrefix} ${taskOrSlug(fm)} ${marker}`;
    const labels = filterLabels([
      "pai-sync",
      isNative ? "auto-native" : "auto-sweep",
      classifyType(taskOrSlug(fm)),
      isComplete ? "Status:done" : "Status:in-progress",
      projectProperty(fm.project),
      "Priority:P3",
      `Agent:${getDAName()}`,
    ], existingLabels);
    const goalLine = fm.principal_stated_goal ? `\n> 🎯 **Principal stated goal:** ${fm.principal_stated_goal}\n` : "";
    const body = [
      `## 🧹 Captured by WorkSweep`,
      goalLine,
      `| Field | Value |`,
      `|-------|-------|`,
      `| **Task** | ${taskOrSlug(fm)} |`,
      `| **Effort** | ${fm.effort} |`,
      `| **Mode** | ${fm.mode} |`,
      `| **Phase** | ${fm.phase} |`,
      `| **Project** | ${fm.project ?? "—"} |`,
      `| **Slug** | \`${fm.slug}\` |`,
      `| **ISA** | \`${isaPath.replace(HOME, "~")}\` |`,
      `| **Updated** | ${fm.updated} |`,
      "",
      `---`,
      `*Auto-captured by LifeOS WorkSweep (${titlePrefix === "[Native]" ? "NATIVE-mode session with artifacts" : "untracked Algorithm session"})*`,
    ].filter(Boolean).join("\n");

    if (stats.issues_created >= maxCreate) {
      console.error(`[WorkSweep] hit --max-create ${maxCreate}, stopping session sweep`);
      stats.errors.push(`max-create cap hit at ${maxCreate}`);
      break;
    }
    if (dryRun) {
      console.log(`+ would create ${titlePrefix} ${taskOrSlug(fm)} (${fm.slug}) labels=${labels.join(",")}${isComplete ? " → close as record" : ""}`);
      stats.issues_created++;
      continue;
    }
    const created = await ghCreateIssue(repo, title, body, labels, stats);
    if (created) {
      stats.issues_created++;
      writeIssueBackToISA(isaPath, created.number, created.url); // public issue #1936, @pybe
      if (isComplete) {
        await ghCloseIssue(repo, created.number, RECORD_CLOSE_COMMENT, stats);
        console.log(`+ created #${created.number} ${title} (closed as record)`);
      } else {
        console.log(`+ created #${created.number} ${title}`);
      }
    } else {
      stats.errors.push(`create failed: ${fm.slug}`); // the cause and the count come from ghCreateIssue's writeFailed
    }
  }
}

async function sweepStaleIssues(
  repo: string,
  openIssues: Array<{ number: number; title: string; labels: string[]; updatedAt: string }>,
  dryRun: boolean,
  stats: SweepStats,
): Promise<void> {
  const sevenDaysAgo = Date.now() - 7 * 24 * 3600 * 1000;
  for (const issue of openIssues) {
    if (issue.labels.includes("stale")) continue;
    const inProgress = issue.labels.some((l) => /^Status:in-progress$/i.test(l) || /^in-progress$/i.test(l));
    if (!inProgress) continue;
    if (Date.parse(issue.updatedAt) > sevenDaysAgo) continue;
    if (dryRun) {
      console.log(`~ would label #${issue.number} stale (in-progress >7d)`);
      stats.issues_stale_labeled++;
      continue;
    }
    if (await ghAddLabel(repo, issue.number, "stale", stats)) {
      console.log(`~ labeled #${issue.number} stale`);
      stats.issues_stale_labeled++;
    }
  }
}

interface ProjectRow { name: string; pathLocal: string; }

function parseProjectsMd(): ProjectRow[] {
  if (!existsSync(PROJECTS_MD)) return [];
  const content = readFileSync(PROJECTS_MD, "utf-8");
  const rows: ProjectRow[] = [];
  // Match: | **Name** | `path` | ...
  const re = /^\|\s*\*\*([^*]+)\*\*[^|]*\|\s*`([^`]+)`/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const name = m[1].trim().replace(/[🎯🚨_]/g, "").trim();
    const pathStr = m[2].trim().replace(/^~/, HOME);
    rows.push({ name, pathLocal: pathStr });
  }
  return rows;
}

async function lastCommitAgeDays(repoPath: string): Promise<number | null> {
  if (!existsSync(join(repoPath, ".git"))) return null;
  const proc = Bun.spawn(
    ["git", "-C", repoPath, "log", "-1", "--format=%ct"],
    { stdout: "pipe", stderr: "ignore", timeout: 5000 },
  );
  const out = await new Response(proc.stdout).text();
  const exit = await proc.exited;
  if (exit !== 0) return null;
  const ts = parseInt(out.trim(), 10);
  if (!ts) return null;
  return Math.round((Date.now() / 1000 - ts) / 86400);
}


interface TelosGoal { id: string; text: string; }

function parseActiveGoals(): TelosGoal[] {
  if (!existsSync(PRINCIPAL_TELOS)) return [];
  return parseActiveGoalsFrom(readFileSync(PRINCIPAL_TELOS, "utf-8"));
}

/** Pure half of parseActiveGoals — exported for the section-anchor test. */
export function parseActiveGoalsFrom(content: string): TelosGoal[] {
  // Find "## Active Goals" section, extract "- **GN**: text"
  // `$` without /m = end of input. The old `\Z` is a Python/PCRE anchor that JS
  // reads as a literal "Z", so a goals section that was the LAST section of the
  // file never matched (public issue #1919 item 13, @dissembler21-png).
  const sectionM = content.match(/## Active Goals[\s\S]*?(?=\n## |$)/);
  if (!sectionM) return [];
  const out: TelosGoal[] = [];
  const re = /^- \*\*(G\d+)\*\*:\s*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sectionM[0])) !== null) {
    // Per-goal opt-out: a goal line carrying `(nosync)` or `<!-- nosync -->` is
    // one the principal tracks outside the work system, so the sweep must not
    // report on it (public issue #1825, @PaulWaldo).
    if (/\(nosync\)|<!--\s*nosync\s*-->/i.test(m[2])) continue;
    out.push({ id: m[1], text: m[2].trim() });
  }
  return out;
}


/**
 * ble-last-audit.json tracks the carrier. Its manual date is one input to passEvidence, which also reads the
 * records an agent-text audit leaves (the weekly ble-sweep report, the /ctx and /di report), so a pass that skips the
 * manual stamp still counts. Run ISA 20261210-ble-sweep ISC-5.
 */
export interface BleAuditState {
  /** A pass that left no record, stamped by hand with `--stamp-ble` (YYYY-MM-DD). */
  date?: string;
  stamped_by?: string;
  /** The carrier as last observed. */
  carrier?: string;
  carrier_baselined?: string;
  /** Set when the observed carrier changed: the one before, and the local day the change was first seen. */
  previous_carrier?: string;
  carrier_since?: string;
}
/** One record that a subtraction pass ran, dated by the local day it was written. */
export interface PassEvidence { date: string; source: string }
export interface CarrierState { current: string | null; previous: string | null; since: string | null }
export interface BleStatus {
  days_since: number | null;
  cadence_days: number;
  overdue: boolean;
  reason: string;            // human line, also rendered by the statusline and Pulse
  carrier: string | null;    // resolved id the system runs on now
  stamped_carrier: string | null; // the carrier before the last observed change (null = no change on record)
  last_pass: PassEvidence | null; // the newest record that a pass ran, with where it lives
}

const ISO_DAY = /\b(20\d{2}-\d{2}-\d{2})\b/;

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * The day a record was written: the date its head states (frontmatter `date:` or the first ISO day in its first ten
 * lines), never later than the file's own modified day, so a typo or a future date cannot make an old pass look new.
 * A record whose head carries no date falls back to its modified day.
 */
export function recordDay(text: string, mtimeMs: number): string {
  const modified = localDay(mtimeMs);
  const head = text.split("\n").slice(0, 10);
  const stated = head.map((l) => l.match(/^date:\s*(20\d{2}-\d{2}-\d{2})/)?.[1]).find(Boolean) ?? head.join("\n").match(ISO_DAY)?.[1];
  return stated && stated < modified ? stated : modified;
}

/**
 * Every record under a MEMORY dir that an agent-text subtraction pass ran: the ble-sweep reports
 * (`STATE/ble-sweep/<date>.md`, one per sweep run), the ContextLoad report (`STATE/context-load/REPORT.md`, /ctx
 * and /di), and a `--stamp-ble` date for a pass that left neither. A Simplify record is not one: a survey of any
 * subject reset this clock while no agent text had been audited for a month (ISA 20261210-ble-sweep ISC-5).
 * Read-only; an unreadable record is skipped.
 */
export function passEvidence(memoryDir: string, state: BleAuditState | null): PassEvidence[] {
  const out: PassEvidence[] = [];
  const add = (path: string, source: string) => {
    try { out.push({ date: recordDay(readFileSync(path, "utf8"), statSync(path).mtimeMs), source }); } catch { /* unreadable: not evidence */ }
  };
  const sweeps = join(memoryDir, "STATE", "ble-sweep");
  let names: string[] = [];
  try { names = readdirSync(sweeps).filter((n) => /^20\d{2}-\d{2}-\d{2}\.md$/.test(n)); } catch { /* no sweep yet */ }
  for (const n of names) add(join(sweeps, n), `ble-sweep: STATE/ble-sweep/${n}`);
  const report = join(memoryDir, "STATE", "context-load", "REPORT.md");
  if (existsSync(report)) add(report, "context-load: STATE/context-load/REPORT.md");
  if (state?.date && ISO_DAY.test(state.date)) out.push({ date: state.date.match(ISO_DAY)![1]!, source: `stamp: ble-last-audit.json (${state.stamped_by ?? "--stamp-ble"})` });
  return out;
}

/** The newest pass on record, or null when none. */
export function latestPass(evidence: PassEvidence[]): PassEvidence | null {
  return evidence.reduce<PassEvidence | null>((best, e) => (best === null || e.date > best.date ? e : best), null);
}

/**
 * Pure: the carrier fields to write after observing `carrier`, or null when nothing changes. A first observation is a
 * baseline (no false alarm); a different carrier records the one before and the day it changed.
 */
export function nextCarrierState(state: BleAuditState | null, carrier: string | null, today: string): BleAuditState | null {
  if (!carrier) return null;
  if (!state?.carrier) return { ...(state ?? {}), carrier, carrier_baselined: today };
  if (state.carrier === carrier) return null;
  return { ...state, carrier, previous_carrier: state.carrier, carrier_since: today };
}

function readBleAuditState(): BleAuditState | null {
  if (!existsSync(BLE_AUDIT_STATE)) return null;
  try { return JSON.parse(readFileSync(BLE_AUDIT_STATE, "utf8")) as BleAuditState; } catch { return null; }
}

function writeBleAuditState(next: BleAuditState): void {
  invariant(next.date === undefined || ISO_DAY.test(next.date), "ble-last-audit.json date is a YYYY-MM-DD day");
  invariant(next.carrier_since === undefined || (ISO_DAY.test(next.carrier_since) && !!next.previous_carrier), "a carrier change records the carrier before it and its day");
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(BLE_AUDIT_STATE, JSON.stringify(next, null, 2) + "\n");
}

function currentCarrierId(): string | null {
  try { return resolveCarrierId(JSON.parse(readFileSync(SETTINGS_JSON, "utf8")).model); } catch { return null; }
}

// Pure: the whole overdue decision, so the test can drive it with any evidence and any carrier. The carrier rule fires
// only when a change was observed after the last pass: a pass run on the new carrier clears it.
export function bleStatusFrom(last: PassEvidence | null, carrier: CarrierState, now = Date.now(), cadence = BLE_CADENCE_DAYS): BleStatus {
  const then = last ? Date.parse(`${last.date}T00:00:00`) : NaN; // a local day, as records are dated
  const days = Number.isNaN(then) ? null : Math.max(0, Math.floor((now - then) / 86400000));
  const changed = !!(carrier.current && carrier.previous && carrier.since && carrier.previous !== carrier.current);
  const carrierAfterPass = changed && (last === null || last.date < carrier.since!);
  const overdue = days === null || days >= cadence || carrierAfterPass;
  const reason = days === null
    ? "no pass on record"
    : carrierAfterPass
      ? `carrier changed ${carrier.previous} → ${carrier.current} on ${carrier.since}, ${days}d since last pass`
      : days >= cadence
        ? `${days}d since last (cadence ${cadence}d)`
        : `${days}d ago (due at ${cadence}d)`;
  return { days_since: days, cadence_days: cadence, overdue, reason, carrier: carrier.current, stamped_carrier: changed ? carrier.previous : null, last_pass: last };
}

// Observes the carrier (writing only the carrier fields, so the evidence clock is never reset by a code change), then
// derives the last pass from the records passes leave.
function bleStatus(): BleStatus {
  const state = readBleAuditState();
  const carrier = currentCarrierId();
  const next = nextCarrierState(state, carrier, localDay(Date.now()));
  if (next) writeBleAuditState(next);
  const s = next ?? state;
  return bleStatusFrom(latestPass(passEvidence(join(LIFEOS_DIR, "MEMORY"), s)), { current: carrier, previous: s?.previous_carrier ?? null, since: s?.carrier_since ?? null });
}

// Records a pass that left no ble-sweep or ContextLoad record (a chat-only BLE audit). One source among several now,
// so it no longer needs the carrier to resolve.
function stampBleAudit(): void {
  const date = localDay(Date.now());
  writeBleAuditState({ ...(readBleAuditState() ?? {}), date, stamped_by: "WorkSweep --stamp-ble" });
  console.log(`[WorkSweep] BLE pass stamped: ${date}`);
}

// Institutionalized subtraction. When a BLE pass is overdue and no reminder is already
// open, surface ONE propose-only reminder — never auto-cuts (a cut needs ratification).

// ——— Work digest ———
// One small markdown file read by SessionStart context injection (LoadContext)
// and the Pulse work module. Shows top open priorities and recurring status
// without queuing the status as issues.
const WORK_DIGEST = join(STATE_DIR, "work-digest.md");
const OPEN_LOOPS = join(STATE_DIR, "open-loops.json");
const OPEN_LOOPS_STALE_HOURS = 30;

/**
 * The open-loops lines of the digest (LIFEOS/WORK/OpenLoops.ts writes the file). Every session reads
 * the digest at start, so what is waiting on us is in front of the DA without anyone asking. A missing
 * or old file is said, never shown as "nothing waiting".
 */
export function openLoopsSection(now = Date.now(), path = OPEN_LOOPS): string[] {
  const head = "## Open loops (waiting on us; mine to move without being asked)";
  if (!existsSync(path)) return [head, "- Not collected yet: run `bun LIFEOS/WORK/OpenLoops.ts collect`.", ""];
  try {
    const o = JSON.parse(readFileSync(path, "utf8")) as { updated: string; count: number; summary: string[] };
    const hours = Math.floor((now - Date.parse(o.updated)) / 3_600_000);
    const stale = hours >= OPEN_LOOPS_STALE_HOURS ? [`- The list is ${hours}h old: the open-loops workflow has stopped; fix it before trusting these numbers.`] : [];
    return [head, `${o.count} open. For each: do it, bring it with a ready decision, or close it with a reason. Full list: \`bun LIFEOS/WORK/OpenLoops.ts list\`.`, ...stale, ...o.summary, ""];
  } catch {
    return [head, "- The open-loops file could not be read.", ""];
  }
}

/** Goal ids no open issue is tagged `goal:<id>` for. Whole-id match: `goal:G10` is not work on G1 (public issue #3219). Pure. */
export function goalsWithoutWork(goals: Array<{ id: string }>, haystack: string): string[] {
  const text = haystack.toLowerCase();
  return goals
    .filter((g) => !new RegExp(`goal:${g.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(text))
    .map((g) => g.id);
}

async function writeWorkDigest(
  repo: string,
  openIssues: Array<{ number: number; title: string; labels: string[]; updatedAt: string }>,
): Promise<void> {
  invariant(repo.length > 0, "writeWorkDigest: repo must be non-empty");
  const now = Date.now();
  const real = openIssues.filter((i) => !i.labels.includes("auto-sweep") && !i.labels.includes("auto-native"));
  const pri = (i: { labels: string[] }): number => {
    const l = i.labels.find((x) => /^Priority:P\d$/i.test(x));
    return l ? parseInt(l.slice(-1), 10) : 9;
  };
  const inProgress = real.filter((i) => i.labels.some((l) => /^Status:in-progress$/i.test(l)));
  const overdue = real.filter((i) => {
    const m = i.title.match(/\((\d{4}-\d{2}-\d{2})\)/);
    return m ? Date.parse(m[1]) < now : false;
  });
  const top = [...real].sort((a, b) => pri(a) - pri(b)).slice(0, 7);
  // P1 issues nobody has touched in a week — read by the Socrates `ulwork` adapter (SOC-0035).
  const STALE_P1_DAYS = 7;
  const staleP1 = real
    .filter((i) => pri(i) === 1)
    .map((i) => ({ number: i.number, title: i.title, idle_days: Math.floor((now - Date.parse(i.updatedAt)) / 86_400_000) }))
    .filter((i) => i.idle_days >= STALE_P1_DAYS);

  const goals = parseActiveGoals();
  const haystack = openIssues.map((i) => `${i.title} ${i.labels.join(" ")}`).join("\n").toLowerCase();
  const goalsNoWork = goalsWithoutWork(goals, haystack);
  const projectRows = parseProjectsMd();
  const staleProjects: string[] = [];
  let projectsChecked = 0;
  for (const row of projectRows) {
    const age = await lastCommitAgeDays(row.pathLocal);
    if (age === null) continue;
    projectsChecked++;
    if (age >= 14) staleProjects.push(`${row.name} (${age}d)`);
  }
  const projectsUnavailable = projectRows.length - projectsChecked;
  // The TELOS links focus check (LIFEOS/DOCUMENTATION/Telos/TelosLinks.md): what serves nothing, and what nothing serves.
  const telosFocus = (() => { try { return focusLine(readGraph()); } catch (e) { return `unreadable (${(e as Error).message})`; } })();
  const ble = bleStatus();
  const bleLine = ble.overdue ? `BLE subtraction pass DUE — ${ble.reason}` : `BLE subtraction pass: ${ble.reason}`;

  const lines = [
    "# Work Digest",
    "",
    `> Auto-generated by WorkSweep — do not edit. Updated: ${new Date().toISOString()}`,
    "",
    `Open (real forward work): ${real.length} · in-progress: ${inProgress.length} · overdue: ${overdue.length}`,
    "",
    "## Top priorities",
    ...top.map((i) => `- #${i.number} [${pri(i) === 9 ? "P?" : `P${pri(i)}`}] ${i.title}`),
    ...(overdue.length ? ["", "## Overdue", ...overdue.slice(0, 5).map((i) => `- #${i.number} ${i.title}`)] : []),
    "",
    "## Attention (state, not tasks)",
    `- Goals with no open work: ${goalsNoWork.length ? goalsNoWork.join(", ") : "none"}`,
    ...(telosFocus ? [`- TELOS focus: ${telosFocus}`] : []),
    `- Projects with no commits in 14d+: ${staleProjects.length ? staleProjects.slice(0, 8).join(", ") + (staleProjects.length > 8 ? ` +${staleProjects.length - 8} more` : "") : "none"} (checked ${projectsChecked} of ${projectRows.length})`,
    `- ${bleLine}`,
    "",
    ...openLoopsSection(now),
  ];
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(WORK_DIGEST, lines.join("\n"));
  // Structured twin of the digest for the Pulse work tab's Attention panel —
  // same computation, machine shape, so Pulse never re-derives this itself.
  writeFileSync(join(STATE_DIR, "work-attention.json"), JSON.stringify({
    updated: new Date().toISOString(),
    open_real: real.length,
    in_progress: inProgress.length,
    overdue: overdue.slice(0, 10).map((i) => ({ number: i.number, title: i.title })),
    stale_p1: staleP1.slice(0, 20),
    goals_without_work: goalsNoWork,
    telos_focus: telosFocus,
    stale_projects: staleProjects,
    projects_found: projectRows.length,
    projects_checked: projectsChecked,
    projects_unavailable: projectsUnavailable,
    ble,
  }, null, 2));
  console.error(`[WorkSweep] digest written: ${WORK_DIGEST.replace(HOME, "~")}`);
}

function writeLogLine(stats: SweepStats): void {
  if (!existsSync(OBS_DIR)) mkdirSync(OBS_DIR, { recursive: true });
  appendFileSync(OBS_LOG, JSON.stringify(stats) + "\n");
}

/** Best-effort fatal record so a crashed run still shows up in worksweep.jsonl. Writes only what is known at the
 *  crash (no progress counters) and can never replace the original error (public issue #2602, @MatiasBarboza). */
export function writeFatalLine(err: unknown, t0: number, obsDir = OBS_DIR, obsLog = OBS_LOG): void {
  try {
    if (!existsSync(obsDir)) mkdirSync(obsDir, { recursive: true });
    appendFileSync(obsLog, JSON.stringify({
      ts: new Date().toISOString(),
      fatal: String(err instanceof Error ? (err.stack ?? err.message) : err).slice(0, 2000),
      duration_ms: Date.now() - t0,
    }) + "\n");
  } catch { /* logging must never make a fatal worse */ }
}

const PROCESS_T0 = Date.now();

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--stamp-ble")) { stampBleAudit(); process.exit(0); }
  const dryRun = args.includes("--dry-run");
  const sinceIdx = args.indexOf("--since");
  const sinceHours = sinceIdx >= 0 ? parseInt(args[sinceIdx + 1].replace(/h$/, ""), 10) : 24;
  const sinceMs = sinceHours * 3600 * 1000;
  const maxCreateIdx = args.indexOf("--max-create");
  const maxCreate = maxCreateIdx >= 0 ? parseInt(args[maxCreateIdx + 1], 10) : 50;

  const t0 = Date.now();
  const stats: SweepStats = {
    ts: new Date().toISOString(),
    sessions_scanned: 0,
    issues_created: 0,
    issues_updated: 0,
    issues_reconciled: 0,
    issues_stale_labeled: 0,
    project_checks_created: 0,
    goal_issues_created: 0,
    ble_reminder_created: 0,
    lookup_failures: 0,
    write_failures: 0,
    duration_ms: 0,
    errors: [],
  };

  const cfg = loadWorkConfig();
  if (!cfg.enabled || !cfg.repo) {
    console.error(`[WorkSweep] disabled: ${cfg.reason}`);
    stats.errors.push(`disabled: ${cfg.reason}`);
    stats.duration_ms = Date.now() - t0;
    writeLogLine(stats);
    process.exit(0);
  }
  if (!cfg.captureSweep) {
    console.error("[WorkSweep] CAPTURE_SWEEP=false in config — skipping");
    stats.duration_ms = Date.now() - t0;
    writeLogLine(stats);
    process.exit(0);
  }

  console.error(`[WorkSweep] repo=${cfg.repo} since=${sinceHours}h max-create=${maxCreate} ${dryRun ? "DRY RUN" : "APPLY"}`);

  const [existingLabels, listed] = await Promise.all([
    ghLabelsExisting(cfg.repo),
    ghListOpenIssues(cfg.repo).then(
      (issues) => ({ ok: true as const, issues }),
      (e: unknown) => {
        if (!(e instanceof LookupFailed)) throw e;
        return { ok: false as const, error: e.message };
      },
    ),
  ]);

  if (listed.ok) {
    await sweepSessions(cfg.repo, sinceMs, existingLabels, cfg.projectProperty, dryRun, maxCreate, stats, listed.issues);
    await sweepStaleIssues(cfg.repo, listed.issues, dryRun, stats);
    // Goal, project-check and maintenance signals render in the digest:
    // recurring state is rendered — work-digest.md + Pulse — never queued as issues.
    if (!dryRun) {
      await writeWorkDigest(cfg.repo, listed.issues);
    }
  } else {
    // Without the open-issue list there is no dedup layer 1 and no truthful digest: create nothing,
    // label nothing, keep the previous digest, and report the failure.
    console.error(`[WorkSweep] ${listed.error} — skipping session capture, stale labels and the digest this run`);
    stats.errors.push(listed.error);
    stats.lookup_failures++;
  }

  stats.duration_ms = Date.now() - t0;
  writeLogLine(stats);
  console.error(`[WorkSweep] done in ${stats.duration_ms}ms — sessions=${stats.sessions_scanned} new=${stats.issues_created} reconciled=${stats.issues_reconciled} stale=${stats.issues_stale_labeled}`);

  // Final step: regenerate TASKLIST.md when a regenerator is configured (best-effort). Not after a
  // failed lookup: the regenerator commits and pushes, and a run that could not read the issues must
  // not publish a TASKLIST built during the outage.
  if (stats.lookup_failures > 0) {
    console.error(`[WorkSweep] ${stats.lookup_failures} lookup failure(s) — not regenerating or pushing TASKLIST this run`);
  } else if (!dryRun) {
    const workConfigPath = join(LIFEOS_DIR, "USER", "WORK", "config.yaml");
    let configuredPath = "";
    try {
      configuredPath = readFileSync(workConfigPath, "utf8").match(/^tasklist_regenerator:\s*([^\s#]+)\s*(?:#.*)?$/m)?.[1] ?? "";
    } catch { /* Optional config is absent. */ }
    const regenTool = configuredPath ? (isAbsolute(configuredPath) ? configuredPath : join(getClaudeDir(), configuredPath)) : "";
    if (regenTool && existsSync(regenTool)) {
      const proc = Bun.spawn(["bun", regenTool, "--commit-push"], {
        stdout: "inherit", stderr: "inherit", timeout: 30000,
      });
      await proc.exited;
    }
  }

  if (stats.write_failures > 0) console.error(`[WorkSweep] ${stats.write_failures} gh write failure(s) — exiting ${sweepExitCode(stats)}`);
  process.exit(sweepExitCode(stats)); // public issue #2413, @pybe
}

if (import.meta.main) {
  main().catch((err) => { console.error(`[WorkSweep] Fatal: ${err}`); writeFatalLine(err, PROCESS_T0); process.exit(1); });
}
