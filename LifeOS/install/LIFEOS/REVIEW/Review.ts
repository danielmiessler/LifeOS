#!/usr/bin/env bun
/**
 * Review — LifeOS reviews itself daily, weekly and monthly, and asks the principal for at most three
 * decisions a week. Recommend-only: it writes LIFEOS/USER/REVIEW/ and the Vigil outbox, and files
 * one Upgrades record when the principal says yes. The daily run also links each recent complaint in the Errata ledger
 * to the first later commit of its own session (links.commit, a candidate answer that never sets fixed; F22). ISA: LIFEOS/REVIEW/ISA.md (maintainer-side, not shipped).
 *
 * Usage:
 *   bun Review.ts daily   [--json]          instruments, control chart, new clusters, due watches
 *   bun Review.ts weekly  [--json] [--dry-run]  pool every generator, rank, one model call, cap 3
 *   bun Review.ts rank    [--json] [--dry-run] [--force]  hourly: the queue's top 30 by impact, one model call (F16)
 *   bun Review.ts monthly [--json]          score predictions, scorecard, label batch, fire drill, trend
 *   bun Review.ts list    [--json]          open recommendations
 *   bun Review.ts decide <id> y|n [--note "…"]
 *   bun Review.ts ask <upgrade-id> --question Q --why W [--plan]   (--plan: the answer needs a must-ask or plan-hold step)
 *   bun Review.ts label <exchange-id> y|n   y = the detector was right
 *   bun Review.ts watches [--json]          registered before/after watches
 *   bun Review.ts watch add <id> --cut <ISO> --days N --label "…" [--metric m[:k=v]]... [--ref <Upgrades id|Ledger id>]...
 *   bun Review.ts status --json             everything /review shows, with as-of times
 *   bun Review.ts sources [--json]          every producer the weekly pool reads (sources.json), each ok, missing or unwired; exit 1 when one has no reader wired
 *   bun Review.ts budgets [--json]          read-only: the daily time-budget section (F19) without filing a decision
 *   bun Review.ts complaints [--json] [--days N]   read-only: where every complaint the principal made stands, with the anger series (F22, Journey.ts)
 *   bun Review.ts proofs [--all] [--json]   read-only: each applied change's proof state (proved, provable, owed with its reason)
 *   bun Review.ts prove <id> [--miss <ERR-id|session:turn>] [--kind turn-replay|regression|escape-replay]
 *        turn-replay:   (--fix <file> | --fix-append <file>) (--expect <re> | --refute <re>)... [--k 5] [--model id] [--reply-miss]
 *        regression:    --test <file> --name <case carrying the miss id> --pre-fix <commit> [--fixed <commit, default HEAD>] [--repo <path>]
 *        escape-replay: --file <watched path> --case <recorded-escapes id naming the miss in its source> [--k 4+] [--pre-fix <rev>] [--fixed <rev>]
 *      runs the miss unfixed and fixed (regression arms on sandboxed archives of both commits), writes the run as
 *      evidence under LIFEOS/USER/REVIEW/proofs/, and asks Upgrades' gate to verify from that evidence (F18). Without
 *      the inputs its door needs it says what is missing; a record that cannot be replayed reads `proof: owed (<reason>)`.
 *      Exit 1 when a proof run failed. Limits are stated in Proof.ts.
 * Exit: 0 ok (alarms and model failures reach the principal as Review events, not as exit codes) · 1 crash or refused · 2 usage.
 *
 * @version 1.2.0.0
 *
 * Uses Assay's judgment layer (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { getClaudeDir, lifeosPath } from "../TOOLS/Paths";
import { invariant, InvariantViolation } from "../TOOLS/Invariant";
import { defaultRepos, mdePct, suspects, type Suspect } from "../TOOLS/ChangeImpact";
import { addUpgrade, appendNote, expireSweep, isAnswerRef, listUpgrades, setStatus } from "../TOOLS/Upgrades";
import { liveProveDeps, proofState, proofSummary, prove, proveDue, readProofLog, type DueResult, type ProofKindName, type ProveOpts } from "./Proof";
import { budgetFor, budgetLines, budgetReport, loadBudgetConfig, loadTimedAsks, MIN_TIMED_ASKS, skillFrontmatter, timeBudgetRec, type BudgetReport, type TimedAsk } from "./TimeBudget";
import { emitVigilEvent, vigilEvent as event, type VigilEvent } from "../TOOLS/lib/VigilOptional";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { vigilStatePath } from "../TOOLS/lib/VigilOptional";
import { loadQuestions } from "../SOCRATES/Registry";
import { appendJsonl, loadRecs, readJson, readJsonl, reviewPath, saveRecs, writeJson, type Rec, type Remeasure } from "./Store";
import { checkSources, loadAdvocateRecs, loadProducers, readAdvocateRecs, readAuditProposals, readHypotheses, readIdealState, readJsonlSource, readOk, readSocratesOpen, readTriageClusters, readV4Recs, readVigilRecs, unread } from "./Sources";
import { doctrineHealth, exchangesHealth, flowHealth, glanceHealth, healthChanges, jobHealth, LEARNING_JOBS, type ComplaintFlow, type Instrument, type InstrumentState, type Job, type LastRun } from "./Health";
import { journey, linkSessionCommits, promoteDirectives, STAGE_LABEL, STAGES } from "./Journey";
import { ledgerEvidence, type WorkflowEvidence } from "../WORKFLOWS/engine/ledger";
import { ALGORITHM_HOME, doctrineRefusal } from "../TOOLS/DoctrineCheck";
import { asOf, compare, errataDir, isMetric, loadData, measure, WORSE, type Data, type MetricId } from "./Metrics";
import { controlChart, dailySeries, newClusters, type Alarm } from "./Watch";
import { rankQueue } from "./Rank";
import { applyCooldown, buildPrompt, COOLDOWN_DAYS, dedupe, deletionCandidate, expire, gate, HANDBACK_DAYS, ideaDecision, MAX_OPEN_CHANGES, MAX_OPEN_ROLLBACKS, poolWithSources, rank, takesDecisionSlot, whatWorked, type MdeFor, type PoolSources, type RawRec, type SourceKey, type SourceStat, type UpgradeLike } from "./Weekly";
import { classTrend, detectorAgreement, fireDrill, labelBatch, scorecard, scoreRec, type LabelBatch } from "./Monthly";

const DAY = 86_400_000;

export interface Deps {
  now: () => Date;
  data: () => Data;
  emit: (e: VigilEvent) => void;
  lastRun: (job: Job) => LastRun | null;
  glanceStatus: () => string;
  suspects: (since: string, until: string) => Suspect[];
  pool: PoolSources;
  infer: (system: string, user: string) => Promise<{ success: boolean; parsed?: unknown; error?: string }>;
  upgrades: () => UpgradeLike[];
  fileUpgrade: (rec: Rec) => string;
  /** An idea decision's answer lands on the Upgrades record it came from: yes accepts it, no rejects it. */
  settleUpgrade: (id: string, yes: boolean, note: string) => { ok: boolean; reason?: string };
  /** Whether `skills/<name>/` exists, so a skill-targeted change also gets that skill's complaint rate watched. */
  skillExists: (name: string) => boolean;
  /**
   * Writes a measured watch's verdict onto the Upgrades record it names as a note, never as a status: only a proof
   * moves a record to verified (ISC-119, ISC-120; superseded ISC-103).
   */
  noteUpgrade: (id: string, note: string) => { ok: boolean; reason?: string };
  /** The last 7 days of finished asks from Replay's timing, each attributed to the skill that served it (F19). */
  timedAsks: () => TimedAsk[];
  /** Expires Upgrades records past their TTL and returns how many (ISC-248). Optional so fixtures can leave it out. */
  expireUpgrades?: () => number;
  /** Links each recent complaint to the first later commit of its own session (Journey, ISC-257). Optional so fixtures can leave it out. */
  linkCommits?: () => { linked: number; checked: number };
  /** Files the Upgrades record for each standing directive still unanswered after 48 hours (Journey, ISC-268). Optional so fixtures can leave it out. */
  promoteDirectives?: () => { filed: number; checked: number };
  /** The principal's complaints in the window and the share with any answer (Journey, ISC-260). Optional so fixtures can leave it out. */
  complaints?: () => ComplaintFlow;
}

// ── Live dependencies ───────────────────────────────────────────────────────

function lastAgentJob(id: string): LastRun | null {
  const rows = readJsonl<{ ts: string; event: string; status?: string; error?: string }>(lifeosPath("USER", "MEMORY", "STATE", "agent-jobs", `${id}.jsonl`)).filter((r) => r.event === "run_end");
  const r = rows.at(-1);
  return r ? { ts: r.ts, ok: r.status === "ok", detail: r.error } : null;
}

/**
 * A workflow's newest finished run, from the runs ledger's own evidence index (Workflows' ledgerEvidence), which reads only
 * the lines appended since its last call. The ledger runs to hundreds of MB, so it is never read whole here; the evidence
 * map is read once per liveDeps instance and shared by every watched job.
 */
export function lastWorkflow(id: string, evidence: () => Map<string, WorkflowEvidence>): LastRun | null {
  const r = evidence().get(id);
  return r ? { ts: r.last_finished_at, ok: r.last_status === "succeeded", detail: r.last_status } : null;
}

