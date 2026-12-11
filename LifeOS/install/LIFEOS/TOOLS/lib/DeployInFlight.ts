/**
 * DeployInFlight — shared contract for live Airlock deploys and deploy ETAs (Airlock ISA F3, ISC-72..75).
 *
 * Computes deploys currently in flight strictly from Replay's `deploy` stream lifecycle rows
 * (`deploy-start`, `deploy-phase`, `deploy-end`), and estimates total deploy time from the median
 * of a worker's recent clean deploys in `MEMORY/STATE/deploys.jsonl`.
 */
import { existsSync, readFileSync } from "node:fs";
import { scan } from "../../REPLAY/index";
import { lifeosPath } from "../Paths";

export interface InFlightDeploy {
  worker: string;
  pid: number;
  phase: string;
  startedAt: string;
  phaseAt: string;
}

/** A start older than two hours is never in flight (ISC-73). */
export const MAX_IN_FLIGHT_MS = 2 * 60 * 60 * 1000;

/** Minimum clean deploys required before an ETA is returned (ISC-74). */
export const ETA_MIN_SAMPLES = 3;

/** Number of most recent clean deploys used to compute the median ETA. */
export const ETA_WINDOW = 10;

/** Plain capitalized label for each Airlock deploy phase. */
export const PHASE_LABELS = {
  "release record + review": "Reviewing code",
  "secrets check": "Checking secrets",
  "stage (upload, hidden test, promote)": "Testing hidden version",
  "secrets + observability after": "Checking live secrets",
  "ISA probes after": "Probing live site",
  "social card": "Checking social card",
  "ledger": "Recording",
  "browser probes": "Checking live pages",
} as const;

export const INITIAL_DEPLOY_PHASE: string = PHASE_LABELS["release record + review"];

/**
 * Airlock's `lap(name)` runs at the END of each phase, so each lap announces the NEXT phase.
 */
export const NEXT_PHASE_AFTER_LAP: Readonly<Record<string, string>> = Object.freeze({
  "release record + review": PHASE_LABELS["secrets check"],
  "secrets check": PHASE_LABELS["stage (upload, hidden test, promote)"],
  "stage (upload, hidden test, promote)": PHASE_LABELS["secrets + observability after"],
  "secrets + observability after": PHASE_LABELS["ISA probes after"],
  "ISA probes after": PHASE_LABELS["social card"],
  "social card": PHASE_LABELS["ledger"],
  "ledger": PHASE_LABELS["browser probes"],
});

