/**
 * HillClimb Pulse module (Pulse ISA F35): climbs, hills and ideas behind /hillclimb.
 *
 * HillClimb owns everything this shows: the climb ledger, the survey of hills and each climb's idea generations;
 * the Upgrades store owns the records HillClimb filed, and Review owns the decision on them. This module only reads:
 *   GET /api/hillclimb → { generatedAt, climbs[], hills{}, ideas{}, counts }
 *
 * The ledger, the idea generations and the open HillClimb records are read with HillClimb's and Upgrades' own functions
 * in a child process (hillclimb-read.ts) at most every 30 s; the survey runs as `HillClimb.ts survey --json` in another
 * child at most every 10 minutes. A request serves the last snapshot, so it never waits on either (ISC-691). Nothing
 * here writes.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { bestValue, budgetState, ledgerDir, plateau, type Climb, type loadExperiments } from "../../../skills/HillClimb/Tools/HillClimb.ts";

const noStore = { "Cache-Control": "no-store" };
const HC_TOOL = join(import.meta.dir, "../../../skills/HillClimb/Tools/HillClimb.ts");
const LEDGER_TTL_MS = 30_000;
export const SURVEY_TTL_MS = 10 * 60_000;
const SURVEY_TIMEOUT_MS = 90_000;
const FOLDED_SOURCE = "upgrades:applied-unverified";
const IDEAS_KEEP = 80;
/** An open climb with no baseline or experiment this many days reads idle, never as quietly running. */
export const IDLE_DAYS = 14;
const clip = (s: unknown, n: number) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

type Exp = ReturnType<typeof loadExperiments>[number];
export interface Proposal { id: string; hypothesis: string; kind?: string | null; origin?: string | null; p?: number | null }
export interface Generation { generation: number; at?: string; proposals: Proposal[] }
export interface Hill { score: number; type: string; target: string; workflow: string; source: string; evidence: string }

export interface PointView { n: number; at: string; value: number | null; train: number | null; kept: boolean; kind: string | null; origin: string | null; hypothesis: string }
export interface ClimbView {
  id: string; status: Climb["status"]; lastAt: string; idleDays: number; type: string; target: string; why: string; metric: string; direction: "higher" | "lower";
  created: string; closedAt: string | null;
  baseline: number | null; best: number | null; noise: number | null; ceiling: number | null;
  experiments: number; kept: number; series: PointView[];
  budget: { limit: number | null; used: number; left: number | null } | null;
  stop: { reason: string; note: string | null } | null;
  /** ISC-694: true only when HillClimb's own win rule recorded a win. */
  win: boolean;
  /** "verified" only when HillClimb recorded a before-and-after check; a closed climb without one is "unchecked". */
  check: "open" | "verified" | "unchecked";
  needs: string | null;
}

/** One climb as the page draws it, from the ledger alone (ISC-690, ISC-694). */
export function climbView(c: Climb, exps: Exp[], nowMs = Date.now()): ClimbView {
  const kept = exps.filter((e) => e.kept).length;
  let best: number | null = null;
  try { best = c.baseline ? bestValue(c, exps) : null; } catch { best = null; }
  let budget: ClimbView["budget"] = null;
  if (c.budget?.experiments != null) {
    try { const b = budgetState(c, exps) as { experiments?: { limit: number; used: number; left: number } }; budget = b.experiments ? { limit: b.experiments.limit, used: b.experiments.used, left: b.experiments.left } : null; } catch { budget = null; }
  }
  let needs: string | null = null;
  const lastAt = [c.baseline?.at, ...exps.map((e) => e.at)].filter(Boolean).sort().pop() ?? c.created;
  const idleDays = Math.floor((nowMs - Date.parse(lastAt)) / 86400_000);
  if (c.status === "open") {
    if (!c.baseline) needs = "Needs a baseline";
    else if (idleDays >= IDLE_DAYS) needs = `Idle ${idleDays} days: resume or close`;
    else if (exps.length) {
      try { const p = plateau(exps, 3, c.stalls ?? []); needs = p.widen ? "Try other kinds of change" : p.plateaued ? "Plateaued: close or widen" : null; } catch { needs = null; }
    }
  }
  const stop = c.result?.stop ? { reason: String(c.result.stop.reason), note: c.result.stop.note ? clip(c.result.stop.note, 400) : null } : null;
  return {
    id: c.id, status: c.status, lastAt, idleDays, type: c.type, target: clip(c.target, 200), why: clip(c.why, 300), metric: clip(c.metric.name, 200), direction: c.metric.direction,
    created: c.created, closedAt: c.closed_at,
    baseline: c.baseline?.value ?? null, best, noise: c.noise?.value ?? null, ceiling: c.ceiling ?? null,
    experiments: exps.length, kept,
    series: exps.map((e) => ({ n: e.n, at: e.at, value: typeof e.value === "number" ? e.value : null, train: typeof e.train === "number" ? e.train : null, kept: !!e.kept, kind: e.kind ?? null, origin: e.origin ?? null, hypothesis: clip(e.hypothesis, 220) })),
    budget, stop,
    win: c.result?.win?.is === true,
    check: c.status === "verified" || c.verify?.verdict === "improved" ? "verified" : c.status === "open" ? "open" : "unchecked",
    needs,
  };
}

