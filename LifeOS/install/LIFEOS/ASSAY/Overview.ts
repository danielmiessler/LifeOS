#!/usr/bin/env bun
/**
 * Overview.ts — one read of Assay's own stores for the /assay page (Assay ISA ISC-1128; Pulse ISA F74 draws it).
 *
 *   bun LIFEOS/ASSAY/Assay.ts overview [--json] [--flags N] [--no-misses]
 *
 * Sections, each read from the store that owns it:
 *   suites        MEMORY/STATE/Evals-Results/<suite>/latest.json, newest run first
 *   receipts      the coverage reconciler's last trend line (OutputReconciler.readRuns), coverage by skill
 *   callers       the judgment caller registry (assay-callers.json): kind, mode and waiver state (Registry.waiverState)
 *   intentSuites  USER/ASSAY/intent-suites/<skill>.json: intents and saved cases (goldens) per skill
 *   bunker        USER/PULSE/Bunker/snapshot.json: the judged rows (glance, eval, pairwise) by status, and why they skipped
 *   flags         unearned flags nobody has labelled (LabelBatch.pickFlags), read only
 *   misses        complaints a passing check let through (Errata's own join), each with the standing check it became (ISC-1139)
 *
 * A store that is missing or cannot be read comes back as { state: "not-set-up", reason }, never as a zero count. A store
 * that exists and holds nothing is set up and empty. Nothing here writes: labels land only through the label grant path
 * (F-label-provenance ISC-472), which is not built, so `flags.grant` names that blocker.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { lifeosPath } from "../TOOLS/Paths";
import { readRuns, runsFile } from "../TOOLS/OutputReconciler";
import { pickFlags } from "../TOOLS/LabelBatch";
import { suiteDir } from "../../skills/Assay/Tools/SuitePaths.ts";
import { defaultCallersPath, enforcedQuestions, waiverState, standingValid, type CallerConfig, type WaiverState } from "./Registry";

export type NotSetUp = { state: "not-set-up"; reason: string };
export type Section<T> = ({ state: "ok" } & T) | NotSetUp;

export type SuiteRow = { suite: string; type: string; status: "ok" | "no-verdict" | "unreadable"; reason: string | null; passed: boolean | null; score: number | null; pass_to_k: number | null; ts: string | null; cases: number; caseRows: Array<{ id: string; score: number | null; pass_to_k: number | null }> };
export type SkillCoverage = { skill: string; outputs: number; receipted: number; coverage: number | null };
export type CallerRow = { caller: string; kind: "judgment" | "product"; mode: "shadow" | "enforce"; questions: number; enforced: number; waiver: WaiverState | "none"; waiver_expires: string | null; waiver_days_left: number | null; reverted: boolean; standing: boolean };
export type IntentSkillRow = { skill: string; intents: number; withCases: number; cases: number };
export type BunkerCause = { cause: string; rows: number };
/** A complaint a passing check let through, and the standing check it became (matched on that check's own case.erratum_id). */
export type MissRow = { erratum_id: string; ts: string; skill: string; complaint: string; defect: string | null; artifact: string | null; receipt_id: string; check: null | { id: string; skill: string; retired: boolean; fired: number }; /** Why no check can land for it, from Errata's own landBlocker; null when it can. */ blocker: string | null };
/** Each stage a complaint passes on its way to a check that catches it next time, counted through Errata's own join. */
export type Funnel = { complaints: number; aboutAnOutput: number; falsePasses: number; canLand: number; becameCheck: number; caughtAgain: number };
/** ComplaintJoin: whether an existing reply check flags the replies the principal complained about more than the ones he did not. */
export type ReplyCheck = { check: string; replies: number; complained: number; auc: number | null; read: string };
export type Misses = Section<{ funnel: Funnel; items: MissRow[]; withCheck: number; fired: number; landRun: string; blockers: Array<{ reason: string; rows: number }>; replyChecks: ReplyCheck[] }>;
export type FlagRow = { receipt_id: string; check_id: string; artifact: string; message: string; criterion: string | null; probability: number | null; caller: string | null; question: string | null };

