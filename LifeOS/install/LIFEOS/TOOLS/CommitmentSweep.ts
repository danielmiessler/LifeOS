#!/usr/bin/env bun
/**
 * @version 1.0.3.12
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * CommitmentSweep.ts — Daily sweep over Type:commitment issues.
 *
 * Runs daily through the installed launchd job on macOS or the systemd user timer from InstallCommitmentSweep.ts
 * on Linux (public issue #2725).
 * Also runnable on-demand:
 *
 *   bun ~/.claude/LIFEOS/TOOLS/CommitmentSweep.ts             # apply
 *   bun ~/.claude/LIFEOS/TOOLS/CommitmentSweep.ts --dry-run   # print digest, skip notify
 *   bun ~/.claude/LIFEOS/TOOLS/CommitmentSweep.ts --notify    # force voice notify even when empty
 *
 * What it does:
 *   1. Queries gh for open issues labeled Type:commitment in the WORK repo
 *   2. Parses `commitment-due:` HTML comment from each body (fallback: --due flag in body)
 *   3. Buckets: overdue / due_today / due_this_week / future
 *   4. Voice-notifies on overdue OR due_today (via Pulse /notify)
 *   5. Appends one digest line to MEMORY/OBSERVABILITY/commitment-digest.jsonl
 *
 * Exit status: 0 = complete digest; 1 = fetch / parse / notify / fatal error (digest incomplete); 2 = sweep disabled
 * (no work config). gh / pulse failures are logged in the digest AND reflected in the exit code, so a scheduler can tell.
 */

