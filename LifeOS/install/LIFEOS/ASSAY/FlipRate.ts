#!/usr/bin/env bun
/**
 * FlipRate — how often a judged question gives a different verdict on the same input, and how many times to ask it.
 *
 * Part of Assay's judgment layer (doctrine: LIFEOS/DOCUMENTATION/Assay/AssaySystem.md; program: the anthropic-adoptions
 * ISA, F4). A judge that answers the
 * same bytes the same way every time gains nothing from being asked twice; a judge that flips does, and for it one
 * verdict is a coin toss. So Assay measures the flip, never assumes it, and repeats only where the measurement says so.
 *
 * Sources of repeated verdicts on the same input, all already produced by normal work:
 *   - the judgment-layer ledger (`MEMORY/OBSERVABILITY/assay.jsonl`): rows carrying `state_sha256` per question, grouped
 *     by caller, question, state hash and engine fingerprint (a weight change is never counted as a flip);
 *   - calibration runs (`skills/Assay/Tools/Calibrate.ts`): every verdict on a labelled example, appended per run;
 *   - replays inside Proof: a check that runs k>1 times records each of its k verdicts.
 * The last two append to `MEMORY/STATE/Assay/flip-observations.jsonl`. `measure` folds every source into
 * `MEMORY/STATE/Assay/flip-rates.json`, a derived view that can always be rebuilt from the sources.
 *
 * The policy is `repeatPlan`: a question whose measured flip rate is above FLIP_THRESHOLD runs FLIP_K times and passes
 * only when every run passes (pass^k); at or below it, or with no data at all, it runs once and keeps the memo.
 *
 *   bun LIFEOS/ASSAY/FlipRate.ts measure [--json]   rebuild flip-rates.json from the ledger and the observations
 *   bun LIFEOS/ASSAY/FlipRate.ts show [--json]      print the current rates
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { getLifeosDir, lifeosPath } from "../TOOLS/Paths";

/** Above this share of repeated inputs that flipped, a question is asked FLIP_K times. At or below it, once. */
export const FLIP_THRESHOLD = 0.05;
/** How many times a flipping question is asked: three runs, all must pass (pass^3). */
export const FLIP_K = 3;
/** A question's own rate decides only once it has this many repeated inputs; below that its judge's pooled rate decides. */
export const MIN_OWN_INPUTS = 5;

export const OBS_SCHEMA = "flip-obs/1";
export const RATES_SCHEMA = "flip-rates/1";

export type FlipSource = "ledger" | "calibration" | "proof-replay";
/** One verdict a judge gave one question on one input. Two or more for the same (question, judge, input) can show a flip. */
export type FlipObservation = {
  schema: typeof OBS_SCHEMA;
  /** The judged question, namespaced by where it is asked: `<caller>:<question>`, `proof:<check hash>`, `calibration:<suite>:<assert hash>`. */
  question: string;
  /** The judge that answered: an engine name (`clef-omni`) or a calibration judge chain. */
  judge: string;
  /** sha256 of exactly what was judged, plus anything that would change the answer for a reason other than a flip (weights, policy). */
  input: string;
  verdict: string;
  source: FlipSource;
  at: string;
};

export type FlipStat = { repeated: number; flipped: number; rate: number };
export type FlipRates = {
  schema: typeof RATES_SCHEMA;
  generated_at: string;
  threshold: number;
  k: number;
  sources: Partial<Record<FlipSource, number>>;
  questions: Record<string, FlipStat & { judge: string }>;
  judges: Record<string, FlipStat>;
};

export type RepeatPlan = { k: number; rate: number | null; basis: "question" | "judge" | "none"; reason: string };

const HEX = /^[0-9a-f]{64}$/;
export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
/** One judge name for an engine however it is spelled: `@cf/cloudflare/clef-omni` and `clef-omni` are the same judge. */
export const judgeName = (engine: string): string => engine.split("/").pop() || engine;