export type Overview = {
  v: 1;
  generatedAt: string;
  suites: Section<{ path: string; items: SuiteRow[]; passing: number; failing: number; noVerdict: number }>;
  receipts: Section<{ path: string; at: string; window: string; reconciled: number; receipted: number; coverage: number | null; bySkill: SkillCoverage[] }>;
  callers: Section<{ path: string; items: CallerRow[] }>;
  intentSuites: Section<{ path: string; skills: number; intents: number; withCases: number; cases: number; bySkill: IntentSkillRow[]; unreadable: string[] }>;
  bunker: Section<{ path: string; at: string | null; rows: number; byStatus: Record<string, number>; byType: Record<string, Record<string, number>>; skipCauses: BunkerCause[] }>;
  flags: Section<{ path: string; items: FlagRow[]; grant: { built: false; blocker: string } }>;
  runs: typeof ASSAY_RUNS;
  /** Present from overviewFull() and the CLI; the Pulse module reads it on its own slower clock. */
  misses?: Misses;
};

/**
 * The eval and climb runs Assay owns, which /assay may start and stop (only through /api/workflows/run and /stop, Pulse
 * ISA ISC-1475). A climb's results are drawn on /hillclimb, never here.
 */
export const ASSAY_RUNS: ReadonlyArray<{ workflow: string; what: string; kind: "eval" | "labels" | "climb" }> = [
  { workflow: "assay-intent-suites", what: "Re-measure every intent changed since its suite last ran, against its saved cases", kind: "eval" },
  { workflow: "reviewer-evals-daily", what: "Rebuild the reviewer's miss cases and replay what changed under today's reviewer", kind: "eval" },
  { workflow: "assay-engine-fingerprint", what: "Fingerprint the judgment engine; revert enforce rows if it moved; raise lapsing waivers", kind: "eval" },
  { workflow: "assay-judge-queue", what: "Judge queued hand-off checks and append the findings to each receipt", kind: "eval" },
  { workflow: "eval-sample-weekly", what: "Draw the weekly eval sample", kind: "eval" },
  { workflow: "label-join-hourly", what: "Join your pass and fail verdicts to the receipts on the same bytes", kind: "labels" },
  { workflow: "hillclimb-sleep", what: "The nightly climb; its experiments and results live on Hill Climb", kind: "climb" },
];

export type OverviewPaths = { results: string; runs: string; callers: string; intentSuites: string; bunker: string; receipts?: string; labels?: string };

export function defaultPaths(): OverviewPaths {
  return {
    results: lifeosPath("MEMORY", "STATE", "Evals-Results"),
    runs: runsFile(),
    callers: defaultCallersPath(),
    intentSuites: suiteDir(),
    bunker: lifeosPath("USER", "PULSE", "Bunker", "snapshot.json"),
  };
}

/** Evals-Results holds a few stores that are not suites; they are never listed as one. */
const NON_SUITE_STORES = new Set(["experiments", "visual-rubric", "fabric-duels"]);
/** Bunker probe types a model judges; every other type is code, a screenshot or the principal's attestation. */
export const JUDGED_TYPES = ["glance", "eval", "pairwise"] as const;
export const GRANT_BLOCKER = "The label grant path (Assay ISA ISC-472) is not built: no command yet mints a grant from the principal's own answer, so a tap on this page cannot count as his label. The flags are shown read-only until it is.";
const notSetUp = (reason: string): NotSetUp => ({ state: "not-set-up", reason });
const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 160);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function readSuites(dir: string): Overview["suites"] {
  if (!existsSync(dir)) return notSetUp(`No eval suite has run on this install: ${dir} does not exist.`);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (e) { return notSetUp(`The results store could not be listed: ${errText(e)}`); }
  const items: SuiteRow[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isDirectory() || name.startsWith("__") || name.startsWith(".") || NON_SUITE_STORES.has(name)) continue;
    const file = join(dir, name, "latest.json");
    const empty: SuiteRow = { suite: name, type: "regression", status: "no-verdict", reason: null, passed: null, score: null, pass_to_k: null, ts: null, cases: 0, caseRows: [] };
    if (!existsSync(file)) { items.push({ ...empty, reason: "No verdict recorded in latest.json." }); continue; }
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      if (!j || typeof j !== "object" || Array.isArray(j) || typeof j.passed !== "boolean") throw new Error("latest.json holds no verdict");
      items.push({ suite: String(j.suite ?? name), type: String(j.type ?? "regression"), status: "ok", reason: null, passed: j.passed, score: num(j.score), pass_to_k: num(j.pass_to_k), ts: typeof j.ts === "string" ? j.ts : null, cases: Array.isArray(j.cases) ? j.cases.length : 0,
        caseRows: (Array.isArray(j.cases) ? j.cases : []).map((c: Record<string, unknown>) => ({ id: String(c.id), score: num(c.mean_score), pass_to_k: num(c.pass_to_k) })).sort((a: { pass_to_k: number | null }, b: { pass_to_k: number | null }) => (a.pass_to_k ?? 1) - (b.pass_to_k ?? 1)) });
    } catch (e) {
      items.push({ ...empty, status: "unreadable", reason: `latest.json could not be read: ${errText(e)}`, ts: statSync(file).mtime.toISOString() });
    }
  }
  items.sort((a, b) => (b.ts ?? "").localeCompare(a.ts ?? "") || a.suite.localeCompare(b.suite));
  return { state: "ok", path: dir, items, passing: items.filter((s) => s.passed === true).length, failing: items.filter((s) => s.passed === false).length, noVerdict: items.filter((s) => s.passed === null).length };
}