/** The Upgrades records directory (Upgrades.ts storePaths): the queue has no reader result of its own, so presence is checked here. */
const upgradesRecordsDir = () => join(process.env.LIFEOS_UPGRADES_DIR || lifeosPath("MEMORY", "UPGRADES"), "records");

/** The live deps with the record-backed pool sources read first: the advocate's recommendations come from the cloud record (Replay migration ISA ISC-179). */
export async function withRecord(deps: Deps, load = loadAdvocateRecs): Promise<Deps> {
  const advocate = await load();
  return { ...deps, pool: { ...deps.pool, vigilAdvocate: () => advocate } };
}

export function liveDeps(): Deps {
  let cached: Data | null = null;
  let runs: Map<string, WorkflowEvidence> | null = null;
  const runsPath = lifeosPath("MEMORY", "STATE", "workflows", "runs.jsonl");
  const evidence = () => (runs ??= existsSync(runsPath) ? ledgerEvidence(runsPath).by : new Map());
  const root = getClaudeDir();
  return {
    now: () => new Date(),
    data: () => (cached ??= loadData()),
    emit: (e) => { emitVigilEvent(e); },
    lastRun: (job) => (job.kind === "agent-job" ? lastAgentJob(job.id) : lastWorkflow(job.id, evidence)),
    glanceStatus: () => { try { return execFileSync("bun", [join(root, "LIFEOS/ASSAY/Assay.ts"), "status"], { encoding: "utf8", timeout: 60_000 }); } catch { return ""; } },
    suspects: (since, until) => suspects(defaultRepos(), since, until),
    pool: {
      upgrades: () => (existsSync(upgradesRecordsDir()) ? readOk(listUpgrades() as unknown as UpgradeLike[]) : unread(`missing: ${upgradesRecordsDir()}`)),
      idealRecs: () => readIdealState(join(process.env.HOME ?? "", ".local/state/lifeos/ideal-state/recommendations.json"), join(process.env.HOME ?? "", ".local/state/lifeos/ideal-state/reconcile.json")),
      v4Recs: () => readV4Recs(join(lifeosPath("USER", "ERRATA"), "v4")),
      // A survey that fails or answers without a hills list is unread; poolWithSources records the error.
      hills: () => {
        const out = JSON.parse(execFileSync("bun", [join(root, "skills/HillClimb/Tools/HillClimb.ts"), "survey", "--top", "15", "--json"], { encoding: "utf8", timeout: 120_000 })) as { hills?: unknown };
        if (!Array.isArray(out.hills)) throw new Error("HillClimb survey answered without a hills list");
        return out.hills as never;
      },
      alarms: () => readJsonlSource(reviewPath("alarms.jsonl")),
      auditProposals: () => readAuditProposals(process.env.ERRATA_AUDIT_DIR || join(errataDir(), "audit")),
      triageClusters: () => readTriageClusters(join(errataDir(), "reports")),
      socrates: () => readSocratesOpen(process.env.SOCRATES_FINDINGS ?? lifeosPath("USER", "SOCRATES", "findings.jsonl"), loadQuestions),
      hypotheses: () => readHypotheses(lifeosPath("MEMORY", "WISDOM", "FRAMES", "_hypotheses"), new Date()),
      modelAdvisor: () => readVigilRecs(vigilStatePath("outbox.jsonl"), "model-advisor"),
      shadowExpiry: () => readVigilRecs(vigilStatePath("outbox.jsonl"), "shadow-expiry"),
      vigilAdvocate: () => readAdvocateRecs(),
    },
    infer: async (system, user) => {
      const { inference } = await import("../TOOLS/Inference");
      const res = await inference({ systemPrompt: system, userPrompt: user, level: "high", expectJson: true, vendor: "openai", allowVendorFallback: false, timeout: 300_000 });
      return { success: res.success, parsed: res.parsed, error: res.error };
    },
    upgrades: () => listUpgrades() as unknown as UpgradeLike[],
    noteUpgrade: (id, note) => appendNote(id, `${new Date().toISOString()} — note: ${note.replace(/\s+/g, " ").trim()}`),
    timedAsks: () => loadTimedAsks(new Date()),
    expireUpgrades: () => expireSweep(),
    linkCommits: () => linkSessionCommits(),
    promoteDirectives: () => promoteDirectives(),
    complaints: () => { const j = journey({ limit: 0 }); return { total: j.total, answered_rate: j.answered_rate, window_days: j.window_days }; },
    settleUpgrade: (id, yes, note) => setStatus(id, yes ? "accepted" : "rejected", { note }),
    skillExists: (name) => existsSync(join(root, "skills", name)),
    fileUpgrade: (rec) => {
      const pred = rec.prediction ? `Prediction: ${rec.prediction.metric}${rec.prediction.args ? ` ${JSON.stringify(rec.prediction.args)}` : ""} ${rec.prediction.direction} ${rec.prediction.size_pct}% by ${rec.prediction.due} (p ${rec.prediction.p})` : "No prediction (deletion)";
      const res = addUpgrade({ claim: rec.title, source: "review", recommendation: rec.change, target_surface: rec.target, current_state: pred, evidence: [`review:${rec.id}`, ...rec.evidence], answers: rec.evidence.filter(isAnswerRef) });
      invariant(!!res.id, `Upgrades record filed for ${rec.id}: ${res.reason ?? ""}`);
      setStatus(res.id, "accepted", { note: `Principal: y on Review ${rec.id}` });
      return res.id;
    },
  };
}

/**
 * Every Review event passes here, so this is where its text is made safe for Vigil. Vigil refuses any
 * event whose title, ref or key carries a long unbroken run or a token prefix, and refusal loses the
 * event. Ids, labels and class names come from records and watch files, so each such run is shortened
 * to its head plus a hash of the whole (a long id in a watch ref can crash a scheduled run).
 */
const TOKENISH = /\b(?:sk|pk|ghp|glpat|csk)-|[A-Za-z0-9_+\/=.~-]{24,}/gi;
const safe = (text: string): string => text.replace(TOKENISH, (m) => m.length < 24 ? m.replace("-", "\u2010") : `${m.slice(0, 8).replace(/-/g, "\u2010")}…${createHash("sha256").update(m).digest("hex").slice(0, 6)}`);
const ev = (ref: string, state: string, severity: VigilEvent["severity"], title: string, summary: string, occurrence?: string) =>
  event("review", safe(ref), state, severity, safe(title), safe(summary), "infra", null, occurrence === undefined ? undefined : safe(occurrence));

// ── Daily ───────────────────────────────────────────────────────────────────

/**
 * A before/after watch on a landed change. `refs` names the Upgrades record ids and Ledger ids it measures:
 * /review joins an applied change to a watch only on exact equality of a ref, or the watch id, to the
 * record id or Ledger id (ISC-69). `rollback_held` is when a worse verdict found the decision cap full.
 */
export interface WatchDef { id: string; label: string; cut: string; days: number; metrics: Array<{ metric: MetricId; args?: Record<string, string> }>; refs?: string[]; result?: unknown; rollback_held?: string; cut_source?: CutSource; retired?: { ts: string; reason: string } }

/** Where an auto-registered watch took its cut from: the record's last applied note, or its created time when it has none. Kept out of the label, which people read (ISC-91). */
export type CutSource = "applied note" | "created time";

/** Window, in days, of a watch Review registers for an applied change. */
export const UPGRADE_WATCH_DAYS = 14;
export const UPGRADE_WATCH_PREFIX = "upgrade-";

/**
 * The id of the watch Review registers for an Upgrades record: the prefix, the first 15 characters of the record id,
 * and 6 hex characters of a hash of the whole id. Record ids run to 75 characters, and a watch id lands in Vigil
 * dedup keys and event text, where a long unbroken run is refused as credential-shaped (ISC-85). The full record id
 * stays in the watch's refs, which is what /review joins on.
 */
export function upgradeWatchId(recordId: string): string {
  const head = recordId.slice(0, 15).replace(/[^A-Za-z0-9_.-]/g, "-");
  return `${UPGRADE_WATCH_PREFIX}${head}-${createHash("sha256").update(recordId).digest("hex").slice(0, 6)}`;
}

/** An applied change older than this many days gets no new watch: /review labels it "applied before watches" (ISC-73, ISC-78). */
export const WATCH_REGISTER_DAYS = 28;

/** When a record was applied: the time on its last "applied" note, else its created time (fromNote false). */
export function appliedCut(u: { notes?: string[]; created: string }): { cut: string; fromNote: boolean } {
  const stamp = [...(u.notes ?? [])].reverse().map((n) => /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s+—\s+applied\b/.exec(n)?.[1]).find((t) => t && !Number.isNaN(Date.parse(t)));
  return stamp ? { cut: stamp, fromNote: true } : { cut: u.created, fromNote: false };
}

/** The skill a record's target_surface names (`skills/<Name>/...`) when that skill exists, else null. */
function targetSkill(deps: Deps, surface: string | undefined): string | null {
  for (const m of (surface ?? "").matchAll(/skills\/([A-Za-z0-9_-]+)/g)) if (deps.skillExists(m[1])) return m[1];
  return null;
}

/**
 * ISC-73 (narrowed by F18, see registerUpgradeWatches): a watch for every provable Upgrades record in status applied
 * or verified with a number specific to it, applied within the last 28 days, that no existing watch names. An older change is not watched: its measurement would be the overall complaint
 * rates since, which measure everything else that changed too (/review labels it instead, ISC-78).
 * A watch names a record when its id or one of its refs is the record id, or (for a watch not made here)
 * the record's Ledger id: one Ledger entry can cover several records, so a watch registered here for one
 * record never covers the others. The cut is the time of the record's last "applied" note; with no such
 * note it is the record's created time, and `cut_source` says so; the label is the claim alone (ISC-91). Writes only watches.json, through addWatch,
 * so a second run registers nothing new.
 */