function stateDir(): string {
  if (process.env.LIFEOS_ASSAY_FLIP_DIR) return process.env.LIFEOS_ASSAY_FLIP_DIR;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-assay-flip-test-${process.pid}`);
  return join(getLifeosDir(), "MEMORY", "STATE", "Assay");
}
export const flipObsPath = (): string => join(stateDir(), "flip-observations.jsonl");
export const flipRatesPath = (): string => join(stateDir(), "flip-rates.json");
/** The judgment-layer ledger. lifeosPath routes OBSERVABILITY to a temp dir under `bun test`. */
export const ledgerPath = (): string => process.env.LIFEOS_GLANCE_LOG || lifeosPath("MEMORY", "OBSERVABILITY", "assay.jsonl");

function obsProblem(o: Partial<FlipObservation>): string | null {
  if (o.schema !== OBS_SCHEMA) return "schema";
  if (typeof o.question !== "string" || !o.question.includes(":")) return "question must be namespaced <where>:<id>";
  if (typeof o.judge !== "string" || o.judge.length === 0) return "judge must be named";
  if (typeof o.input !== "string" || !HEX.test(o.input)) return "input must be a sha256";
  if (typeof o.verdict !== "string" || o.verdict.length === 0) return "verdict must be named";
  if (o.source !== "ledger" && o.source !== "calibration" && o.source !== "proof-replay") return "unknown source";
  if (typeof o.at !== "string" || !Number.isFinite(Date.parse(o.at))) return "no time";
  return null;
}

/** Append observations. An impossible observation fails loud; a disk error drops the record, never the caller's run. */
export function recordObservations(obs: readonly FlipObservation[], path: string = flipObsPath()): void {
  if (obs.length === 0) return;
  for (const o of obs) { const p = obsProblem(o); invariant(p === null, `flip observation for ${o.question} is malformed: ${p}`); }
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, obs.map((o) => JSON.stringify(o)).join("\n") + "\n");
  } catch { /* a measurement aid: an unwritable store loses this run's observations only */ }
}

export function readObservations(path: string = flipObsPath()): FlipObservation[] {
  if (!existsSync(path)) return [];
  const out: FlipObservation[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line) as Partial<FlipObservation>; if (obsProblem(o) === null) out.push(o as FlipObservation); } catch { /* torn line */ }
  }
  return out;
}

/** The verdict a ledger answer resolves to: a noul two-sided at a coin flip (as noulValue does), a choice its option, a score its level. */
function ledgerVerdict(a: unknown): string | null {
  if (!a || typeof a !== "object") return null;
  const r = a as Record<string, unknown>;
  if (r.type === "noul" && typeof r.noul === "number" && Number.isFinite(r.noul)) return r.noul >= 1 - r.noul ? "yes" : "no";
  if (r.type === "choice" && r.choice !== undefined) return `choice:${JSON.stringify(r.choice)}`;
  if (r.type === "score" && r.score !== undefined) return `score:${JSON.stringify(r.score)}`;
  return null;
}

/** Observations from ledger rows that recorded the hash of the state each question was asked about. */
export function ledgerObservations(text: string): FlipObservation[] {
  const out: FlipObservation[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("state_sha256") || !line.includes("\"answers\":{")) continue;
    let r: Record<string, unknown>;
    try { r = JSON.parse(line); } catch { continue; }
    const shas = r.state_sha256 as Record<string, unknown> | undefined, answers = r.answers as Record<string, unknown> | null;
    if (!shas || typeof shas !== "object" || !answers || typeof answers !== "object" || typeof r.caller !== "string") continue;
    const engine = typeof r.model === "string" ? r.model : typeof r.engine_fingerprint === "string" ? r.engine_fingerprint : null;
    if (!engine) continue;
    const weights = typeof r.engine_fingerprint === "string" ? r.engine_fingerprint : typeof r.model_versioned === "string" ? r.model_versioned : engine;
    for (const [q, sha] of Object.entries(shas)) {
      const v = ledgerVerdict(answers[q]);
      if (!v || typeof sha !== "string" || !HEX.test(sha)) continue;
      out.push({ schema: OBS_SCHEMA, question: `${r.caller}:${q}`, judge: judgeName(engine), input: sha256(`${sha}|${weights}`), verdict: v, source: "ledger", at: typeof r.ts === "string" ? r.ts : new Date(0).toISOString() });
    }
  }
  return out;
}

const stat = (repeated: number, flipped: number): FlipStat => ({ repeated, flipped, rate: repeated === 0 ? 0 : flipped / repeated });

/**
 * Pure: per question and per judge, how many inputs were judged two or more times, and on how many the verdicts disagreed.
 * A flip is any disagreement among the verdicts for one (question, judge, input); an input judged once says nothing.
 */
export function computeFlipRates(obs: readonly FlipObservation[], now: Date = new Date()): FlipRates {
  const groups = new Map<string, { q: string; judge: string; verdicts: Set<string>; n: number }>();
  const sources: Partial<Record<FlipSource, number>> = {};
  for (const o of obs) {
    sources[o.source] = (sources[o.source] ?? 0) + 1;
    const key = `${o.question}\u0000${o.judge}\u0000${o.input}`;
    const g = groups.get(key) ?? { q: o.question, judge: o.judge, verdicts: new Set<string>(), n: 0 };
    g.verdicts.add(o.verdict); g.n++;
    groups.set(key, g);
  }
  const q = new Map<string, { judge: string; repeated: number; flipped: number }>();
  const j = new Map<string, { repeated: number; flipped: number }>();
  for (const g of groups.values()) {
    if (g.n < 2) continue;
    const flip = g.verdicts.size > 1 ? 1 : 0;
    const qs = q.get(g.q) ?? { judge: g.judge, repeated: 0, flipped: 0 };
    qs.repeated++; qs.flipped += flip; q.set(g.q, qs);
    const js = j.get(g.judge) ?? { repeated: 0, flipped: 0 };
    js.repeated++; js.flipped += flip; j.set(g.judge, js);
  }
  return {
    schema: RATES_SCHEMA, generated_at: now.toISOString(), threshold: FLIP_THRESHOLD, k: FLIP_K, sources,
    questions: Object.fromEntries([...q].sort(([a], [b]) => a.localeCompare(b)).map(([k, s]) => [k, { judge: s.judge, ...stat(s.repeated, s.flipped) }])),
    judges: Object.fromEntries([...j].sort(([a], [b]) => a.localeCompare(b)).map(([k, s]) => [k, stat(s.repeated, s.flipped)])),
  };
}

function ratesProblem(r: Partial<FlipRates> | null): string | null {
  if (!r || r.schema !== RATES_SCHEMA || !r.questions || !r.judges) return "schema";
  for (const [k, s] of [...Object.entries(r.questions), ...Object.entries(r.judges)]) {
    if (!(s.repeated >= 1 && s.flipped >= 0 && s.flipped <= s.repeated && s.rate >= 0 && s.rate <= 1)) return `${k}: impossible counts`;
  }
  return null;
}

/** Persist the derived rates. Impossible counts fail loud before the write. */
export function writeFlipRates(rates: FlipRates, path: string = flipRatesPath()): void {
  const p = ratesProblem(rates);
  invariant(p === null, `flip rates are malformed: ${p}`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rates, null, 2) + "\n");
  renameSync(tmp, path);
}

/** The stored rates, or null when there are none yet or the file is unreadable. No rates means every question runs once. */
export function readFlipRates(path: string = flipRatesPath()): FlipRates | null {
  if (!existsSync(path)) return null;
  try { const r = JSON.parse(readFileSync(path, "utf8")) as FlipRates; return ratesProblem(r) === null ? r : null; } catch { return null; }
}

/**
 * How many times to ask `question` (judged by `judge`). The question's own rate decides once it has MIN_OWN_INPUTS
 * repeated inputs; before that the judge's pooled rate across every question decides; with neither, one run.
 */
export function repeatPlan(question: string, judge: string, rates: FlipRates | null): RepeatPlan {
  const own = rates?.questions[question];
  const pooled = rates?.judges[judgeName(judge)];
  const pick = own && own.repeated >= MIN_OWN_INPUTS ? { s: own, basis: "question" as const } : pooled ? { s: pooled, basis: "judge" as const } : null;
  if (!pick) return { k: 1, rate: null, basis: "none", reason: "no flip data yet: one run" };
  const pct = (pick.s.rate * 100).toFixed(1);
  const where = `${pick.basis === "question" ? "this question" : `judge ${judgeName(judge)}`} flipped on ${pick.s.flipped}/${pick.s.repeated} repeated inputs (${pct}%)`;
  return pick.s.rate > FLIP_THRESHOLD
    ? { k: FLIP_K, rate: pick.s.rate, basis: pick.basis, reason: `${where}, above ${FLIP_THRESHOLD * 100}%: ${FLIP_K} runs, pass^${FLIP_K}` }
    : { k: 1, rate: pick.s.rate, basis: pick.basis, reason: `${where}, at or below ${FLIP_THRESHOLD * 100}%: one run` };
}

/** Rebuild the rates from every source and write them. Returns what it wrote. */
export function measure(opts: { ledger?: string; obs?: string; out?: string; now?: Date } = {}): FlipRates {
  const lp = opts.ledger ?? ledgerPath();
  const fromLedger = existsSync(lp) ? ledgerObservations(readFileSync(lp, "utf8")) : [];
  const rates = computeFlipRates([...fromLedger, ...readObservations(opts.obs ?? flipObsPath())], opts.now);
  writeFlipRates(rates, opts.out ?? flipRatesPath());
  return rates;
}

function render(r: FlipRates): string {
  const lines = [`Flip rates (${r.generated_at}), threshold ${r.threshold * 100}%, k=${r.k}`, `Sources: ${Object.entries(r.sources).map(([s, n]) => `${s} ${n}`).join(", ") || "none"}`, "", "Judges:"];
  for (const [j, s] of Object.entries(r.judges)) lines.push(`  ${j}: ${s.flipped}/${s.repeated} repeated inputs flipped (${(s.rate * 100).toFixed(1)}%), ${s.rate > r.threshold ? `k=${r.k}` : "one run"}`);
  const flippers = Object.entries(r.questions).filter(([, s]) => s.flipped > 0);
  lines.push("", `Questions with repeats: ${Object.keys(r.questions).length}, with a flip: ${flippers.length}`);
  for (const [q, s] of flippers) lines.push(`  ${q}: ${s.flipped}/${s.repeated} (${(s.rate * 100).toFixed(1)}%)`);
  return lines.join("\n");
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  if (cmd === "measure") {
    const r = measure();
    console.log(json ? JSON.stringify(r, null, 2) : `${render(r)}\n\nWrote ${flipRatesPath()}`);
  } else if (cmd === "show") {
    const r = readFlipRates();
    if (!r) { console.log(json ? "null" : `No flip rates yet (${flipRatesPath()}): every judged question runs once. Run: bun LIFEOS/ASSAY/FlipRate.ts measure`); process.exit(0); }
    console.log(json ? JSON.stringify(r, null, 2) : render(r));
  } else {
    console.log("FlipRate — measured judge flip rates and the repeat plan\n\n  bun LIFEOS/ASSAY/FlipRate.ts measure [--json]\n  bun LIFEOS/ASSAY/FlipRate.ts show [--json]");
    process.exit(cmd ? 2 : 0);
  }
}
