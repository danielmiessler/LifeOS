// Normalize env path vars Claude Code may inject unexpanded (LifeOS#1404).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * Evals — Pulse module surfacing standing eval-suite status for the dashboard.
 *
 * Reads MEMORY/STATE/Evals-Results/<suite>/latest.json (written by EvalRunner /
 * ConfigEvalOnChange) and returns each suite's headline pass^k, mean score,
 * pass/regress state, last-run time, and per-case breakdown. Pure file reads,
 * no polling — cheap enough to read on request.
 *
 * Route: GET /api/evals → { suites: [...], ts }; with configured:false and a reason while no suite has ever run here.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { homedir } from "node:os";
import { lifeosDirFor } from "../../TOOLS/Paths";

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = lifeosDirFor(process.env, HOME);
const RESULTS_DIR = join(LIFEOS_DIR, "MEMORY", "STATE", "Evals-Results");
const NON_SUITE_STORES = new Set(["experiments", "visual-rubric", "fabric-duels"]);

interface SuiteStatus {
  suite: string;
  type: string;
  status: "ok" | "no-verdict" | "unreadable";
  reason?: string;
  passed: boolean | null;
  score: number | null;
  pass_to_k: number | null;
  pass_at_k: number | null;
  summary: string;
  ts: string | null;
  cases: { id: string; mean_score: number; pass_to_k: number }[];
}

export const EVALS_UNSET_REASON = "No eval suite has run on this install yet, so there are no results to show.";

function newestRun(dir: string): { verifier_unavailable?: boolean; ts?: string; type?: string } | null {
  try {
    // EvalRunner names both regular and preflight runs with their start time in milliseconds.
    const newest = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^run_\d+_/.test(entry.name))
      .map(({ name }) => ({ name, started: Number(name.split("_")[1]) }))
      .sort((a, b) => b.started - a.started)[0];
    return newest ? JSON.parse(readFileSync(join(dir, newest.name, "run.json"), "utf-8")) : null;
  } catch {
    return null;
  }
}

function unavailableSuite(suite: string, status: "no-verdict" | "unreadable", reason: string): SuiteStatus {
  return { suite, type: "regression", status, reason, passed: null, score: null, pass_to_k: null, pass_at_k: null, summary: "", ts: null, cases: [] };
}

function readSuites(): SuiteStatus[] {
  if (!existsSync(RESULTS_DIR)) return [];
  const out: SuiteStatus[] = [];
  for (const entry of readdirSync(RESULTS_DIR, { withFileTypes: true })) {
    const { name } = entry;
    if (!entry.isDirectory() || name.startsWith("__") || name.startsWith(".") || NON_SUITE_STORES.has(name)) continue;
    const dir = join(RESULTS_DIR, name);
    try {
      const j = JSON.parse(readFileSync(join(dir, "latest.json"), "utf-8"));
      if (!j || typeof j !== "object" || Array.isArray(j) || typeof j.passed !== "boolean") {
        throw new Error("invalid latest.json");
      }
      out.push({
        suite: j.suite ?? name,
        type: j.type ?? "regression",
        status: "ok",
        passed: j.passed,
        score: Number(j.score ?? 0),
        pass_to_k: Number(j.pass_to_k ?? 0),
        pass_at_k: Number(j.pass_at_k ?? 0),
        summary: String(j.summary ?? ""),
        ts: typeof j.ts === "string" ? j.ts : null,
        cases: Array.isArray(j.cases)
          ? j.cases.map((c: Record<string, unknown>) => ({ id: String(c.id), mean_score: Number(c.mean_score ?? 0), pass_to_k: Number(c.pass_to_k ?? 0) }))
          : [],
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        out.push(unavailableSuite(name, "unreadable", "Could not read a suite result from latest.json."));
        continue;
      }
      const run = newestRun(dir);
      const reason = run?.verifier_unavailable === true ? "Verifier unavailable in the newest run." : "No verdict recorded in latest.json.";
      const row = unavailableSuite(name, "no-verdict", reason);
      if (typeof run?.type === "string") row.type = run.type;
      if (typeof run?.ts === "string") row.ts = run.ts;
      out.push(row);
    }
  }
  // Newest run first.
  return out.sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? ""));
}

export function health(): { status: string; details?: Record<string, unknown> } {
  const suites = readSuites();
  const details = { suites: suites.length, ok: 0, "no-verdict": 0, unreadable: 0 };
  for (const suite of suites) details[suite.status]++;
  return { status: details.unreadable ? "degraded" : "ok", details };
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (req.method !== "GET" || pathname !== "/api/evals") return null;
  const suites = readSuites();
  const ran = existsSync(RESULTS_DIR);
  // Never set up (Pulse ISA F67): no results directory means no suite has ever run on this install. A directory that
  // exists and holds no suite is set up and empty. The flag sits beside the existing body.
  const body = { ...(ran ? {} : { configured: false, reason: EVALS_UNSET_REASON }), suites, ts: ran ? statSync(RESULTS_DIR).mtime.toISOString() : null };
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}