/** More than this many records marked applied inside one hour is a reconciliation sweep, not changes landing (ISC-97). */
export const BURST_MAX = 10;
const HOUR = 3_600_000;

/** Ids of records whose applied time falls in a one-hour window holding more than BURST_MAX applied times. */
export function burstApplied(ups: UpgradeLike[]): Set<string> {
  const times = ups.filter((u) => u.status === "applied" || u.status === "verified")
    .map((u) => ({ id: u.id, t: Date.parse(appliedCut(u).cut) })).filter((x) => !Number.isNaN(x.t)).sort((a, b) => a.t - b.t);
  const out = new Set<string>();
  for (let i = 0, j = 0; j < times.length; j++) {
    while (times[j].t - times[i].t > HOUR) i++;
    if (j - i + 1 > BURST_MAX) for (let k = i; k <= j; k++) out.add(times[k].id);
  }
  return out;
}

/**
 * Since F18 (2026-11-12) a change's verdict comes from a proof on its miss, so no watch is registered per change on
 * system-wide numbers: those stay in the daily control chart, cluster alarm and monthly trend. A change gets a watch
 * only when a number specific to it exists (its skill's complaint rate), as the rollback trigger (ISC-84) and a note,
 * and only when it can be proved at all: a record reading proof owed gets no per-change watch (ISC-121).
 */
export function registerUpgradeWatches(deps: Deps): string[] {
  const registered: string[] = [];
  const named = (ws: WatchDef[]) => new Set(ws.flatMap((w) => [w.id, ...(w.refs ?? [])]));
  const ups = deps.upgrades();
  const burst = burstApplied(ups);
  const log = readProofLog();
  for (const u of ups) {
    if (u.status !== "applied" && u.status !== "verified") continue;
    if (burst.has(u.id)) continue;
    const ps = proofState(u, log).state;
    if (ps === "owed" || ps === "unproved") continue;
    const skill = targetSkill(deps, u.target_surface);
    if (!skill) continue;
    const existing = readJson<WatchDef[]>(reviewPath("watches.json"), []);
    const ledger = u.ledger_id ? u.ledger_id : null;
    const own = named(existing.filter((w) => !w.id.startsWith(UPGRADE_WATCH_PREFIX)));
    if (named(existing).has(u.id) || (ledger && own.has(ledger))) continue;
    const { cut, fromNote } = appliedCut(u);
    if (Number.isNaN(Date.parse(cut))) continue;
    if (Date.parse(cut) < deps.now().getTime() - WATCH_REGISTER_DAYS * DAY) continue;
    const claim = u.claim.length > 70 ? `${u.claim.slice(0, 67).trimEnd()}...` : u.claim;
    const id = upgradeWatchId(u.id);
    const refs = [u.id, ...(ledger ? [ledger] : [])];
    addWatch({
      id, label: claim, cut, cut_source: fromNote ? "applied note" : "created time", days: UPGRADE_WATCH_DAYS,
      metrics: [{ metric: "skill_complaint_rate", args: { skill } }],
      refs,
    });
    invariant(readJson<WatchDef[]>(reviewPath("watches.json"), []).some((w) => w.id === id && w.refs?.includes(u.id)), `watch ${id} was written with refs naming ${u.id}`);
    registered.push(id);
  }
  return registered;
}

/**
 * Retires the per-change watches Review registered that F18 no longer keeps (ISC-121): one whose record reads proof
 * owed (or verified without a proof), and one that measures only system-wide numbers, which any other change moves.
 * A retired watch keeps its definition, any verdict it already has, and a dated reason; it is never measured, never
 * overdue and never files a rollback. Hand-made watches are left alone. Returns the ids retired this run.
 */
export function retireWatches(ups: UpgradeLike[], now: Date): string[] {
  const all = readJson<WatchDef[]>(reviewPath("watches.json"), []);
  const byId = new Map(ups.map((u) => [u.id, u]));
  const log = readProofLog();
  const out: string[] = [];
  for (const w of all) {
    if (w.retired || !w.id.startsWith(UPGRADE_WATCH_PREFIX)) continue;
    const u = (w.refs ?? []).map((r) => byId.get(r)).find((x) => !!x);
    if (!u) continue;
    const s = proofState(u, log);
    const reason = s.state === "owed" || s.state === "unproved" ? `proof ${s.state}: ${s.reason}`
      : !w.metrics.some((m) => SPECIFIC_METRICS.has(m.metric)) ? "system-wide numbers only: F18 keeps no per-change system-wide watch; the daily control chart, cluster alarm and monthly trend cover them"
      : null;
    if (!reason) continue;
    w.retired = { ts: now.toISOString(), reason };
    out.push(w.id);
  }
  if (out.length) {
    writeJson(reviewPath("watches.json"), all);
    invariant(readJson<WatchDef[]>(reviewPath("watches.json"), []).filter((w) => out.includes(w.id)).every((w) => !!w.retired), "every watch retired this run is stored with its reason");
  }
  return out;
}

/**
 * Wraps deps.emit so a refused or failed event is counted instead of thrown (ISC-86): the day's writes and its run line
 * matter more than any one event. An InvariantViolation is a programmer error and still propagates. The first error's
 * message is kept, truncated; the event itself is never recorded.
 */
function guardEmit(deps: Deps): { deps: Deps; failures: () => { count: number; first?: string } } {
  let count = 0, first: string | undefined;
  const emit = (e: VigilEvent) => {
    try { deps.emit(e); } catch (err) {
      if (err instanceof InvariantViolation) throw err;
      count++;
      first ??= String((err as Error)?.message ?? err).slice(0, 160);
    }
  };
  return { deps: { ...deps, emit }, failures: () => ({ count, first }) };
}