export function readReceiptCoverage(file: string): Overview["receipts"] {
  if (!existsSync(file)) return notSetUp(`The coverage reconciler has not recorded a run: ${file} does not exist.`);
  let runs;
  try { runs = readRuns(1, file); } catch (e) { return notSetUp(`The reconciler trend could not be read: ${errText(e)}`); }
  const last = runs.at(-1);
  if (!last) return notSetUp("The reconciler trend holds no readable run line.");
  const bySkill: SkillCoverage[] = Object.entries(last.by_skill ?? {})
    .map(([skill, v]) => ({ skill, outputs: v.outputs, receipted: v.receipted, coverage: v.outputs > 0 ? Math.round((v.receipted / v.outputs) * 100) : null }))
    .sort((a, b) => b.outputs - a.outputs || a.skill.localeCompare(b.skill));
  return { state: "ok", path: file, at: last.ts, window: last.window, reconciled: last.reconciled, receipted: last.receipted, coverage: last.coverage, bySkill };
}

export function readCallers(file: string, now = Date.now()): Overview["callers"] {
  if (!existsSync(file)) return notSetUp(`No judgment caller is registered: ${file} does not exist.`);
  let root: unknown;
  try { root = JSON.parse(readFileSync(file, "utf8")); } catch (e) { return notSetUp(`The caller registry could not be parsed: ${errText(e)}`); }
  if (!root || typeof root !== "object" || Array.isArray(root)) return notSetUp("The caller registry is not a JSON object of callers.");
  const items: CallerRow[] = [];
  for (const [caller, raw] of Object.entries(root as Record<string, unknown>)) {
    if (caller === "defaults" || !raw || typeof raw !== "object") continue;
    const cfg = raw as CallerConfig;
    // A product enforcing on the principal's standing decision, which is not earned (ISC-407.1); any old waiver on it no longer counts.
    const standing = cfg.kind === "product" && (cfg.mode === "enforce" || enforcedQuestions(cfg).length > 0) && cfg.enforce_evidence?.basis === "principal-standing" && standingValid(cfg.standing, now);
    const end = cfg.waiver && !standing ? Date.parse(cfg.waiver.expires ?? "") : NaN;
    items.push({
      caller, kind: cfg.kind === "product" ? "product" : "judgment", mode: cfg.mode === "enforce" ? "enforce" : "shadow",
      questions: Object.keys(cfg.thresholds ?? {}).length, enforced: cfg.mode ? enforcedQuestions(cfg).length : 0,
      waiver: cfg.waiver && !standing ? waiverState(cfg.waiver, now) : "none", waiver_expires: standing ? null : cfg.waiver?.expires ?? null,
      waiver_days_left: Number.isFinite(end) ? Math.round(((end - now) / 86_400_000) * 10) / 10 : null,
      reverted: !!cfg.reverted,
      standing,
    });
  }
  items.sort((a, b) => (a.mode === b.mode ? 0 : a.mode === "enforce" ? -1 : 1) || a.caller.localeCompare(b.caller));
  return { state: "ok", path: file, items };
}