/** Proposals no experiment carried, newest generation first (ISC-692). */
export function untestedProposals(climbId: string, target: string, status: string, gens: Generation[], exps: Exp[]) {
  const tested = new Set(exps.map((e) => e.proposal).filter(Boolean) as string[]);
  const testedHyp = new Set(exps.map((e) => clip(e.hypothesis, 400).toLowerCase()));
  const out: Array<{ climb: string; target: string; climbStatus: string; generation: number; id: string; hypothesis: string; kind: string | null; origin: string | null; p: number | null }> = [];
  for (const g of [...gens].sort((a, b) => b.generation - a.generation)) {
    for (const p of g.proposals ?? []) {
      if (!p?.id || tested.has(p.id) || testedHyp.has(clip(p.hypothesis, 400).toLowerCase())) continue;
      out.push({ climb: climbId, target, climbStatus: status, generation: g.generation, id: p.id, hypothesis: clip(p.hypothesis, 600), kind: p.kind ?? null, origin: p.origin ?? null, p: typeof p.p === "number" ? p.p : null });
    }
  }
  return out;
}

/** The survey as the page draws it: every hill but the applied-unverified upgrades, which fold into one count (ISC-691). */
export function foldHills(hills: Hill[]) {
  const folded = hills.filter((h) => h.source === FOLDED_SOURCE);
  return { list: hills.filter((h) => h.source !== FOLDED_SOURCE).map((h) => ({ ...h, evidence: clip(h.evidence, 320), target: clip(h.target, 160) })), unverifiedUpgrades: folded.length };
}

export interface ReviewIdea { id: string; claim: string; status: string; created: string; target: string | null }

export function buildStatus(input: { climbs: Array<{ climb: Climb; exps: Exp[]; gens: Generation[] }>; survey: { at: string | null; since: string | null; hills: Hill[]; unavailable: Array<{ source: string; reason: string }>; error: string | null; loading: boolean }; review: ReviewIdea[] }, nowMs = Date.now()) {
  const climbs = input.climbs.map(({ climb, exps }) => climbView(climb, exps, nowMs)).sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || (b.closedAt ?? b.created).localeCompare(a.closedAt ?? a.created));
  const proposals = input.climbs.flatMap(({ climb, exps, gens }) => untestedProposals(climb.id, clip(climb.target, 160), climb.status, gens, exps))
    .sort((a, b) => (a.climbStatus === "open" ? 0 : 1) - (b.climbStatus === "open" ? 0 : 1) || (b.p ?? 0) - (a.p ?? 0));
  const hills = foldHills(input.survey.hills);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    climbs,
    hills: { at: input.survey.at, since: input.survey.since, loading: input.survey.loading, error: input.survey.error, unavailable: input.survey.unavailable, list: hills.list, unverifiedUpgrades: hills.unverifiedUpgrades },
    ideas: { review: input.review, proposals: proposals.slice(0, IDEAS_KEEP), proposalsTotal: proposals.length },
    counts: {
      running: climbs.filter((c) => c.status === "open").length, idle: climbs.filter((c) => c.status === "open" && c.idleDays >= IDLE_DAYS).length, closed: climbs.filter((c) => c.status !== "open").length,
      experiments: climbs.reduce((s, c) => s + c.experiments, 0), kept: climbs.reduce((s, c) => s + c.kept, 0),
      wins: climbs.filter((c) => c.win).length, unchecked: climbs.filter((c) => c.check === "unchecked").length,
      hills: hills.list.length, ideas: proposals.length + input.review.length,
    },
  };
}