export function daily(rawDeps: Deps) {
  const guard = guardEmit(rawDeps), deps = guard.deps;
  const now = deps.now(), d = deps.data();
  const sources = asOf(d);
  // Records past their TTL expire here every day, not only when a page happens to read the queue (ISC-248).
  let upgradesExpired = 0, expireError: string | undefined;
  try { upgradesExpired = deps.expireUpgrades?.() ?? 0; } catch (e) { if (e instanceof InvariantViolation) throw e; expireError = String((e as Error).message ?? e).slice(0, 200); }
  // Each recent complaint gains the first later commit of its own session as a candidate answer (ISC-257). A fault
  // here is recorded on the run line and never stops the day.
  let commitsLinked: { linked: number; checked: number } | undefined, linkError: string | undefined;
  try { commitsLinked = deps.linkCommits?.(); } catch (e) { if (e instanceof InvariantViolation) throw e; linkError = String((e as Error).message ?? e).slice(0, 200); }
  // After the links land, so a directive whose session followed up is never filed (ISC-268).
  let directives: { filed: number; checked: number } | undefined, directiveError: string | undefined;
  try { directives = deps.promoteDirectives?.(); } catch (e) { if (e instanceof InvariantViolation) throw e; directiveError = String((e as Error).message ?? e).slice(0, 200); }
  // Read after the links land, so today's links count as answers (ISC-260). An unreadable journey reads as no reading.
  let complaints: ComplaintFlow | null = null, complaintsError: string | undefined;
  try { complaints = deps.complaints?.() ?? null; } catch (e) { if (e instanceof InvariantViolation) throw e; complaintsError = String((e as Error).message ?? e).slice(0, 200); }
  // An unreadable Upgrades store must not stop the day's instruments; it only means no new watch today.
  let registered: string[] = [], registerError: string | undefined;
  try { registered = registerUpgradeWatches(deps); } catch (e) { if (e instanceof InvariantViolation) throw e; registerError = String((e as Error).message ?? e).slice(0, 200); }
  // Per-change watches F18 no longer keeps are retired before any is measured, so none of them is evaluated today (ISC-121).
  let retired: string[] = [];
  try { retired = retireWatches(deps.upgrades(), now); } catch (e) { if (e instanceof InvariantViolation) throw e; registerError ??= String((e as Error).message ?? e).slice(0, 200); }
  // A rollback at hand-back age is re-measured before watches file new ones, so a dismissal frees its slot today (ISC-122).
  const remeasured = remeasureStored(now, d);
  // Watches are measured first, so a watch that could not be measured is an instrument fault in the same run.
  const watches = evaluateWatches(deps, now, d);
  // A measured verdict reaches the changes it names as a note, never a status (F18). An unreadable store skips it and
  // reads as a failing loop-flow instrument, never a stopped day (ISC-73).
  let ups: UpgradeLike[] | null = null, upsError = "";
  try { ups = deps.upgrades(); } catch (e) { if (e instanceof InvariantViolation) throw e; upsError = String((e as Error).message ?? e).slice(0, 160); }
  const notes = ups ? noteVerdicts(deps, watches.measured, ups) : { noted: [], failed: {} };
  const log = readProofLog();
  const proofs = ups ? proofSummary(ups.filter((u) => u.status === "applied" || u.status === "verified"), log) : null;
  const budgets = timeBudgets(deps, now);
  const instruments: Instrument[] = [
    ...jobHealth(LEARNING_JOBS, deps.lastRun, now),
    exchangesHealth(sources.exchanges, now),
    ...glanceHealth(deps.glanceStatus(), now),
    ...overdueWatches(readJson<WatchDef[]>(reviewPath("watches.json"), []), watches.failed, now),
    ups ? flowHealth(ups, now, { log, complaints }) : { id: "loop-flow", kind: "data" as const, state: "failing" as const, last: null, detail: `Upgrades store unreadable: ${upsError}` },
    doctrineHealth(join(getClaudeDir(), ALGORITHM_HOME), doctrineRefusal),
  ];
  const prev = readJson<Record<string, InstrumentState>>(reviewPath("health.json"), {});
  const changed = healthChanges(prev, instruments);
  // A dead learning job or data feed blinds every number downstream (high); a noisy Glance caller or a stalled loop is worth knowing, not a page (medium, ISC-107).
  for (const i of changed) deps.emit(ev(`instrument:${i.id}`, i.state, i.state === "ok" ? "info" : i.kind === "glance" || i.id === "loop-flow" ? "medium" : "high", `Review: ${i.id} is ${i.state}`, i.detail));
  writeJson(reviewPath("health.json"), Object.fromEntries(instruments.map((i) => [i.id, i.state])));

  // A stale exchange feed would read as a quiet day, so the chart runs only on fresh data.
  const fresh = instruments.find((i) => i.id === "errata-exchanges")?.state === "ok";
  const series = dailySeries(d.exchanges, d.isFailure, new Date(now.getTime() - DAY), 60);
  const alarms: Array<Alarm & { suspects: Suspect[] }> = [];
  if (fresh) {
    const found = [...controlChart(series), ...newClusters(d.exchanges, d.classOf, now)];
    const sus = found.length ? deps.suspects(new Date(now.getTime() - 2 * DAY).toISOString(), now.toISOString()) : [];
    for (const a of found) {
      const already = readJsonl<Alarm>(reviewPath("alarms.jsonl")).some((x) => x.date === a.date && x.rule === a.rule && x.class === a.class);
      if (already) continue;
      alarms.push({ ...a, suspects: sus.slice(0, 15) });
      appendJsonl(reviewPath("alarms.jsonl"), { ...a, suspects: sus.slice(0, 15).map((s) => `${s.sha} ${s.subject}`) });
      deps.emit(ev(`alarm:${a.rule}${a.class ? `:${a.class}` : ""}`, "fired", "medium", `Review: ${a.rule === "new-cluster" ? "new failure cluster" : "failure rate shifted"}`, `${a.detail}. ${sus.length} behavior commits in the prior 48h.`, a.date));
    }
  }
  const run = {
    ts: now.toISOString(), cadence: "daily", as_of: sources, instruments: instruments.length, changed: changed.length, alarms: alarms.length, watches: watches.measured.length, watches_registered: registered.length, watches_retired: retired.length, ...(registerError ? { watch_register_error: registerError } : {}),
    rollbacks: watches.rollbacks.length, rollbacks_held: watches.held.length, rollbacks_remeasured: remeasured.dismissed.length + remeasured.still_worse.length, rollbacks_dismissed: remeasured.dismissed.length,
    upgrades_expired: upgradesExpired, ...(expireError ? { upgrades_expire_error: expireError } : {}),
    ...(commitsLinked ? { commits_linked: commitsLinked.linked, commits_checked: commitsLinked.checked } : {}), ...(linkError ? { commit_link_error: linkError } : {}),
    ...(directives ? { directives_filed: directives.filed, directives_checked: directives.checked } : {}), ...(directiveError ? { directive_error: directiveError } : {}),
    ...(complaints ? { complaints: complaints.total, complaints_answered_rate: complaints.answered_rate } : {}), ...(complaintsError ? { complaints_error: complaintsError } : {}),
    verdict_notes: notes.noted.length, ...(Object.keys(notes.failed).length ? { verdict_note_failures: Object.keys(notes.failed).length } : {}),
    ...(proofs ? { proofs: proofs.counts } : {}),
    time_budgets: budgets.report ? { asks: budgets.report.asks_timed, attributed: budgets.report.asks_attributed, over: budgets.report.over.length, unbudgeted: budgets.report.unbudgeted.length, filed: budgets.filed?.id ?? null } : { error: budgets.error },
    ...(guard.failures().count ? { emit_failures: guard.failures().count, emit_first_error: guard.failures().first } : {}),
  };
  appendJsonl(reviewPath("runs.jsonl"), run);
  return { run, instruments, changed, series: series.slice(-14), alarms, watches: watches.measured, registered, rollbacks: watches.rollbacks, held: watches.held, remeasured, proofs, time_budgets: budgets };
}

/** Re-measures the stored rollbacks at hand-back age and saves what changed (ISC-122). */
function remeasureStored(now: Date, d: Data): { dismissed: string[]; still_worse: string[] } {
  const store = loadRecs();
  const r = remeasureRollbacks(store.recs, readJson<WatchDef[]>(reviewPath("watches.json"), []), now, d);
  if (r.dismissed.length || r.still_worse.length) saveRecs(store);
  return r;
}

/**
 * The daily time-budget read (F19): every attributed skill over, within or without a budget, and, when a decision slot
 * is free and none is open, one decision for the skill furthest over its budget (ISC-125..127). An unreadable budgets
 * file or timing read is reported in the run line and the output, never a stopped day.
 */
export function timeBudgets(deps: Deps, now: Date, opts: { file?: boolean } = { file: true }): { report?: BudgetReport; lines: string[]; filed?: Rec; error?: string } {
  const cfg = loadBudgetConfig();
  if (!cfg.ok) return { lines: [`time budgets: not read (${cfg.why})`], error: cfg.why };
  let asks: TimedAsk[];
  try { asks = deps.timedAsks(); } catch (e) { if (e instanceof InvariantViolation) throw e; const why = String((e as Error).message ?? e).slice(0, 200); return { lines: [`time budgets: timing unreadable (${why})`], error: why }; }
  const front = skillFrontmatter(getClaudeDir());
  const report = budgetReport(asks, (i) => budgetFor(i, cfg.cfg, front), now);
  if (opts.file === false) return { report, lines: budgetLines(report) };
  const store = loadRecs();
  const open = openDecisions(store.recs, now);
  const reserved = Math.min(pendingRollbacks(readJson<WatchDef[]>(reviewPath("watches.json"), []), store.recs).length, rollbackRoom(open));
  const room = MAX_OPEN_CHANGES - open.length - reserved;
  const recently = (key: string) => store.recs.some((r) => r.key === key && (r.status === "open" || (r.status === "dismissed" && now.getTime() - Date.parse(r.decided ?? r.created) < COOLDOWN_DAYS * DAY)));
  let filed: Rec | undefined;
  if (room > 0 && !open.some((r) => r.kind === "time-budget")) {
    const pick = report.over.filter((i) => i.asks >= MIN_TIMED_ASKS).map((i) => timeBudgetRec(i, now)).find((r) => !recently(r.key));
    if (pick) {
      store.recs.push(pick);
      invariant(openDecisions(store.recs, now).length <= MAX_OPEN_CHANGES, "a time-budget decision keeps open decisions within the cap of three");
      saveRecs(store);
      filed = pick;
      deps.emit(ev("time-budget", "filed", "medium", `Review: ${pick.title.split(";")[0]}`, `${pick.title}. Decide on /review or run: bun LIFEOS/REVIEW/Review.ts list`, now.toISOString().slice(0, 10)));
    }
  }
  return { report, lines: budgetLines(report), ...(filed ? { filed } : {}) };
}

/** Days after its due date a watch not yet measured may wait before it is an alarm. A failed measurement gets none. */
export const WATCH_GRACE_DAYS = 2;

/**
 * A watch past its due date with no verdict is a dead instrument (ISC-64). One whose measurement failed
 * after its due date alarms at once; one the daily run has not reached yet gets WATCH_GRACE_DAYS. As an
 * instrument it rides the health path: one high Vigil event when it goes stale, none while it stays so.
 */
export function overdueWatches(watches: WatchDef[], failed: Record<string, string>, now: Date): Instrument[] {
  return watches.filter((w) => {
    if (w.retired) return false;
    if (w.result) return false;
    const due = Date.parse(w.cut) + w.days * DAY;
    return failed[w.id] ? due <= now.getTime() : due + WATCH_GRACE_DAYS * DAY < now.getTime();
  }).map((w) => {
    const due = new Date(Date.parse(w.cut) + w.days * DAY);
    const late = Math.floor((now.getTime() - due.getTime()) / DAY);
    return { id: `watch:${w.id}`, kind: "data" as const, state: "stale" as const, last: null, detail: `${w.label}: due ${due.toISOString().slice(0, 10)}, ${late} days with no verdict${failed[w.id] ? ` (measuring failed: ${failed[w.id].slice(0, 160)})` : ""}` };
  });
}

interface MeasuredMetric { metric: string; args?: Record<string, string>; change_pct: number | null; mde_pct: number; state: string }
const resultsOf = (w: WatchDef): MeasuredMetric[] => (w.result as { results?: MeasuredMetric[] } | undefined)?.results ?? [];
const worseOf = (w: WatchDef): MeasuredMetric[] => resultsOf(w).filter((r) => isMetric(r.metric) && r.state === WORSE[r.metric]);
/**
 * Metrics that name one skill, class or rule. complaint_rate, failure_rate and turn_corrections count the whole system,
 * so they move with everything else that landed in the window and say nothing about one change (ISC-84).
 */