export function readIntentSuites(dir: string): Overview["intentSuites"] {
  if (!existsSync(dir)) return notSetUp(`No intent suite has been saved: ${dir} does not exist (IntentSuite.ts save writes them).`);
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch (e) { return notSetUp(`The intent-suite store could not be listed: ${errText(e)}`); }
  const bySkill: IntentSkillRow[] = [];
  const unreadable: string[] = [];
  for (const f of files) {
    try {
      const s = JSON.parse(readFileSync(join(dir, f), "utf8")) as { skill?: string; intents?: Record<string, { goldens?: unknown[] }> };
      if (!s || typeof s.intents !== "object" || s.intents === null) throw new Error("no intents map");
      const intents = Object.values(s.intents);
      const counts = intents.map((i) => (Array.isArray(i?.goldens) ? i.goldens.length : 0));
      bySkill.push({ skill: String(s.skill ?? f.slice(0, -5)), intents: intents.length, withCases: counts.filter((n) => n > 0).length, cases: counts.reduce((a, b) => a + b, 0) });
    } catch { unreadable.push(f.slice(0, -5)); }
  }
  bySkill.sort((a, b) => b.cases - a.cases || b.intents - a.intents || a.skill.localeCompare(b.skill));
  const sum = (k: "intents" | "withCases" | "cases") => bySkill.reduce((n, r) => n + r[k], 0);
  return { state: "ok", path: dir, skills: bySkill.length, intents: sum("intents"), withCases: sum("withCases"), cases: sum("cases"), bySkill, unreadable };
}