// ── ledger and review, read in a child process ────────────────────────────────────────────────────────────────────
const READ_CHILD = join(import.meta.dir, "hillclimb-read.ts");
let ledger: { at: number; climbs: Array<{ climb: Climb; exps: Exp[]; gens: Generation[] }>; review: ReviewIdea[]; error: string | null } = { at: 0, climbs: [], review: [], error: null };
let ledgerBusy = false;
async function refreshLedger() {
  if (ledgerBusy || Date.now() - ledger.at < LEDGER_TTL_MS) return;
  ledgerBusy = true;
  try {
    const p = Bun.spawn([process.execPath, READ_CHILD], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), SURVEY_TIMEOUT_MS);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(timer);
    if (code !== 0) { ledger = { ...ledger, at: Date.now(), error: `ledger reader exited ${code}` }; return; }
    const j = JSON.parse(out) as { climbs: typeof ledger.climbs; review: ReviewIdea[] };
    ledger = { at: Date.now(), climbs: j.climbs, review: j.review, error: null };
  } catch (e) { ledger = { ...ledger, at: Date.now(), error: clip((e as Error).message, 200) }; }
  finally { ledgerBusy = false; }
}

// ── survey, in a child process ────────────────────────────────────────────────────────────────────────────────────
let survey: { at: string | null; since: string | null; hills: Hill[]; unavailable: Array<{ source: string; reason: string }>; error: string | null } = { at: null, since: null, hills: [], unavailable: [], error: null };
let surveyAt = 0, surveyBusy = false;
async function refreshSurvey() {
  if (surveyBusy || Date.now() - surveyAt < SURVEY_TTL_MS) return;
  surveyBusy = true;
  try {
    const p = Bun.spawn([process.execPath, HC_TOOL, "survey", "--top", "1000", "--json"], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), SURVEY_TIMEOUT_MS);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(timer);
    if (code !== 0) { survey = { ...survey, error: `survey exited ${code}` }; return; }
    const j = JSON.parse(out) as { since: string; hills: Hill[]; unavailable: Array<{ source: string; reason: string }> };
    survey = { at: new Date().toISOString(), since: j.since, hills: j.hills ?? [], unavailable: j.unavailable ?? [], error: null };
  } catch (e) { survey = { ...survey, error: clip((e as Error).message, 200) }; }
  finally { surveyAt = Date.now(); surveyBusy = false; }
}

export const NEVER_CLIMBED_REASON = "No climb has been started on this install yet, so there are no experiments or ideas to show.";

/**
 * Never set up (Pulse ISA F67, ISC-1327): HillClimb's ledger directory does not exist, the ledger read found no climb and
 * no filed idea, and the read itself did not fail. A ledger that exists with every climb closed or removed is set up.
 */
export function neverClimbed(read: { climbs: readonly unknown[]; review: readonly unknown[]; error: string | null; at: number }, dir = ledgerDir()): boolean {
  return read.at > 0 && !read.error && read.climbs.length === 0 && read.review.length === 0 && !existsSync(dir);
}

async function status() {
  if (ledger.at === 0) await refreshLedger(); // the first read after a start waits once; every later one serves the last snapshot
  else void refreshLedger();
  void refreshSurvey();
  // Beside the existing body, never replacing it.
  const unset = neverClimbed(ledger) ? { configured: false, reason: NEVER_CLIMBED_REASON } : {};
  return { ...unset, ...buildStatus({ climbs: ledger.climbs, survey: { ...survey, loading: survey.at === null && !survey.error }, review: ledger.review }), ...(ledger.error ? { errors: { ledger: ledger.error } } : {}) };
}

export function start() { void refreshLedger(); void refreshSurvey(); }

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/hillclimb")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  if (pathname === "/api/hillclimb" || pathname === "/api/hillclimb/") return Response.json(await status(), { headers: noStore });
  return null;
}

export function health(): { running: boolean } { return { running: true }; }