export const SPECIFIC_METRICS: ReadonlySet<string> = new Set(["skill_complaint_rate", "class_rate", "rule_breaks"]);
/** The worse numbers that can justify a rollback decision: worse and specific to the change. */
const rollbackWorse = (w: WatchDef): MeasuredMetric[] => worseOf(w).filter((r) => SPECIFIC_METRICS.has(r.metric));
export const rollbackKey = (watchId: string): string => `rollback:${watchId}`;

/** A measured watch's verdict as one plain note line: each number, its move and its detectable size. */
export const verdictNote = (w: WatchDef): string =>
  `Review watch ${w.id} measured ${w.days} days after ${w.cut.slice(0, 10)}: ${resultsOf(w).map((r) => `${r.metric}${r.args ? ` ${Object.values(r.args).join(",")}` : ""} ${r.state}${r.change_pct !== null ? ` (${r.change_pct}%, detectable ±${r.mde_pct}%)` : ""}`).join("; ")}. A watch verdict is a note, not a proof.`;

/**
 * Writes each watch measured this run onto the applied or verified records its refs name, as a note (F18: the verdict
 * becomes a note; superseded ISC-103). Nothing here moves a status. A record already carrying the watch's note is left
 * alone, and one that cannot take the note never stops the others.
 */
export function noteVerdicts(deps: Deps, measured: WatchDef[], upgrades: UpgradeLike[]): { noted: string[]; failed: Record<string, string> } {
  const byId = new Map(upgrades.filter((u) => u.status === "applied" || u.status === "verified").map((u) => [u.id, u]));
  const noted: string[] = [], failed: Record<string, string> = {};
  for (const w of measured) for (const id of w.refs ?? []) {
    const u = byId.get(id);
    if (!u || (u.notes ?? []).some((n) => n.includes(`Review watch ${w.id} measured`))) continue;
    try {
      const r = deps.noteUpgrade(id, verdictNote(w));
      if (r.ok) noted.push(id); else failed[id] = r.reason ?? "refused";
    } catch (e) { if (e instanceof InvariantViolation) throw e; failed[id] = String((e as Error).message ?? e).slice(0, 160); }
  }
  return { noted, failed };
}

// ── Rollbacks at hand-back age (ISC-122) ────────────────────────────────────

/** How long a rollback re-measures over: from its cut to now, at least the watch's own window and at most 8 weeks. */
const REMEASURE_MAX_DAYS = 56;

/**
 * Re-measures every open rollback at least HANDBACK_DAYS old whose last re-measure (if any) is that old too. A rollback
 * whose specific numbers are no longer worse is dismissed with them in its note; one still worse stays open and is
 * marked so it sorts first; one that cannot be measured stays open as it was. A rollback never expires (Weekly.expire).
 */
export function remeasureRollbacks(recs: Rec[], watches: WatchDef[], now: Date, d: Data): { dismissed: string[]; still_worse: string[] } {
  const dismissed: string[] = [], still: string[] = [];
  for (const r of recs) {
    if (r.kind !== "rollback" || r.status !== "open") continue;
    const last = r.remeasure ? Date.parse(r.remeasure.ts) : Date.parse(r.created);
    if (now.getTime() - last < HANDBACK_DAYS * DAY) continue;
    const w = watches.find((x) => rollbackKey(x.id) === r.key);
    const specific = w ? rollbackWorse(w) : [];
    if (!w || !specific.length) continue;
    const spanDays = Math.min(REMEASURE_MAX_DAYS, Math.max(w.days, Math.floor((now.getTime() - Date.parse(w.cut)) / DAY)));
    let results: Remeasure["results"];
    try {
      results = specific.map((m) => {
        const c = compare(m.metric as MetricId, m.args, Date.parse(w.cut), spanDays * DAY, d);
        const thin = c.before.n < 200 || c.after.n < 200;
        const state = thin ? "insufficient-data" : c.change_pct === null ? "no-change" : Math.abs(c.change_pct) < c.mde_pct ? "underpowered" : c.change_pct < 0 ? "down" : "up";
        return { metric: m.metric, ...(m.args ? { args: m.args } : {}), change_pct: c.change_pct, mde_pct: c.mde_pct, state };
      });
    } catch { continue; }
    if (results.some((x) => x.state === "insufficient-data")) continue;
    const worse = results.some((x) => isMetric(x.metric) && x.state === WORSE[x.metric]);
    r.remeasure = { ts: now.toISOString(), still_worse: worse, results };
    if (worse) { still.push(r.id); continue; }
    r.status = "dismissed";
    r.decided = now.toISOString();
    r.note = `Re-measured ${now.toISOString().slice(0, 10)} over ${spanDays} days: ${results.map((x) => `${x.metric}${x.args ? ` ${Object.values(x.args).join(",")}` : ""} ${x.state}${x.change_pct !== null ? ` (${x.change_pct}%, detectable ±${x.mde_pct}%)` : ""}`).join("; ")}. No longer worse, so the rollback is dismissed.`;
    dismissed.push(r.id);
  }
  return { dismissed, still_worse: still };
}

/** Open decisions in the order they are shown: a rollback still worse at its re-measure first, then the rest as stored. */
export const decisionOrder = (open: Rec[]): Rec[] => [...open.filter((r) => r.remeasure?.still_worse), ...open.filter((r) => !r.remeasure?.still_worse)];

/** Rollback decision slots free now: under the cap of three overall and under the rollback cap of two (ISC-70). */
const rollbackRoom = (open: Rec[]): number =>
  Math.max(0, Math.min(MAX_OPEN_CHANGES - open.length, MAX_OPEN_ROLLBACKS - open.filter((r) => r.kind === "rollback").length));

/** Open decisions sharing the cap of three (ISC-17, ISC-70), counted as the weekly run would after expiry. */
export const openDecisions = (recs: Rec[], now: Date): Rec[] => expire(recs, now).filter((r) => r.status === "open" && takesDecisionSlot(r));

/** Watches measured worse on a number specific to the change (ISC-84) whose rollback decision was never filed, under any status: each waits for a decision slot. */
export function pendingRollbacks(watches: WatchDef[], recs: Rec[]): WatchDef[] {
  return watches.filter((w) => !w.retired && rollbackWorse(w).length > 0 && !recs.some((r) => r.key === rollbackKey(w.id)));
}

/**
 * Measures every due watch, then files one rollback decision per watch measured worse, this run's and any
 * held from earlier runs, while the cap of three open decisions has room (ISC-70). With the cap full the
 * rollback is held: one high Vigil event names the worse watch, and the first daily run with room files it.
 */
export function evaluateWatches(deps: Deps, now: Date, d: Data) {
  const all = readJson<WatchDef[]>(reviewPath("watches.json"), []);
  const done: WatchDef[] = [], failed: Record<string, string> = {};
  let watchesChanged = false;
  for (const w of all) {
    if (w.retired || w.result || Date.parse(w.cut) + w.days * DAY > now.getTime()) continue;
    // One watch that cannot be measured must not stop the others; it stays unmeasured and overdueWatches reports it.
    let results: MeasuredMetric[];
    try {
      results = w.metrics.map((m) => {
        const c = compare(m.metric, m.args, Date.parse(w.cut), w.days * DAY, d);
        const thin = c.before.n < 200 || c.after.n < 200;
        const state = thin ? "insufficient-data" : c.change_pct === null ? "no-change" : Math.abs(c.change_pct) < c.mde_pct ? "underpowered" : c.change_pct < 0 ? "down" : "up";
        return { ...m, ...c, state };
      });
    } catch (e) { failed[w.id] = String((e as Error).message ?? e); continue; }
    w.result = { ts: now.toISOString(), results };
    done.push(w);
    watchesChanged = true;
  }

  const store = loadRecs();
  const openBefore = openDecisions(store.recs, now);
  // Rollbacks never expire, so at most MAX_OPEN_ROLLBACKS of the three slots can hold one (ISC-70, ISC-122).
  let room = rollbackRoom(openBefore);
  const filed: Rec[] = [], held: string[] = [];
  for (const w of pendingRollbacks(all, store.recs)) {
    if (room > 0) {
      filed.push(rollbackRec(w, rollbackWorse(w), now));
      room--;
      if (w.rollback_held) {
        deps.emit(ev(`watch:${w.id}`, "rollback-filed", "high", `Review: ${w.label} got worse; a rollback decision is now open`, `Held since ${w.rollback_held} for want of a decision slot.`));
        delete w.rollback_held; watchesChanged = true;
      }
      continue;
    }
    held.push(w.id);
    if (w.rollback_held) continue;
    w.rollback_held = now.toISOString();
    watchesChanged = true;
    deps.emit(ev(`rollback:${w.id}`, "held", "high", `Review: ${w.label} got worse; its rollback decision waits for a slot`,
      `The ${w.id} watch measured ${movedText(rollbackWorse(w))}. No decision slot is free for a rollback (${openBefore.length} of ${MAX_OPEN_CHANGES} open, at most ${MAX_OPEN_ROLLBACKS} rollbacks: ${openBefore.map((r) => r.id).join(", ")}), so the rollback decision is filed on the first daily run with room. Nothing was changed.`));
  }
  for (const w of done) {
    const rb = filed.find((r) => r.key === rollbackKey(w.id));
    const note = rb ? `. Worse: review or roll back, decision ${rb.id}.` : held.includes(w.id) ? ". Worse: the rollback decision is held until a decision slot opens." : worseOf(w).length ? ". Worse on system-wide numbers only, which any other change can move: no rollback decision." : "";
    deps.emit(ev(`watch:${w.id}`, "measured", "medium", `Review: ${w.label} measured`, resultsOf(w).map((r) => `${r.metric} ${r.state}${r.change_pct !== null ? ` (${r.change_pct}%, detectable ±${r.mde_pct}%)` : ""}`).join("; ") + note));
  }
  if (watchesChanged) writeJson(reviewPath("watches.json"), all);
  if (filed.length) {
    store.recs.push(...filed);
    const after = openDecisions(store.recs, now);
    invariant(after.length <= MAX_OPEN_CHANGES, `filing ${filed.length} rollback decision(s) keeps open decisions within ${MAX_OPEN_CHANGES}`);
    invariant(after.filter((r) => r.kind === "rollback").length <= MAX_OPEN_ROLLBACKS, `open rollbacks stay within ${MAX_OPEN_ROLLBACKS}, leaving a slot for other decisions`);
    saveRecs(store);
  }
  return { measured: done, failed, rollbacks: filed, held };
}