import { existsSync, mkdirSync, appendFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { loadWorkConfig } from "../../hooks/lib/work-config";
import { PULSE_BASE } from "../PULSE/endpoint";
import { homedir } from "node:os";
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = getLifeosDir();
const OBS_DIR = join(LIFEOS_DIR, "MEMORY", "OBSERVABILITY");
const OBS_LOG = join(OBS_DIR, "commitment-digest.jsonl");
const PULSE_NOTIFY = `${PULSE_BASE}/notify`;

interface GhIssue {
  number: number;
  title: string;
  url: string;
  body: string;
  labels: { name: string }[];
  updatedAt: string;
}

interface Commitment {
  number: number;
  title: string;
  url: string;
  due: string;            // YYYY-MM-DD
  beneficiary: string;
  daysUntilDue: number;   // negative if overdue
  bucket: "overdue" | "due_today" | "due_this_week" | "future";
}

interface Digest {
  ts: string;
  repo: string;
  total_open: number;
  overdue: Commitment[];
  due_today: Commitment[];
  due_this_week: Commitment[];
  future: Commitment[];
  notified: boolean;
  errors: string[];
}

function parseDueFromBody(body: string): string | null {
  const m = body.match(/<!--\s*commitment-due:\s*(\d{4}-\d{2}-\d{2})\s*-->/);
  return m ? m[1] : null;
}

function parseBeneficiaryFromBody(body: string): string {
  const m = body.match(/<!--\s*commitment-beneficiary:\s*(.+?)\s*-->/);
  if (m) return m[1].trim();
  const t = body.match(/\*\*To:\*\*\s*(.+?)\s*$/m);
  return t ? t[1].trim() : "(unknown)";
}

function daysBetween(a: Date, b: Date): number {
  const MS = 24 * 60 * 60 * 1000;
  const aDay = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const bDay = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((bDay.getTime() - aDay.getTime()) / MS);
}

function bucket(daysUntilDue: number): Commitment["bucket"] {
  if (daysUntilDue < 0) return "overdue";
  if (daysUntilDue === 0) return "due_today";
  if (daysUntilDue <= 7) return "due_this_week";
  return "future";
}

function fetchIssues(repo: string): { issues: GhIssue[]; error: string | null } {
  const r = spawnSync(
    "gh",
    [
      "issue", "list",
      "--repo", repo,
      "--label", "Type:commitment",
      "--state", "open",
      "--limit", "500",
      "--json", "number,title,url,body,labels,updatedAt",
    ],
    { encoding: "utf8" },
  );
  if ((r.status ?? 1) !== 0) {
    return { issues: [], error: r.stderr?.trim() || `gh exit ${r.status}` };
  }
  try {
    return { issues: JSON.parse(r.stdout || "[]") as GhIssue[], error: null };
  } catch (err) {
    return { issues: [], error: `parse_failure: ${String(err)}` };
  }
}

/**
 * Validate the notify origin: http only for loopback, https for any other host (certificate verification stays on),
 * no embedded credentials, no path/query smuggling. Returns the normalized notify URL or throws.
 */
export function validatedNotifyUrl(base: string): string {
  let u: URL;
  try { u = new URL(base); } catch { throw new Error(`PULSE_URL is not a URL: ${JSON.stringify(base)}`); }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`PULSE_URL scheme must be http or https: ${u.protocol}`);
  if (u.protocol === "http:" && !loopback) throw new Error("PULSE_URL over plain http is only allowed for loopback hosts");
  if (u.username || u.password) throw new Error("PULSE_URL must not embed credentials");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}/notify`;
}

/** Exit status for a finished sweep: 0 only when the digest is complete; 1 for fetch/parse/notify errors; 2 when the sweep is disabled/unavailable. */
export function sweepExitCode(digest: Pick<Digest, "errors">, disabled: boolean): number {
  if (disabled) return 2;
  return digest.errors.length > 0 ? 1 : 0;
}

function pulseNotify(message: string): boolean {
  let url: string;
  try { url = validatedNotifyUrl(PULSE_BASE); } catch (e) { console.error(`[CommitmentSweep] notify refused: ${String(e)}`); return false; }
  const r = spawnSync(
    "curl",
    [
      // No -k: TLS certificate verification stays on for https hosts.
      "-s", "-f", "-X", "POST", url,
      "-H", "Content-Type: application/json",
      // Cadence job: silent banner only — scheduled tasks never voice (2026-08-14)
      "-d", JSON.stringify({ message, voice_enabled: false }),
      "--max-time", "8",
    ],
    { encoding: "utf8" },
  );
  return (r.status ?? 1) === 0;
}

function renderVoiceLine(digest: Digest): string {
  const od = digest.overdue.length;
  const dt = digest.due_today.length;
  if (od === 0 && dt === 0) return "";

  const parts: string[] = [];
  if (od > 0) {
    parts.push(`${od} ${od === 1 ? "commitment is" : "commitments are"} overdue`);
  }
  if (dt > 0) {
    parts.push(`${dt} ${dt === 1 ? "commitment" : "commitments"} due today`);
  }
  const head = parts.join(", and ");

  const named = [...digest.overdue, ...digest.due_today].slice(0, 3)
    .map((c) => `${c.beneficiary} — ${c.title.replace(/^\[Commitment\]\s*/i, "").replace(/^[^:]+:\s*/, "")}`)
    .join("; ");
  const tail = named ? `. Top items: ${named}.` : ".";
  return `Commitments digest: ${head}${tail}`;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const forceNotify = args.includes("--notify");

  mkdirSync(OBS_DIR, { recursive: true });

  const cfg = loadWorkConfig();
  const ts = new Date().toISOString();
  const digest: Digest = {
    ts,
    repo: cfg.repo || "",
    total_open: 0,
    overdue: [],
    due_today: [],
    due_this_week: [],
    future: [],
    notified: false,
    errors: [],
  };

  if (!cfg.enabled || !cfg.repo) {
    digest.errors.push(`work_config_disabled: ${cfg.reason || "unknown"}`);
    appendFileSync(OBS_LOG, JSON.stringify(digest) + "\n");
    console.error(`[CommitmentSweep] disabled: ${cfg.reason}`);
    process.exit(sweepExitCode(digest, true));
  }

  const { issues, error } = fetchIssues(cfg.repo);
  if (error) digest.errors.push(`gh_fetch: ${error}`);
  digest.total_open = issues.length;

  const now = new Date();
  for (const issue of issues) {
    const due = parseDueFromBody(issue.body || "");
    if (!due) {
      digest.errors.push(`issue_${issue.number}: no due date parsed`);
      continue;
    }
    const dueDate = new Date(due + "T00:00:00");
    if (isNaN(dueDate.getTime())) {
      digest.errors.push(`issue_${issue.number}: invalid due "${due}"`);
      continue;
    }
    const daysUntilDue = daysBetween(now, dueDate);
    const c: Commitment = {
      number: issue.number,
      title: issue.title,
      url: issue.url,
      due,
      beneficiary: parseBeneficiaryFromBody(issue.body || ""),
      daysUntilDue,
      bucket: bucket(daysUntilDue),
    };
    if (c.bucket === "overdue") digest.overdue.push(c);
    else if (c.bucket === "due_today") digest.due_today.push(c);
    else if (c.bucket === "due_this_week") digest.due_this_week.push(c);
    else digest.future.push(c);
  }
  digest.overdue.sort((a, b) => a.daysUntilDue - b.daysUntilDue);
  digest.due_this_week.sort((a, b) => a.daysUntilDue - b.daysUntilDue);

  // Notify
  const voiceLine = renderVoiceLine(digest);
  const shouldNotify = !dryRun && (forceNotify || voiceLine.length > 0);
  if (shouldNotify) {
    const message = voiceLine || `Commitments digest: no overdue or due-today. ${digest.future.length} upcoming.`;
    digest.notified = pulseNotify(message);
    if (!digest.notified) digest.errors.push("pulse_notify_failed");
  }

  appendFileSync(OBS_LOG, JSON.stringify(digest) + "\n");

  // Human-readable stdout
  console.log(
    `[CommitmentSweep] repo=${cfg.repo} total=${digest.total_open} ` +
    `overdue=${digest.overdue.length} today=${digest.due_today.length} ` +
    `week=${digest.due_this_week.length} future=${digest.future.length} ` +
    `notified=${digest.notified} errors=${digest.errors.length}`,
  );
  if (dryRun && voiceLine) console.log(`[CommitmentSweep] would-say: ${voiceLine}`);
  if (digest.errors.length > 0) console.error(`[CommitmentSweep] incomplete digest: ${digest.errors.slice(0, 5).join(" | ")}`);
  process.exit(sweepExitCode(digest, false));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[CommitmentSweep] Fatal: ${String(err)}`);
    process.exit(1);
  });
}
