/**
 * ReplayAppRows — the Mac-side facts about each app, written to Replay (Replay ISA F8, ISC-109–112).
 *
 * Three tools already sit on the only path each fact can take, so they record it there:
 *   Airlock.ts deploy        → stream `deploy`      (every real deploy, success or failure)
 *   ReleaseRecord prepare  → stream `release`     (every version bump and CHANGELOG entry)
 *   journey probe run    → stream `app-health`  (every load-to-content timing)
 *
 * Attribute a deployment to its configured worker name. A checkout directory can differ from that name.
 * Recording never changes the caller's outcome; a refused or spooled row only warns.
 *
 * @version 1.0.1.3
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeEvent, type EventInput } from "../REPLAY/lib/event";
import { append } from "../REPLAY/lib/record";
import type { ReplayInput } from "../REPLAY/lib/types";
import { configWorkerName } from "./AirlockChecks";
import { invariant, InvariantViolation } from "./Invariant";
import { plainName } from "./TextFormat";

/** The app a repo deploys: its worker name, else its package name, else the folder (last resort, flagged). */
export function appNameFor(root: string, hint?: { worker?: string | null; pagesProject?: string | null }): { app: string; from: "worker" | "pages" | "package" | "folder" } {
  if (hint?.worker) return { app: hint.worker, from: "worker" };
  if (hint?.pagesProject) return { app: hint.pagesProject, from: "pages" };
  const config = join(root, "cloudflare.config.ts");
  if (existsSync(config)) {
    const name = configWorkerName(readFileSync(config, "utf8"));
    if (name) return { app: name, from: "worker" };
  }
  const pkg = join(root, "package.json");
  if (existsSync(pkg)) {
    try {
      const name = (JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown }).name;
      if (typeof name === "string" && name.trim()) return { app: name.trim(), from: "package" };
    } catch { /* fall through to the folder */ }
  }
  return { app: basename(root), from: "folder" };
}

/** Replay refuses any 40+ hex run as credential-shaped, and a full commit id is one, so every
 *  string in a row carries git's 12-hex short form, which `git rev-parse` still resolves (Review.ts does the same). */
export function shortHashes<T>(value: T): T {
  if (typeof value === "string") return value.replace(/[0-9a-f]{40,}/gi, (h) => h.slice(0, 12)) as T;
  if (Array.isArray(value)) return value.map(shortHashes) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shortHashes(v)])) as T;
  return value;
}

export type DeployFacts = {
  app: string; appFrom: string; version: string | null; head: string | null; dirty: boolean; versionId: string | null;
  previousVersionId: string | null; cfExit: number; review: unknown; releaseRecord: unknown; probes: unknown;
  socialCard: unknown; secretsLost: string[]; dir: string;
};

export function deployRow(f: DeployFacts): ReplayInput {
  invariant(f.app.length > 0 && Number.isInteger(f.cfExit), "a deploy row needs an app and cf's exit code");
  const ok = f.cfExit === 0;
  return {
    writer: "tool:CfEnv", stream: "deploy", class: "system", app: f.app,
    kind: ok ? "deployed" : "deploy-failed", severity: ok ? "info" : "high",
    title: ok ? `Deployed ${f.app}${f.versionId ? ` (${f.versionId.slice(0, 8)})` : ""}` : `Deploy of ${f.app} failed (cf exit ${f.cfExit})`,
    ref: f.head ?? undefined,
    data: { ...f },
  };
}

export type ReleaseFacts = { app: string; from: string | null; to: string; caps: number | null; notes: string; commit: string; repo: string };

export function releaseRow(f: ReleaseFacts): ReplayInput {
  invariant(f.app.length > 0 && f.to.length > 0, "a release row needs an app and its new version");
  return {
    writer: "tool:ReleaseRecord", stream: "release", class: "system", app: f.app,
    kind: "release", severity: "info", title: `${f.app} v${f.from ?? "none"} → v${f.to}`, ref: f.commit,
    data: { ...f },
  };
}

export type HealthFacts = { app: string; journey: string; outcome: string; median_ms: number | null; samples_ms: number[]; budget_ms: number; error: string | null };

export function healthRow(f: HealthFacts): ReplayInput {
  invariant(f.app.length > 0 && f.journey.length > 0, "an app-health row needs an app and a journey");
  const ok = f.outcome === "pass";
  return {
    writer: "tool:UxProbe", stream: "app-health", class: "system", app: f.app, // UxProbe is the maintainer-side journey probe; not in the public release
    kind: "journey", severity: ok || f.outcome === "unmeasured" ? "info" : "medium", // unmeasured: the probe's fault, not the app's
    title: `${f.journey} ${f.outcome}${f.median_ms != null ? ` ${f.median_ms} ms` : ""} (budget ${f.budget_ms})`,
    data: { ...f },
  };
}

/** The Vigil notice for a deploy, which the retired `deploys` adapter used to copy out of the Ledger file:
 *  info on success, high on failure, so a failed deploy still reaches the principal by text (migration ISC-36). */