const movedText = (worse: Array<{ metric: string; args?: Record<string, string>; change_pct: number | null; mde_pct: number }>): string =>
  worse.map((r) => `${r.metric}${r.args ? ` ${Object.values(r.args).join(",")}` : ""} +${r.change_pct}% (detectable ±${r.mde_pct}%)`).join("; ");

/**
 * A watch that measured its change making a number worse files one open decision: review the change or
 * roll it back (ISC-63). It applies nothing; a yes goes the normal way, through one Upgrades record.
 * It is one of the three open decisions (ISC-70), so it takes a slot a new change would otherwise get.
 */
export function rollbackRec(w: WatchDef, worse: Array<{ metric: string; args?: Record<string, string>; change_pct: number | null; mde_pct: number }>, now: Date): Rec {
  return {
    id: `rv-${now.toISOString().slice(0, 10).replace(/-/g, "")}-rb-${randomBytes(2).toString("hex")}`,
    kind: "rollback", status: "open", created: now.toISOString(), fix_type: "delete",
    title: `Review or roll back "${w.label}": ${worse.length === 1 ? "a number" : `${worse.length} numbers`} got worse after it landed`,
    change: `The ${w.id} watch measured ${w.days} days after ${w.cut.slice(0, 10)}: ${movedText(worse)}. Decide whether to roll the change back or keep it and find why. Nothing was changed.`,
    target: w.label, evidence: [`watch:${w.id}`], generators: ["review-watch"], key: rollbackKey(w.id),
  };
}

// ── Weekly ──────────────────────────────────────────────────────────────────

export async function weekly(deps: Deps, opts: { dryRun?: boolean } = {}) {
  const now = deps.now(), d = deps.data();
  const store = loadRecs();
  // A rollback is never handed back: at this age it is re-measured, dismissed with its numbers or kept and sorted first (ISC-122).
  const remeasured = opts.dryRun ? { dismissed: [], still_worse: [] } : remeasureRollbacks(store.recs, readJson<WatchDef[]>(reviewPath("watches.json"), []), now, d);
  // An unanswered decision hands its slot back here, so one ignored set never blocks two Mondays (ISC-24).
  store.recs = expire(store.recs, now, HANDBACK_DAYS);
  const open = store.recs.filter((r) => r.status === "open");
  // Open rollbacks share the cap of three, and a rollback held for want of a slot keeps its place while a rollback slot is free (ISC-70).
  const held = Math.min(pendingRollbacks(readJson<WatchDef[]>(reviewPath("watches.json"), []), store.recs).length, rollbackRoom(open.filter(takesDecisionSlot)));
  const slots = Math.max(0, MAX_OPEN_CHANGES - open.filter(takesDecisionSlot).length - held);
  const built = poolWithSources(deps.pool, now);
  const pool = rank(applyCooldown(dedupe(built.pool), store.recs, now));
  // One slot goes to an idea from the Knowledge Archive when none is open (ISC-109); the model fills the rest.
  const idea = slots > 0 && !open.some((r) => r.kind === "idea") ? ideaDecision(pool, now) : null;
  const modelSlots = slots - (idea ? 1 : 0);
  const top = pool.filter((c) => !idea || (c.key ?? c.id) !== idea.key).slice(0, 15);
  const mdeFor: MdeFor = (metric, args, spanMs) => {
    const before = measure(metric, args, now.getTime() - spanMs, now.getTime(), d);
    return { mde_pct: compareMde(before.count, before.n), baseline: before.rate };
  };
  const baselines = Object.fromEntries((["failure_rate", "complaint_rate", "turn_corrections"] as MetricId[]).map((m) => {
    const b = measure(m, undefined, now.getTime() - 14 * DAY, now.getTime(), d), w = measure(m, undefined, now.getTime() - 28 * DAY, now.getTime(), d);
    return [m, { rate: b.rate === null ? null : Math.round(10000 * b.rate) / 10000, detectable_pct_28d: compareMde(w.count, w.n) }];
  }));
  let accepted: Rec[] = [], rejected: Array<{ title: string; reason: string }> = [], modelCalls = 0, error: string | undefined;
  if (modelSlots > 0 && top.length) {
    const { system, user } = buildPrompt(top, modelSlots, baselines, now);
    if (!opts.dryRun) {
      modelCalls++;
      const res = await deps.infer(system, user);
      if (!res.success) error = res.error ?? "inference failed";
      else {
        const raw = ((res.parsed as { recommendations?: RawRec[] } | undefined)?.recommendations ?? []);
        ({ accepted, rejected } = gate(raw, top, mdeFor, now, modelSlots));
      }
    }
  }
  let deletion: Rec | null = null;
  if (!open.some((r) => r.kind === "deletion")) {
    deletion = deletionCandidate(deps.upgrades(), now);
    if (deletion && store.recs.some((r) => r.key === deletion!.key && r.status === "dismissed" && now.getTime() - Date.parse(r.decided ?? r.created) < 30 * DAY)) deletion = null;
  }
  const lastWeekly = readJsonl<{ ts: string; cadence: string }>(reviewPath("runs.jsonl")).filter((r) => r.cadence === "weekly").at(-1)?.ts ?? null;
  const worked = whatWorked(store.recs, lastWeekly);
  const sources = sourceRecord(built.sources);
  if (!opts.dryRun) {
    invariant(accepted.length + (idea ? 1 : 0) <= slots, `weekly fills at most its ${slots} free decision slot(s)`);
    store.recs.push(...accepted, ...(idea ? [idea] : []), ...(deletion ? [deletion] : []));
    saveRecs(store);
    const added = accepted.length + (idea ? 1 : 0) + (deletion ? 1 : 0);
    if (added) deps.emit(ev("weekly", "ready", "medium", `Review: ${added} decision${added === 1 ? "" : "s"} ready`, `${accepted.length} change, ${idea ? 1 : 0} idea, ${deletion ? 1 : 0} deletion, ${worked.length} predictions came true. Open /review or run: bun LIFEOS/REVIEW/Review.ts list`, now.toISOString().slice(0, 10)));
    if (error) deps.emit(ev("weekly", "model-failed", "medium", "Review: weekly model call failed", error.slice(0, 300), now.toISOString().slice(0, 10)));
    appendJsonl(reviewPath("runs.jsonl"), { ts: now.toISOString(), cadence: "weekly", as_of: asOf(d), pool: pool.length, slots, model_calls: modelCalls, idea: idea?.source_upgrade ?? null, accepted: accepted.length, rejected: rejected.length, deletion: !!deletion, worked: worked.length, error: error ?? null, sources, rollbacks_dismissed: remeasured.dismissed.length, rollbacks_still_worse: remeasured.still_worse.length });
  }
  return { sources, pool: pool.length, top: top.map((c) => ({ id: c.id, generator: c.generator, claim: c.claim.slice(0, 160) })), slots, model_calls: modelCalls, idea, accepted, rejected, deletion, worked, error, remeasured };
}

/** Per-source stats keyed by the producer id sources.json gives each reader (ISC-68, ISC-72); a reader it does not list keeps its own key. */
function sourceRecord(stats: Record<SourceKey, SourceStat>): Record<string, SourceStat> {
  const idOf = new Map(loadProducers().map((p) => [p.reader, p.id]));
  return Object.fromEntries(Object.entries(stats).map(([reader, s]) => [idOf.get(reader) ?? reader, s]));
}

/** Same-size before and after windows: the detectable change depends only on the before count. */
const compareMde = (count: number, n: number) => mdePct(count, n, n);

// ── Monthly ─────────────────────────────────────────────────────────────────