/** Plain capitalized label for a raw lap name, or the label itself if already mapped. */
export function phaseLabel(name: string): string {
  return (PHASE_LABELS as Record<string, string>)[name] ?? name;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists under another uid; ESRCH means it is gone.
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validIso(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 && !Number.isNaN(Date.parse(v)) ? v : null;
}

interface ParsedLifecycleRow {
  kind: "deploy-start" | "deploy-phase" | "deploy-end";
  worker: string | null;
  pid: number;
  phase: string | null;
  startedAt: string | null;
  at: string | null;
}

function parseLifecycleRow(raw: unknown): ParsedLifecycleRow | null {
  if (!isRecord(raw)) return null;
  if (raw.stream !== undefined && raw.stream !== "deploy") return null;
  const kind = raw.kind;
  if (kind !== "deploy-start" && kind !== "deploy-phase" && kind !== "deploy-end") return null;
  const d = isRecord(raw.data) ? raw.data : raw;
  const pid = d.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  const worker =
    typeof d.worker === "string" && d.worker.trim().length > 0
      ? d.worker.trim()
      : typeof raw.app === "string" && raw.app.trim().length > 0
        ? raw.app.trim()
        : null;
  const rawPhase = typeof d.phase === "string" && d.phase.trim().length > 0 ? d.phase.trim() : null;
  const phase = rawPhase ? phaseLabel(rawPhase) : null;
  const at = validIso(raw.ts);
  const startedAt = validIso(d.startedAt) ?? (kind === "deploy-start" ? at : null);
  return { kind, worker, pid, phase, startedAt, at };
}

/**
 * Deploys currently in flight: a `deploy-start` row with no matching `deploy-end` terminal row,
 * started within the last two hours, whose pid is still alive (ISC-73).
 *
 * `rows` is injectable for tests; when omitted, reads recent segments of Replay's `deploy` stream.
 */
export function inFlightDeploys(
  now: Date = new Date(),
  rows?: unknown[],
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): InFlightDeploy[] {
  const nowMs = now.getTime();
  if (Number.isNaN(nowMs)) return [];

  let source: unknown[];
  if (rows !== undefined) {
    source = rows;
  } else {
    // Only segments from yesterday UTC onward can contain a deploy started within two hours.
    const fromDate = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    try {
      source = scan({ streams: ["deploy"], classes: ["system"], fromDate }).rows;
    } catch {
      return [];
    }
  }

  const open = new Map<string, InFlightDeploy>();
  const closed = new Set<string>();
  const keyOf = (pid: number, startedAt: string) => `${pid}\0${startedAt}`;

  for (const raw of source) {
    const r = parseLifecycleRow(raw);
    if (!r) continue;

    if (r.kind === "deploy-start") {
      if (!r.worker || !r.startedAt) continue;
      const key = keyOf(r.pid, r.startedAt);
      if (closed.has(key)) continue;
      open.set(key, {
        worker: r.worker,
        pid: r.pid,
        phase: r.phase ?? INITIAL_DEPLOY_PHASE,
        startedAt: r.startedAt,
        phaseAt: r.at ?? r.startedAt,
      });
      continue;
    }

    if (r.kind === "deploy-phase") {
      if (!r.phase) continue;
      let targetKey: string | undefined;
      if (r.startedAt) {
        const k = keyOf(r.pid, r.startedAt);
        if (open.has(k) && !closed.has(k)) targetKey = k;
      } else {
        for (const [k, v] of open) {
          if (v.pid === r.pid && !closed.has(k)) targetKey = k;
        }
      }
      if (!targetKey) continue;
      const entry = open.get(targetKey)!;
      entry.phase = r.phase;
      if (r.at) entry.phaseAt = r.at;
      if (r.worker) entry.worker = r.worker;
      continue;
    }

    // deploy-end: close the matching run (or any open run for that pid if startedAt was omitted).
    if (r.startedAt) {
      const k = keyOf(r.pid, r.startedAt);
      open.delete(k);
      closed.add(k);
    } else {
      for (const [k, v] of [...open.entries()]) {
        if (v.pid === r.pid) {
          open.delete(k);
          closed.add(k);
        }
      }
    }
  }

  const live: InFlightDeploy[] = [];
  for (const entry of open.values()) {
    const startMs = Date.parse(entry.startedAt);
    if (Number.isNaN(startMs)) continue;
    if (nowMs - startMs > MAX_IN_FLIGHT_MS) continue;
    if (!isPidAlive(entry.pid)) continue;
    live.push(entry);
  }

  live.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.pid - b.pid));
  return live;
}

/**
 * Sum top-level phase timings from a `deploys.jsonl` `timings` object.
 * Sub-timings prefixed with `"stage: "` are already counted inside `"stage (upload, hidden test, promote)"`
 * and must be skipped so stage time is not double-counted.
 */
function totalTimingSeconds(timings: unknown): number | null {
  if (!isRecord(timings)) return null;
  let sum = 0;
  let count = 0;
  for (const [k, v] of Object.entries(timings)) {
    // The time before Airlock started is the caller's build (AirlockBudget); the in-flight row starts with Airlock, so its ETA leaves it out.
    if (k === "before Airlock (build)") continue;
    if (k.startsWith("stage: ")) continue;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      sum += v;
      count++;
    }
  }
  return count > 0 && sum > 0 ? Math.round(sum * 10) / 10 : null;
}

/**
 * Median total seconds of `worker`'s last clean deploys in `MEMORY/STATE/deploys.jsonl`.
 * Returns `null` when fewer than 3 clean deploys with timings exist.
 */
export function etaSeconds(worker: string, ledgerPath?: string): number | null {
  if (typeof worker !== "string" || worker.trim().length === 0) return null;
  const path = ledgerPath ?? lifeosPath("MEMORY", "STATE", "deploys.jsonl");
  if (!existsSync(path)) return null;

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }

  const durations: number[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      entry = parsed;
    } catch {
      continue;
    }
    if (entry.worker !== worker) continue;
    if (entry.cfExit !== 0) continue;
    if (Array.isArray(entry.secretsLost) && entry.secretsLost.length > 0) continue;
    if (isRecord(entry.stage)) {
      if (entry.stage.rolledBack) continue;
      if (entry.stage.direct) continue;
    }
    const secs = totalTimingSeconds(entry.timings);
    if (secs !== null) durations.push(secs);
  }

  if (durations.length < ETA_MIN_SAMPLES) return null;
  const recent = durations.slice(-ETA_WINDOW).sort((a, b) => a - b);
  const mid = Math.floor(recent.length / 2);
  const med = recent.length % 2 === 1 ? recent[mid]! : (recent[mid - 1]! + recent[mid]!) / 2;
  return Math.round(med * 10) / 10;
}