export function deployNotice(f: DeployFacts, ts: string): EventInput {
  const ok = f.cfExit === 0;
  return {
    source: "deploys", ts, kind: "infra", severity: ok ? "info" : "high", privacy_class: "personal", ref: f.app,
    // What reaches the phone is plain words (PREFERENCES § Urgent notifications → Relay): the app said as words and the outcome.
    // The version, the Cloudflare version id and cf's exit code stay in the deploy row of the record (deployRow), never in the text.
    title: (ok ? `${plainName(f.app)} is updated` : `${plainName(f.app)} update failed`).slice(0, 140),
    summary: (ok ? "The new version is live." : "The new version did not go live, so the version that was already running is still serving. Nothing was rolled back or lost.").slice(0, 1000),
    dedup_key: `deploys:${f.app}:${ok ? "ok" : "failed"}:${ts}`,
  };
}

/** A deploy into the record and, as a notice, to Vigil. Never throws. */
export function recordDeploy(f: DeployFacts, ts = new Date().toISOString()): void {
  recordAppRow(deployRow(f));
  try {
    const r = writeEvent(shortHashes(deployNotice(f, ts)));
    if (!r.ok) console.error(`Replay: deploy notice for ${f.app} not written: ${"refused" in r ? r.refused : "not accepted"}`);
  } catch (e) {
    console.error(`Replay: deploy notice for ${f.app} not written: ${(e as Error).message}`);
  }
}

/** Appends one row and never throws: the deploy, release or probe it describes has already happened. */
export function recordAppRow(row: ReplayInput): boolean {
  try {
    const r = append(shortHashes(row));
    // A spooled row lands with the next good append, so it counts as recorded.
    if (r.ok || "spooled" in r) return true;
    console.error(`Replay: ${row.stream} row for ${row.app} not recorded: ${r.refused}`);
  } catch (e) {
    console.error(`Replay: ${row.stream} row for ${row.app} not recorded: ${(e as Error).message}`);
  }
  return false;
}

export type DeployLifecycleKind = "deploy-start" | "deploy-phase" | "deploy-end";
export type DeployOutcome = "pass" | "refused" | "rolled-back" | "failed" | "crashed";
export type DeployPhaseFacts = {
  worker: string;
  pid: number;
  phase: string;
  startedAt: string;
  outcome?: DeployOutcome;
  exitCode?: number;
};

const DEPLOY_LIFECYCLE_KINDS: readonly DeployLifecycleKind[] = ["deploy-start", "deploy-phase", "deploy-end"];
const DEPLOY_OUTCOMES: readonly DeployOutcome[] = ["pass", "refused", "rolled-back", "failed", "crashed"];

/** Replay's envelope `app` must match /^[A-Za-z0-9_.-]+$/ and never be "." or "..". */
function safeAppName(worker: string): string {
  const cleaned = worker.trim().replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return !cleaned || cleaned === "." || cleaned === ".." ? "unknown" : cleaned;
}

/** Build a Replay `deploy` stream lifecycle row (ISC-72). Asserts invariants before returning. */
export function deployPhaseRow(kind: DeployLifecycleKind, f: DeployPhaseFacts, ts?: string): ReplayInput {
  invariant(DEPLOY_LIFECYCLE_KINDS.includes(kind), `deploy lifecycle kind must be one of ${DEPLOY_LIFECYCLE_KINDS.join(", ")}`);
  invariant(typeof f.worker === "string" && f.worker.trim().length > 0, "a deploy phase row needs a non-empty worker");
  invariant(Number.isInteger(f.pid) && f.pid > 0, "a deploy phase row needs a positive integer pid");
  invariant(typeof f.phase === "string" && f.phase.trim().length > 0, "a deploy phase row needs a non-empty phase");
  invariant(typeof f.startedAt === "string" && !Number.isNaN(Date.parse(f.startedAt)), "a deploy phase row needs an ISO startedAt timestamp");
  if (f.outcome !== undefined) {
    invariant(DEPLOY_OUTCOMES.includes(f.outcome), `deploy outcome must be one of ${DEPLOY_OUTCOMES.join(", ")}`);
  }
  if (f.exitCode !== undefined) {
    invariant(Number.isInteger(f.exitCode), "deploy exitCode must be an integer");
  }
  const worker = f.worker.trim();
  const phase = f.phase.trim();
  const data: Record<string, unknown> = { worker, pid: f.pid, phase, startedAt: f.startedAt };
  if (f.outcome !== undefined) data.outcome = f.outcome;
  if (f.exitCode !== undefined) data.exitCode = f.exitCode;
  return {
    writer: "tool:CfEnv",
    stream: "deploy",
    class: "system",
    app: safeAppName(worker),
    kind,
    severity: "info",
    title: kind === "deploy-end" ? `Deploy ${worker} ended (${f.outcome ?? "done"})` : `Deploying ${worker}: ${phase}`,
    ts: ts ?? (kind === "deploy-start" ? f.startedAt : new Date().toISOString()),
    data,
  };
}

/**
 * Append a deploy lifecycle row to Replay's `deploy` stream only (never `writeEvent`, never Vigil).
 * Fail-open, one try (`noDrain: true`): an operational write failure never fails or slows a deploy.
 */
export function recordDeployPhase(kind: DeployLifecycleKind, f: DeployPhaseFacts, ts?: string): boolean {
  const row = deployPhaseRow(kind, f, ts);
  try {
    const r = append(shortHashes(row), { noDrain: true });
    return r.ok || "spooled" in r;
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return false;
  }
}