export function monthly(deps: Deps) {
  const now = deps.now(), d = deps.data();
  const store = loadRecs();
  const scored: Rec[] = [];
  store.recs = store.recs.map((r) => { const s = scoreRec(r, d, now); if (!s) return r; const n = { ...r, score: s }; scored.push(n); return n; });
  saveRecs(store);
  const card = scorecard(deps.upgrades(), store.recs, now);
  const month = now.toISOString().slice(0, 7);
  const batchPath = reviewPath("labels", `${month}.json`);
  let batch = readJson<LabelBatch | null>(batchPath, null);
  if (!batch) { batch = labelBatch(d, now); writeJson(batchPath, batch); }
  const prevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const agreement = detectorAgreement(readJson<LabelBatch>(reviewPath("labels", `${prevMonth}.json`), { month: prevMonth, created: "", items: [] }));
  const drill = fireDrill(now);
  const trend = classTrend(d, now);
  appendJsonl(reviewPath("scorecard.jsonl"), { ts: now.toISOString(), month, card, agreement, drill, scored: scored.map((r) => ({ id: r.id, result: r.score?.result })) });
  appendJsonl(reviewPath("runs.jsonl"), { ts: now.toISOString(), cadence: "monthly", as_of: asOf(d), scored: scored.length, fire_drill: drill.fired });
  if (!drill.fired) deps.emit(ev("fire-drill", "failed", "high", "Review: the daily watch missed an injected spike", "The control chart did not alarm on the fire-drill fixture, so a quiet day means nothing until it is fixed.", month));
  deps.emit(ev("monthly", "ready", "medium", "Review: monthly scorecard ready", `${scored.length} predictions scored, ${batch.items.filter((i) => !i.label).length} labels to confirm, fire drill ${drill.fired ? "passed" : "FAILED"}.`, month));
  return { scored, card, batch: { month: batch.month, items: batch.items.length, unlabeled: batch.items.filter((i) => !i.label).length }, agreement, drill, trend: trend.slice(0, 12) };
}

// ── Decide, label, watches, status ──────────────────────────────────────────

export function decide(deps: Deps, id: string, yes: boolean, note?: string): Rec {
  const store = loadRecs();
  const rec = store.recs.find((r) => r.id === id);
  if (!rec) throw new Error(`no recommendation ${id}`);
  if (rec.status !== "open") throw new Error(`${id} is ${rec.status}, not open`);
  const now = deps.now().toISOString();
  rec.status = yes ? "accepted" : "dismissed";
  rec.decided = now;
  if (note) rec.note = note;
  if ((rec.kind === "idea" || rec.kind === "ask") && rec.source_upgrade) {
    // An idea or an ask is already an Upgrades record: the answer settles that record and files no second one (ISC-110, ISC-243).
    const res = deps.settleUpgrade(rec.source_upgrade, yes, `Principal: ${yes ? "y" : "n"} on Review ${rec.id}${note ? ` (${note})` : ""}`);
    invariant(res.ok, `Upgrades record ${rec.source_upgrade} settled for ${rec.id}: ${res.reason ?? ""}`);
    if (yes) rec.upgrade_id = rec.source_upgrade;
  } else if (yes) rec.upgrade_id = deps.fileUpgrade(rec);
  saveRecs(store);
  return rec;
}

/**
 * Files {{PRINCIPAL_NAME}}'s call on one Upgrades record as an ask decision (F20, ISC-243). It shares the three open slots with every
 * other decision: with all three taken it files nothing and says so, and the worker asks again on a later morning. An
 * open ask on the same record is returned as it is. A yes or no settles the record through decide().
 */
export function fileAsk(deps: Deps, upgradeId: string, question: string, why: string, opts: { plan?: boolean } = {}): { filed: boolean; rec?: Rec; reason?: string } {
  invariant(question.trim().length > 0 && why.trim().length > 0, "an ask has a question and a reason");
  const up = deps.upgrades().find((u) => u.id === upgradeId);
  if (!up) return { filed: false, reason: `no Upgrades record ${upgradeId}` };
  if (up.status !== "recommended" && up.status !== "accepted") return { filed: false, reason: `${upgradeId} is ${up.status}` };
  const now = deps.now();
  const store = loadRecs();
  const open = openDecisions(store.recs, now);
  const same = open.find((r) => r.kind === "ask" && r.source_upgrade === upgradeId);
  if (same) return { filed: false, rec: same, reason: "already open" };
  if (open.length >= MAX_OPEN_CHANGES) return { filed: false, reason: `all ${MAX_OPEN_CHANGES} decision slots are open` };
  const rec: Rec = {
    id: `rv-${now.toISOString().slice(0, 10).replace(/-/g, "")}-ask-${randomBytes(2).toString("hex")}`,
    kind: "ask", status: "open", created: now.toISOString(), title: question.trim().slice(0, 200), change: why.trim().slice(0, 600),
    fix_type: "tool", target: up.target_surface ?? "", evidence: [`upgrade:${upgradeId}`], generators: ["upgrades-resolve"],
    key: `ask ${upgradeId}`, source_upgrade: upgradeId,
    // An answer that needs a must-ask or plan-hold step settles as a plan in the terminal, never one click (F21, ISC-251).
    settle: opts.plan ? "plan" : "click",
  };
  store.recs.push(rec);
  saveRecs(store);
  return { filed: true, rec };
}

export function label(deps: Deps, id: string, right: boolean): LabelBatch {
  const month = deps.now().toISOString().slice(0, 7);
  const months = [month, new Date(Date.UTC(deps.now().getUTCFullYear(), deps.now().getUTCMonth() - 1, 1)).toISOString().slice(0, 7)];
  for (const m of months) {
    const path = reviewPath("labels", `${m}.json`);
    const batch = readJson<LabelBatch | null>(path, null);
    const item = batch?.items.find((i) => i.id === id);
    if (!batch || !item) continue;
    item.label = right ? "y" : "n";
    writeJson(path, batch);
    return batch;
  }
  throw new Error(`no label item ${id} in ${months.join(" or ")}`);
}

export function addWatch(w: WatchDef): void {
  invariant(!!w.id && !Number.isNaN(Date.parse(w.cut)) && w.days > 0 && w.metrics.length > 0 && w.metrics.every((m) => isMetric(m.metric)), "watch has id, cut, days and catalog metrics");
  invariant(w.refs === undefined || (Array.isArray(w.refs) && w.refs.every((r) => typeof r === "string" && r.trim() === r && r.length > 0)), "watch refs are non-empty trimmed strings");
  invariant(w.cut_source === undefined || w.cut_source === "applied note" || w.cut_source === "created time", "watch cut_source is applied note or created time");
  const all = readJson<WatchDef[]>(reviewPath("watches.json"), []).filter((x) => x.id !== w.id);
  writeJson(reviewPath("watches.json"), [...all, w]);
}

export function status(deps: Deps) {
  const d = deps.data();
  const recs = loadRecs().recs;
  const scorecards = readJsonl<Record<string, unknown>>(reviewPath("scorecard.jsonl"));
  const month = deps.now().toISOString().slice(0, 7);
  const batch = readJson<LabelBatch | null>(reviewPath("labels", `${month}.json`), null);
  return {
    as_of: { ...asOf(d), review_runs: readJsonl<{ ts: string; cadence: string }>(reviewPath("runs.jsonl")).reduce<Record<string, string>>((m, r) => ({ ...m, [r.cadence]: r.ts }), {}) },
    // Shown open only while undecided and inside the 14-day limit, so a stale set never sits on the page.
    open: decisionOrder(expire(recs, deps.now()).filter((r) => r.status === "open")),
    // Each applied change's proof state, so /review can say "proof owed (<reason>)" (ISC-121).
    proofs: (() => { try { const log = readProofLog(); return Object.fromEntries(deps.upgrades().filter((u) => u.status === "applied" || u.status === "verified").map((u) => [u.id, proofState(u, log)])); } catch { return null; } })(),
    decided: recs.filter((r) => r.status !== "open").slice(-20).reverse(),
    // Null until the first daily run: an empty map would read as "all instruments ok".
    health: readJson<Record<string, InstrumentState> | null>(reviewPath("health.json"), null),
    alarms: readJsonl<Record<string, unknown>>(reviewPath("alarms.jsonl")).slice(-10).reverse(),
    watches: readJson<WatchDef[]>(reviewPath("watches.json"), []),
    scorecard: scorecards.at(-1) ?? null,
    labels: batch ? batch.items.filter((i) => !i.label) : [],
  };
}

/**
 * The daily proof step (Review ISA F23): regression plans proved and turn-replay records triaged within the budget, with
 * no model call. A fault is recorded as the step's own run line and never stops the day.
 */