/** Why a judged row skipped, without its run-specific tail (paths, ids, counts), so like causes group. */
export function skipCause(detail: unknown): string {
  const t = String(detail ?? "").replace(/^verifier unavailable\s*[—-]\s*/i, "").replace(/\s*\(.*$/, "").replace(/\s+/g, " ").trim();
  return (t.length > 90 ? t.slice(0, 89) + "…" : t) || "no reason recorded";
}

export function readBunkerJudged(file: string): Overview["bunker"] {
  if (!existsSync(file)) return notSetUp(`Bunker has not written a snapshot: ${file} does not exist.`);
  let snap: { generatedAt?: string; completedAt?: string; apps?: Array<{ probes?: Array<{ type?: string; status?: string; detail?: string }> }> };
  try { snap = JSON.parse(readFileSync(file, "utf8")); } catch (e) { return notSetUp(`The Bunker snapshot could not be parsed: ${errText(e)}`); }
  if (!snap || !Array.isArray(snap.apps)) return notSetUp("The Bunker snapshot has no apps list.");
  const byStatus: Record<string, number> = {};
  const byType: Record<string, Record<string, number>> = {};
  const causes = new Map<string, number>();
  let rows = 0;
  for (const app of snap.apps) for (const p of app?.probes ?? []) {
    if (!(JUDGED_TYPES as readonly string[]).includes(String(p?.type))) continue;
    const status = String(p.status ?? "unknown"), type = String(p.type);
    rows++;
    byStatus[status] = (byStatus[status] ?? 0) + 1;
    (byType[type] ??= {})[status] = (byType[type]![status] ?? 0) + 1;
    if (status === "skip") { const c = skipCause(p.detail); causes.set(c, (causes.get(c) ?? 0) + 1); }
  }
  const skipCauses = [...causes].map(([cause, n]) => ({ cause, rows: n })).sort((a, b) => b.rows - a.rows || a.cause.localeCompare(b.cause)).slice(0, 8);
  return { state: "ok", path: file, at: snap.completedAt ?? snap.generatedAt ?? null, rows, byStatus, byType, skipCauses };
}

export function readFlags(n: number, opts: { receipts?: string; labels?: string; callers?: string } = {}): Overview["flags"] {
  try {
    const picked = pickFlags(n, { receipts: opts.receipts, labelPath: opts.labels, callersPath: opts.callers });
    const items: FlagRow[] = picked.map((f) => ({ receipt_id: f.receipt_id, check_id: f.check_id, artifact: f.artifact, message: f.message, criterion: f.derived_from ?? null, probability: f.probability ?? null, caller: f.caller ?? null, question: f.question ?? null }));
    return { state: "ok", path: opts.receipts ?? "proof receipt store", items, grant: { built: false, blocker: GRANT_BLOCKER } };
  } catch (e) { return notSetUp(`The unearned flags could not be read: ${errText(e)}`); }
}

export function overview(opts: { paths?: Partial<OverviewPaths>; flags?: number; now?: number } = {}): Overview {
  const p = { ...defaultPaths(), ...opts.paths };
  const now = opts.now ?? Date.now();
  return {
    v: 1,
    generatedAt: new Date(now).toISOString(),
    suites: readSuites(p.results),
    receipts: readReceiptCoverage(p.runs),
    callers: readCallers(p.callers, now),
    intentSuites: readIntentSuites(p.intentSuites),
    bunker: readBunkerJudged(p.bunker),
    flags: readFlags(opts.flags ?? 12, { receipts: p.receipts, labels: p.labels, callers: p.callers }),
    runs: ASSAY_RUNS,
  };
}

/** The workflow that lands a shadow standing check for each false pass whose drafted check fires on the complained-about output. */
export const LAND_RUN = "errata-misses-daily";

type JoinMod = typeof import("../ERRATA/OutputJoin.ts");
/**
 * ISC-1139: Errata's false passes through Errata's own join (cache-only attribution, so no engine is asked), each joined to the
 * standing check whose case names its erratum, with the receipts that check has fired in. Slow, nearly all
 * of it the attribution read, so Pulse runs it on its own slower clock.
 */
export async function readMisses(opts: { join?: JoinMod; store?: unknown } = {}): Promise<Misses> {
  let oj: JoinMod;
  let store: unknown;
  try {
    oj = opts.join ?? (await import("../ERRATA/OutputJoin.ts"));
    store = opts.store ?? new (await import("../ERRATA/Store.ts")).ErrataStore();
  } catch (e) { return notSetUp(`Errata's join could not be loaded: ${errText(e)}`); }
  try {
    const src = oj.loadSources();
    const rows = oj.complaintRows(store as never);
    const attribution = await oj.attributeComplaints(rows, src, { cacheOnly: true });
    const fp = oj.falsePasses(rows, src, {}, attribution);
    const byErratum = new Map<string, { id: string; skill: string; retired: boolean }>();
    for (const [skill, checks] of src.standing) for (const c of checks) if (c.case) byErratum.set(c.case.erratum_id, { id: c.id, skill, retired: !!c.retired });
    const fired = new Map<string, number>();
    if (byErratum.size) {
      const ids = new Set([...byErratum.values()].map((c) => c.id));
      for (const [, r] of src.receipts()) for (const f of r.findings ?? []) if (f.check && ids.has(f.check)) fired.set(f.check, (fired.get(f.check) ?? 0) + 1);
    }
    const items: MissRow[] = fp.map((f) => {
      const c = byErratum.get(f.erratum_id);
      let blocker: string | null = null;
      try { blocker = c ? null : oj.landBlocker(f); } catch (e) { blocker = `could not tell: ${errText(e)}`; }
      return {
        blocker,
        erratum_id: f.erratum_id, ts: f.ts, skill: f.skill, complaint: f.complaint_text ?? f.complaint, defect: f.defect ?? null,
        artifact: f.artifact ? f.artifact.split("/").filter(Boolean).pop() ?? null : null, receipt_id: f.receipt_id,
        check: c ? { ...c, fired: fired.get(c.id) ?? 0 } : null,
      };
    }).sort((a, b) => b.ts.localeCompare(a.ts));
    // The funnel, each stage from the same join the false passes come from.
    const outputById = new Map(src.outputs.map((l) => [l.output_id, l]));
    // The funnel counts what Errata's join counts as a complaint (praise, questions and feature requests are not).
    const complaintKind = rows.filter((r) => oj.COMPLAINT_KINDS.has(String((r as { kind?: string }).kind)));
    const linked = complaintKind.map((r) => ((r as { context?: { output_ids?: string[] } }).context?.output_ids ?? []).map((id) => outputById.get(id)).filter((l) => l !== undefined));
    const aboutAnOutput = linked.filter((ls) => ls.length > 0).length;
    const withCheck = items.filter((m) => m.check).length;
    const funnel: Funnel = { complaints: complaintKind.length, aboutAnOutput, falsePasses: items.length, canLand: items.filter((m) => !m.check && m.blocker === null).length, becameCheck: withCheck, caughtAgain: items.filter((m) => (m.check?.fired ?? 0) > 0).length };
    const reasons = new Map<string, number>();
    for (const m of items) if (m.blocker) reasons.set(m.blocker, (reasons.get(m.blocker) ?? 0) + 1);
    let replyChecks: ReplyCheck[] = [];
    try {
      const cj = await import("./ComplaintJoin.ts");
      const complaints = cj.readComplaints();
      replyChecks = cj.measure([...cj.doneCheckVerdicts(), ...cj.plainLeadVerdicts()], complaints).map((r) => ({ check: `${r.caller} · ${r.question}`, replies: r.n, complained: r.complained, auc: r.auc, read: r.read }));
    } catch { replyChecks = []; }
    return { state: "ok", funnel, items, withCheck, fired: funnel.caughtAgain, landRun: LAND_RUN, blockers: [...reasons].map(([reason, n]) => ({ reason, rows: n })).sort((a, b) => b.rows - a.rows), replyChecks };
  } catch (e) { return notSetUp(`Errata's false passes could not be read: ${errText(e)}`); }
}

/** The overview with the slower misses read: what `Assay.ts overview --json` prints. */
export async function overviewFull(opts: Parameters<typeof overview>[0] & { join?: JoinMod; store?: unknown } = {}): Promise<Overview> {
  return { ...overview(opts), misses: await readMisses({ join: opts.join, store: opts.store }) };
}

function line(label: string, s: { state: string } & Record<string, unknown>, ok: () => string): string {
  return `${label.padEnd(14)}${s.state === "ok" ? ok() : `not set up: ${(s as NotSetUp).reason}`}`;
}

export function formatOverview(o: Overview): string {
  return [
    ...(o.misses ? [line("misses", o.misses, () => { const m = o.misses as Extract<Misses, { state: "ok" }>; const f = m.funnel; return `${f.complaints} complaints · ${f.aboutAnOutput} about an output · ${f.falsePasses} passed its checks, then called wrong · ${f.canLand} can land · ${f.becameCheck} became a check · ${f.caughtAgain} caught again`; })] : []),
    line("suites", o.suites, () => { const s = o.suites as Extract<Overview["suites"], { state: "ok" }>; return `${s.items.length} suites · ${s.passing} passing · ${s.failing} failing · ${s.noVerdict} no verdict`; }),
    line("receipts", o.receipts, () => { const r = o.receipts as Extract<Overview["receipts"], { state: "ok" }>; return `${r.receipted}/${r.reconciled} outputs receipted (${r.coverage ?? "n/a"}%) over ${r.window} to ${r.at.slice(0, 16)} · ${r.bySkill.length} skills`; }),
    line("callers", o.callers, () => { const c = o.callers as Extract<Overview["callers"], { state: "ok" }>; return `${c.items.length} callers · ${c.items.filter((x) => x.mode === "enforce").length} enforce · ${c.items.filter((x) => x.waiver === "active").length} on an active waiver · ${c.items.filter((x) => x.standing).length} on a standing decision, not earned`; }),
    line("intent suites", o.intentSuites, () => { const s = o.intentSuites as Extract<Overview["intentSuites"], { state: "ok" }>; return `${s.intents} intents in ${s.skills} skills · ${s.withCases} with a saved case · ${s.cases} cases${s.unreadable.length ? ` · ${s.unreadable.length} unreadable` : ""}`; }),
    line("bunker judged", o.bunker, () => { const b = o.bunker as Extract<Overview["bunker"], { state: "ok" }>; return `${b.rows} rows · ${Object.entries(b.byStatus).map(([k, v]) => `${v} ${k}`).join(" · ")}${b.skipCauses[0] ? ` · top skip: ${b.skipCauses[0].cause} (${b.skipCauses[0].rows})` : ""}`; }),
    line("flags", o.flags, () => { const f = o.flags as Extract<Overview["flags"], { state: "ok" }>; return `${f.items.length} unearned flags waiting · labels need the grant path (ISC-472)`; }),
  ].join("\n");
}

export async function overviewMain(argv: string[]): Promise<number> {
  const i = argv.indexOf("--flags");
  const n = i >= 0 ? Number(argv[i + 1]) : 12;
  if (!Number.isInteger(n) || n < 0 || n > 100) { console.error("overview: --flags takes a whole number from 0 to 100"); return 1; }
  const o = argv.includes("--no-misses") ? overview({ flags: n }) : await overviewFull({ flags: n });
  console.log(argv.includes("--json") ? JSON.stringify(o) : formatOverview(o));
  return 0;
}

if (import.meta.main) overviewMain(process.argv.slice(2)).then((c) => process.exit(c));