/** The repo this code lives in, where proofs archive commits: the config root can be a slot directory that is no git repo. */
const CODE_ROOT = join(import.meta.dir, "..", "..");
async function dailyProofStep(): Promise<DueResult> {
  try {
    const { listUpgrades: list } = await import("../TOOLS/Upgrades");
    return await proveDue({ prove: await liveProveDeps(CODE_ROOT), applied: () => list({ status: "applied" }), clock: () => Date.now() });
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    const r: DueResult = { ts: new Date().toISOString(), cadence: "prove-due", budget: { records: 0, minutes: 0, rewinds: 0 }, tried: 0, proved: [], failed: [], owed: [], deferred: [], rewinds: 0, ms: 0, error: String((e as Error).message ?? e).slice(0, 200) };
    appendJsonl(reviewPath("runs.jsonl"), r);
    return r;
  }
}
const dueLine = (r: DueResult): string => `proof step ${r.ts.slice(0, 16)}: tried ${r.tried} · proved ${r.proved.length} · failed ${r.failed.length} · owed ${r.owed.length} · deferred ${r.deferred.length} · Rewind reads ${r.rewinds} · ${Math.round(r.ms / 1000)}s${r.error ? ` · error: ${r.error}` : ""}`;

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const json = args.includes("--json");
  const out = (x: unknown, text?: string) => console.log(json || !text ? JSON.stringify(x, null, json ? 0 : 2) : text);
  const deps = liveDeps();
  const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  try {
    if (cmd === "daily") { const r0 = daily(deps); const r = { ...r0, prove_due: await dailyProofStep() }; out(r, `instruments ${r.instruments.length} (${r.changed.length} changed) · alarms ${r.alarms.length} · watches measured ${r.watches.length} · rollbacks re-measured ${r.remeasured.dismissed.length + r.remeasured.still_worse.length}\n${r.instruments.filter((i) => i.state !== "ok").map((i) => `  ${i.state.padEnd(7)} ${i.id}: ${i.detail}`).join("\n")}${r.proofs ? `\nproofs: ${Object.entries(r.proofs.counts).map(([k, v]) => `${k} ${v}`).join(" · ")}` : ""}\n${r.time_budgets.lines.join("\n")}${r.time_budgets.filed ? `\n  filed ${r.time_budgets.filed.id}: ${r.time_budgets.filed.title}` : ""}\n${dueLine(r.prove_due)}`); }
    else if (cmd === "prove-due") { const r = await dailyProofStep(); out(r, dueLine(r)); }
    else if (cmd === "budgets") {
      // Read-only: the daily time-budget section without filing a decision.
      const r = timeBudgets(deps, new Date(), { file: false });
      out(r.report ?? { error: r.error }, r.lines.join("\n"));
    }
    else if (cmd === "proofs") {
      // Read-only: every applied or verified record's proof state.
      const log = readProofLog();
      const ups = deps.upgrades().filter((u) => u.status === "applied" || u.status === "verified");
      const rows = ups.map((u) => ({ id: u.id, status: u.status, ...proofState(u, log) }));
      const sum = proofSummary(ups, log);
      const last = readJsonl<DueResult>(reviewPath("runs.jsonl")).filter((x) => x.cadence === "prove-due").at(-1) ?? null;
      out({ summary: sum, last_run: last, rows: args.includes("--all") ? rows : rows.filter((r) => r.state !== "owed") }, `${last ? `${dueLine(last)}\n` : "proof step: never run\n"}${Object.entries(sum.counts).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(" · ")}\nowed by reason: ${Object.entries(sum.owed_reasons).map(([k, v]) => `${k} ${v}`).join(" · ") || "none"}\n${rows.filter((r) => args.includes("--all") || r.state !== "owed").map((r) => `  ${r.state.padEnd(13)} ${r.id}  ${r.reason}`).join("\n")}`);
    }
    else if (cmd === "prove" && args[0]) {
      const all = (f: string) => args.flatMap((a, i) => (a === f && args[i + 1] !== undefined ? [args[i + 1]!] : []));
      const kind = val("--kind") as ProofKindName | undefined;
      if (kind && !["turn-replay", "escape-replay", "regression"].includes(kind)) { console.error("--kind must be turn-replay, escape-replay or regression"); process.exit(2); }
      const o: ProveOpts = { kind, miss: val("--miss"), fix: val("--fix"), fixAppend: val("--fix-append"), expect: all("--expect"), refute: all("--refute"), k: val("--k") ? Number(val("--k")) : undefined, model: val("--model"), replyMiss: args.includes("--reply-miss"), test: val("--test"), name: val("--name"), preFix: val("--pre-fix"), fixed: val("--fixed"), repo: val("--repo"), file: val("--file"), caseId: val("--case") };
      const r = await prove(await liveProveDeps(CODE_ROOT), args[0], o);
      out(r, r.result === "owed" ? `proof: owed (${r.reason})` : `proof: ${r.result} — ${r.reason}`);
      if (r.result === "failed") process.exit(1);
    }
    else if (cmd === "weekly") {
      const r = await weekly(await withRecord(deps), { dryRun: args.includes("--dry-run") }); out(r, `pool ${r.pool} · slots ${r.slots} · model calls ${r.model_calls} · idea ${r.idea ? r.idea.title.slice(0, 80) : "none"} · accepted ${r.accepted.length} · rejected ${r.rejected.length} · deletion ${r.deletion ? "yes" : "no"} · worked ${r.worked.length}${r.error ? ` · error: ${r.error}` : ""}\n${r.rejected.map((x) => `  rejected: ${x.title} — ${x.reason}`).join("\n")}`); }
    else if (cmd === "rank") {
      // No withRecord: the rank reads only the Upgrades store, and the advocate load costs minutes.
      const r = await rankQueue(deps, { dryRun: args.includes("--dry-run"), force: args.includes("--force") });
      out(r, `considered ${r.considered} · model calls ${r.model_calls}${r.skipped ? " · unchanged, kept the stored rank" : ""} · ranked ${r.ranked.length}${r.error ? ` · error: ${r.error}` : ""}\n${r.ranked.slice(0, 10).map((x, i) => `  ${i + 1}. ${x.id} — ${x.why}`).join("\n")}`);
    }
    else if (cmd === "monthly") { const r = monthly(deps); out(r); }
    else if (cmd === "list") { const open = decisionOrder(loadRecs().recs.filter((r) => r.status === "open")); out(open, open.length ? open.map((r) => `${r.id}  [${r.kind}/${r.fix_type}]  ${r.title}${r.prediction ? `\n    predicts ${r.prediction.metric} ${r.prediction.direction} ${r.prediction.size_pct}% by ${r.prediction.due} (p ${r.prediction.p})` : ""}`).join("\n") : "No open recommendations."); }
    else if (cmd === "decide" && args[0] && /^(y|n)$/.test(args[1] ?? "")) { const r = decide(deps, args[0], args[1] === "y", val("--note")); out(r, `${r.id} ${r.status}${r.upgrade_id ? ` → Upgrades ${r.upgrade_id}` : ""}`); }
    else if (cmd === "ask" && args[0] && val("--question") && val("--why")) { const r = fileAsk(deps, args[0], val("--question")!, val("--why")!, { plan: args.includes("--plan") }); out(r, r.filed ? `${r.rec!.id} filed: ${r.rec!.title}` : `not filed: ${r.reason}`); }
    else if (cmd === "label" && args[0] && /^(y|n)$/.test(args[1] ?? "")) { const b = label(deps, args[0], args[1] === "y"); out(detectorAgreement(b)); }
    else if (cmd === "watches") { const w = readJson<WatchDef[]>(reviewPath("watches.json"), []); out(w, w.map((x) => `${x.id}  ${x.label}  cut ${x.cut} +${x.days}d  ${x.result ? "measured" : "pending"}${x.refs?.length ? `  refs ${x.refs.join(",")}` : ""}`).join("\n") || "No watches."); }
    else if (cmd === "watch" && args[0] === "add" && args[1]) {
      const metrics = args.flatMap((a, i) => (a === "--metric" ? [args[i + 1]] : [])).map((s) => { const [metric, kv] = s.split(":"); return { metric: metric as MetricId, args: kv ? Object.fromEntries([kv.split("=")]) : undefined }; });
      const refs = args.flatMap((a, i) => (a === "--ref" && args[i + 1] ? [args[i + 1]] : []));
      addWatch({ id: args[1], label: val("--label") ?? args[1], cut: val("--cut") ?? "", days: Number(val("--days") ?? 28), metrics: metrics.length ? metrics : [{ metric: "complaint_rate" }, { metric: "failure_rate" }], ...(refs.length ? { refs } : {}) });
      out({ ok: true }, `watch ${args[1]} registered`);
    }
    else if (cmd === "status") out(status(deps));
    else if (cmd === "complaints") {
      // Read-only: where every complaint the principal made in the window stands (F22).
      const days = val("--days") === undefined ? undefined : Number(val("--days"));
      if (days !== undefined && !(Number.isInteger(days) && days > 0)) { console.error("--days must be a positive whole number"); process.exit(2); }
      const j = journey({ days });
      const pct = (r: number | null) => (r === null ? "n/a" : `${Math.round(r * 100)}%`);
      out(j, [
        `${j.total} complaints in ${j.window_days}d · answered ${pct(j.answered_rate)} · fixed ${pct(j.fixed_rate)}`,
        STAGES.map((s) => `${STAGE_LABEL[s]} ${j.totals[s]}`).join(" · "),
        ...j.anger.slice(0, 7).map((d) => `  ${d.day}  ${d.complaints} complaints, ${d.angry} angry, frustration ${d.score}`),
        ...j.rows.slice(0, 20).map((r) => `  ${r.stage.padEnd(10)} ${r.id}  ${r.text.slice(0, 90)}`),
      ].join("\n"));
    }
    else if (cmd === "sources") {
      const r = checkSources(loadProducers(), Object.keys(deps.pool), { home: homedir(), claude: getClaudeDir() });
      out(r, [...r.producers.map((p) => `${p.state.padEnd(8)} ${p.id.padEnd(16)} ${p.path}`), ...r.unlisted.map((u) => `UNLISTED reader ${u}: wired in code but missing from sources.json`)].join("\n"));
      // A missing file is reported (state "missing", ok false) but does not fail the exit: a fresh install has none yet (ISC-67). Wiring drift does (ISC-51).
      if (!r.wired) process.exit(1);
    }
    else { console.error("Usage: Review.ts daily|weekly [--dry-run]|monthly|list|decide <id> y|n [--note]|ask <upgrade-id> --question Q --why W [--plan]|label <id> y|n|watches|watch add <id> --cut ISO --days N [--label] [--metric m[:k=v]] [--ref id]|status [--json]|sources [--json]|budgets [--json]|complaints [--json] [--days N]|proofs [--all] [--json]|prove <id> [flags, see header]"); process.exit(2); }
  } catch (e) { console.error(String((e as Error).message ?? e)); process.exit(1); }
}
