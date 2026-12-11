#!/usr/bin/env bun
/**
 * Read-only estate triage for the tier ladder of Assay's judgment layer (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 * Classification only: never draft or run a verifier, never edit an ISA.
 *
 *   bun LIFEOS/TOOLS/IscTierTriage.ts --estate [--offline] [--out <dir>]
 *
 * Every manual Test Strategy row in the census is classed retire, codable, readable, taste, prose or keep-manual.
 * Drafting the checks for codable and readable rows is Assay's Compile.ts (skills/Assay/Tools/Compile.ts).
 */
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { parseDocument } from "yaml";
import { censusRoots, isaFiles } from "./EvalCensus.ts";
import { invariant } from "./Invariant.ts";
import { defaultLogPath, safeCallerConfig, todayUsage, decide, judgeMany, thresholdRows, type ManyResult } from "../ASSAY/Assay.ts";
import { redactForEngine } from "../ASSAY/Engine.ts";
import { parseIsaClaimsText, isaBody, type IsaClaim } from "./lib/IsaClaims.ts";
import { isTestStrategyHeader, normalizeTypeWord, parseTestStrategyText, resolveColumns, splitRow, type DroppedRow, type InvalidRow, type Probe } from "./lib/IsaTestStrategy.ts";
import { PROPOSAL_VERSION, renderProposal, sha256, type Classification, type ClassifierPath, type Confirmation, type IscTierProposal, type ProposalRow } from "./lib/IscTierProposal.ts";

// ── Manual-row classification ───────────────────────────────────────────────
// Moved here from IscTier.ts on 2026-11-15, when IscTier's propose, shadow and apply path was retired
// (Assay's Compile.ts is the one eval proposer). Triage is the only caller left: it reads every manual
// row, retires dead duplicates, and classifies the rest through the shadow caller below.

export const CLASSIFY_CALLER = "isc-tier-classify";
/** How much of a row's state is sent to the engine. */
const MAX_OUTPUT_CHARS = 8_000;

// ── Reading the ISA ─────────────────────────────────────────────────────────

export interface ManualRow {
  probe: Probe;
  claim: string;
  claimLine: number | null;
  /**
   * Which manual row this is among the ones sharing its ISC id, 1-based. One
   * criterion routinely carries several manual checks — a production app ISA can have
   * several such ids — so the id alone does not name a row, and a question file named
   * after the id alone would silently overwrite its sibling.
   */
  occurrence: number;
  /** Every other Test Strategy row of the same criterion. ISC-35 reads these to spot a dead duplicate. */
  siblings?: Probe[];
}

/** Every `manual` Test Strategy row, paired with its criterion prose when the ISA has one. */
export function manualRows(isaPath: string): ManualRow[] {
  const text = readFileSync(isaPath, "utf8");
  return pairManualRows(parseTestStrategyText(text, isaPath).probes, text, isaPath);
}

function pairManualRows(probes: Probe[], text: string, isaPath: string): ManualRow[] {
  const bodyLines = isaBody(text).split(/\r?\n/);
  const claims = new Map<string, IsaClaim>();
  for (const c of parseIsaClaimsText(text, { path: isaPath }).claims) if (!claims.has(c.id)) claims.set(c.id, c);
  const seen = new Map<string, number>();
  // Every other row of the same criterion, manual or not. ISC-35 reads these to see
  // whether a manual row is a dead duplicate of a real one.
  const byIsc = new Map<string, Probe[]>();
  for (const p of probes) byIsc.set(p.isc, [...(byIsc.get(p.isc) ?? []), p]);
  return probes.filter((p) => p.type === "manual").map((probe) => {
    const c = claims.get(probe.isc);
    const raw = c ? (bodyLines[c.line - 1] ?? "") : "";
    const occurrence = (seen.get(probe.isc) ?? 0) + 1;
    seen.set(probe.isc, occurrence);
    const siblings = (byIsc.get(probe.isc) ?? []).filter((p) => p !== probe);
    return { probe, claim: claimProse(raw), claimLine: c?.line ?? null, occurrence, siblings };
  });
}

/** The readable sentence of a criterion line: prefix, id and the trailing Evidence/Falsifier bookkeeping removed. */
export function claimProse(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[^\]]*\]\s*)?/, "")
    .replace(/^\**(?:Anti-(?:claim|criterion)\s+|Anti:\s*)?`?[A-Za-z][A-Za-z0-9.-]*`?\**\s*(?::|[—–])\s*/, "")
    .replace(/\s*(?:Falsifier|Evidence|Probe)\s*:.*$/i, "")
    .trim();
}

// ── Retiring a dead duplicate (ISC-35) ──────────────────────────────────────
//
// A superseded manual placeholder whose criterion already has a deterministic row needs no further check.
// Skip it when looking for candidates for an assertion or a question, and
// drafting for them is how a table fills with checks that duplicate each other.
// Such a row leaves the table instead of moving down the ladder.

/** A check cell that says outright it is no longer the real check. */
const SUPERSEDED = /\b(supersede[ds]?|superseding|legacy placeholder|placeholder|deprecated|obsolete|no longer (?:used|the check)|replaced by|retired|duplicate of)\b/i;

/** Compare check cells the way a reader does: case, backticks and padding are not content. */
function normalizeCheck(text: string): string {
  return text.toLowerCase().replace(/`/g, "").replace(/\s+/g, " ").replace(/[.;:,]+$/, "").trim();
}

/**
 * Is one check the opening of the other? A manual row left behind when a real
 * row was written is routinely the same sentence, truncated. The floor keeps a
 * short cell like "passes" from matching half the table.
 */
export function prefixMatch(a: string, b: string): boolean {
  const x = normalizeCheck(a);
  const y = normalizeCheck(b);
  if (x === "" || y === "") return false;
  const shorter = x.length <= y.length ? x : y;
  const longer = shorter === x ? y : x;
  if (shorter.length < 12) return false;
  return longer.startsWith(shorter);
}

export interface RetireVerdict { retire: boolean; reason: string; covered_by: string[] }

/**
 * Should this manual row leave the table? Only when the criterion is already
 * checked by something that is not a manual row, AND this row either says it is
 * superseded or reads as a truncated copy of one of those rows. Both halves are
 * required: a criterion with a real row may still carry a genuine extra manual
 * check, and a row that calls itself a placeholder while being the ONLY check
 * of its criterion is an unverified criterion, not a duplicate.
 */
export function retireVerdict(row: ManualRow): RetireVerdict {
  const siblings = (row.siblings ?? []).filter((p) => p.type !== "manual");
  if (siblings.length === 0) return { retire: false, reason: "", covered_by: [] };
  const covered_by = siblings.map((p) => `${p.isc} (${p.type})`);
  const check = row.probe.check ?? "";
  if (SUPERSEDED.test(check)) {
    return {
      retire: true,
      covered_by,
      reason: `retire: the check cell says it is superseded or a placeholder, and the criterion already has ${siblings.length} non-manual row(s): ${covered_by.join(", ")}`,
    };
  }
  const twin = siblings.find((p) => prefixMatch(check, p.check ?? ""));
  if (twin) {
    return {
      retire: true,
      covered_by,
      reason: `retire: this check is a prefix of the ${twin.type} row's check on the same criterion, so it duplicates it: ${covered_by.join(", ")}`,
    };
  }
  return { retire: false, reason: "", covered_by: [] };
}

// ── Classification ──────────────────────────────────────────────────────────

const TASTE_WORDS = /\b(taste|aesthetic|beautiful|elegan\w*|delight\w*|polish\w*|feel|feels|reads?\s+well|voice|tone|prose|copy|wording|design|visual\w*|looks?\s+(?:good|right|professional)|euphoric|surprise|judgment\s+call|subjective|pleasing|craft)\b/i;
const CODE_WORDS = /\b(exit|status|http|\d{3}\b|returns?|file|path|command|grep|rg\b|regex|test|tests|hash|sha256|count|counts?|zero|never|exists?|present|absent|contains?|matches|equals|json|yaml|schema|parses?|flag|env|compiles?|typecheck|lint|byte|bytes|diff|row|rows|column|header|endpoint|response|field|key|id\b|idempotent|timestamp)\b/i;
const READ_WORDS = /\b(reads?|readable|states?|explains?|describes?|documents?|says?|carries?|names?|mentions?|covers?|reflects?|consistent|accurate|correct\w*|clear|complete|coherent|matches\s+the\s+intent|meaning|summar\w+|narrative|rationale|reason)\b/i;

function countHits(re: RegExp, text: string): number {
  const g = new RegExp(re.source, `${re.flags.includes("g") ? re.flags : `${re.flags}g`}`);
  return (text.match(g) ?? []).length;
}

/**
 * The deterministic classifier, used whenever the engine is off, refused or
 * failing. Crude by construction — its output is a draft a person ratifies —
 * but it must never be silent about which path decided, because "a judgment
 * made by keyword" and "a judgment made by a model" are different evidence.
 *
 * Ties break to `readable`: the middle rung costs a question file a human reads
 * before it is ratified, where a wrong `codable` guess costs a drafted assert
 * that may go green on nothing.
 */
export function classifyByKeyword(text: string): { classification: Classification; reason: string } {
  const taste = countHits(TASTE_WORDS, text);
  const code = countHits(CODE_WORDS, text);
  const read = countHits(READ_WORDS, text);
  if (taste > code && taste >= read) return { classification: "taste", reason: `keyword fallback: ${taste} taste cue(s) outweigh ${code} code and ${read} reading cue(s)` };
  if (code > read && code > taste) return { classification: "codable", reason: `keyword fallback: ${code} code cue(s) outweigh ${read} reading and ${taste} taste cue(s)` };
  return { classification: "readable", reason: `keyword fallback: ${read} reading, ${code} code, ${taste} taste cue(s) — no code majority, so a person or a question must read the state` };
}

/**
 * The state every classification question reads. Named fields, referred to by
 * backticked name in the instructions, because a question that says "the thing
 * below" makes the engine guess which part of the state it means.
 */
const CLASSIFY_STATE_FIELDS = "`criterion` is one ideal-state criterion from a software project. `check` is the one-line description of how a person checks it by hand today. `expected` is what they expect that check to show.";

/** The question id whose registry threshold confirms a `codable` choice. */
export const SHELL_SETTLES_ID = "shell-settles";

/**
 * Two questions, one call.
 *
 * The first framing asked for a tier with three loose descriptions and pulled
 * hard toward `codable`: on a production app ISA it answered codable for nearly
 * every row, including rows that plainly turn on reading a rendered page. The definitions are
 * now literal and mutually exclusive, each carrying the test a reader applies,
 * and the ordering rule says take the FIRST that fits so the options cannot
 * overlap their way into the wrong answer.
 *
 * The noul beside it is a second, independent route to the same fact. A choice
 * of `codable` that the noul does not confirm is recorded as readable: one
 * question saying "a command could do this" is a criterion worth a second opinion,
 * because a wrongly-codable row becomes a drafted assert that marks a criterion
 * verified without ever reading the artifact.
 */
const CLASSIFY_QUESTIONS = {
  tier: {
    type: "choice" as const,
    instructions: [
      CLASSIFY_STATE_FIELDS,
      "",
      "Decide which ONE of three kinds `criterion` is. The three are mutually exclusive. Apply the tests in the order written and take the first that fits.",
      "",
      "codable — a shell command that reads no prose and looks at no rendered output can decide `criterion` outright. The test: could it be settled by an exit status, an HTTP status code, a count, a hash, whether a file exists, whether a schema parses, or an exact string match? If yes, `criterion` is codable.",
      "",
      "readable — a competent reader must read the artifact's content, or look at how it renders, to decide `criterion`, and `criterion` can be stated as one yes/no question or one ordered ladder. The test: would two careful readers who both read the artifact reach the same verdict? If yes, and no shell command can get there, `criterion` is readable.",
      "",
      "taste — only the project owner's own preference settles `criterion`. The test: does it turn on whether something looks right, feels right, or reads well? If yes, `criterion` is taste, even when reading is also involved.",
    ].join("\n"),
    criteria: {
      codable: "A shell command reading no prose and no render decides it: exit status, HTTP status, count, hash, file presence, schema parse, exact string.",
      readable: "A competent reader must read the content or look at the render, and two careful readers would agree on the verdict.",
      taste: "Only the project owner's preference settles it: whether it looks right, feels right, or reads well.",
    },
  },
  [SHELL_SETTLES_ID]: {
    type: "noul" as const,
    instructions: [
      CLASSIFY_STATE_FIELDS,
      "",
      "Would a shell command that reads no prose and looks at no rendered output settle `criterion`?",
      "",
      "Answer yes only when such a command could decide it from an exit status, an HTTP status code, a count, a hash, whether a file exists, whether a schema parses, or an exact string match.",
      "Answer no when a person has to read the artifact's content, or look at how it renders, to decide.",
    ].join("\n"),
  },
};

export interface ClassifyOptions {
  /** Triage pools all row questions over one ISA state, costing one registry call. */
  poolPerIsa?: boolean;
  offline?: boolean;
  env?: NodeJS.ProcessEnv;
  logPath?: string;
  callersPath?: string;
  session?: string;
  /** Test seam, passed straight through to Glance: replaces global fetch. */
  fetchImpl?: typeof fetch;
  /** Test seam, passed straight through to Glance: replaces key resolution. */
  apiKey?: string;
}

interface ClassifyOutcome { classification: Classification; by: ClassifierPath; reason: string; confidence?: number; confirmation?: Confirmation }

/**
 * The one address of a manual row: its ISC id plus its position among the rows
 * sharing that id. Used as the judgeMany item key (which must be unique, or the
 * whole batch is refused before a single call goes out) and as the key of the
 * verdict map. Keying either by id alone silently collapses a criterion's several
 * manual checks into one.
 */
export const rowKey = (r: ManualRow): string => `${r.probe.isc}#${r.occurrence}`;

/**
 * Classify every manual row. The engine is asked once for the whole batch
 * through `judgeMany` (a judgment is quick and independent of
 * every other one, so a batch is a pool, never a loop); any row the engine
 * cannot answer falls back to keywords individually, and the proposal records
 * which path decided each row.
 */
export async function classifyRows(rows: ManualRow[], opts: ClassifyOptions = {}): Promise<Map<string, ClassifyOutcome>> {
  const out = new Map<string, ClassifyOutcome>();
  const textOf = (r: ManualRow): string => `${r.claim} ${r.probe.check} ${r.probe.threshold}`.trim();
  if (opts.offline || rows.length === 0) {
    for (const r of rows) out.set(rowKey(r), { ...classifyByKeyword(textOf(r)), by: "fallback" });
    return out;
  }
  let results: ManyResult[] = [];
  try {
    if (opts.poolPerIsa) {
      const cfg = safeCallerConfig(CLASSIFY_CALLER, opts.callersPath);
      if (!cfg || cfg.mode !== "shadow") throw new Error("triage requires the registered shadow classify caller");
      const state = Object.fromEntries(rows.map((r, i) => [`row${i}`, {
        criterion: r.claim || r.probe.check, check: r.probe.check, expected: r.probe.threshold,
      }]));
      const questions = Object.fromEntries(rows.flatMap((_, i) => Object.entries(CLASSIFY_QUESTIONS).map(([id, q]) => [
        `row${i}-${id}`, { ...q, instructions: `Read only state.row${i} for this question.\n${q.instructions}` },
      ])));
      const questionJoins = Object.fromEntries(rows.flatMap((_, i) => Object.keys(CLASSIFY_QUESTIONS).map((id) => [
        `row${i}-${id}`, { turn: rowKey(rows[i]!), question: id },
      ])));
      const pooled = (await judgeMany([{ key: opts.session ?? "isa", state: JSON.parse(redactForEngine(JSON.stringify(state), JSON.stringify(state).length)), questions, questionJoins }], {}, {
        caller: CLASSIFY_CALLER, env: opts.env, logPath: opts.logPath, callersPath: opts.callersPath,
        session: opts.session, fetchImpl: opts.fetchImpl, apiKey: opts.apiKey, retries: 0, concurrency: 1,
      }))[0]!;
      results = rows.map((r, i) => ({ key: rowKey(r), error: pooled.error, result: pooled.result ? Object.fromEntries(
        Object.keys(CLASSIFY_QUESTIONS).filter((id) => pooled.result![`row${i}-${id}`]).map((id) => [id, pooled.result![`row${i}-${id}`]]),
      ) : null }));
    } else {
    results = await judgeMany(
      rows.map((r) => ({
        key: rowKey(r),
        state: redactForEngine(JSON.stringify({ criterion: r.claim || r.probe.check, check: r.probe.check, expected: r.probe.threshold }), MAX_OUTPUT_CHARS),
      })),
      CLASSIFY_QUESTIONS,
      { caller: CLASSIFY_CALLER, env: opts.env, logPath: opts.logPath, callersPath: opts.callersPath, session: opts.session, fetchImpl: opts.fetchImpl, apiKey: opts.apiKey },
    );
    }
  } catch (e) {
    // A batch-level failure (disabled engine, missing key, spent budget) is not
    // an error here: the whole point of the fallback is that triage finishes.
    results = rows.map((r) => ({ key: rowKey(r), result: null, error: (e as Error)?.message ?? String(e) }));
  }
  // The bar the noul has to clear before a `codable` choice is believed. From
  // the registry, like every other threshold in this system; recorded here, and
  // cleared through decide() inside confirmCodable.
  const bar = thresholdRows(safeCallerConfig(CLASSIFY_CALLER, opts.callersPath))[SHELL_SETTLES_ID]?.value;
  const byKey = new Map(results.map((r) => [r.key, r]));
  for (const r of rows) {
    const key = rowKey(r);
    const answer = byKey.get(key)?.result?.tier;
    const pick = answer?.answer.type === "choice" ? answer.answer.choice : null;
    if (pick === "codable" || pick === "readable" || pick === "taste") {
      const p = answer!.answer.type === "choice" ? answer!.answer.probabilities?.[pick] : undefined;
      const certainty = typeof p === "number" ? ` at p=${p.toFixed(2)}` : "";
      const confirmation = confirmCodable(byKey.get(key)?.result?.[SHELL_SETTLES_ID]?.answer, bar, opts.callersPath);
      const base = { by: "engine-shadow" as const, ...(typeof p === "number" ? { confidence: p } : {}), confirmation };
      if (pick === "codable" && !confirmation.confirmed) {
        out.set(key, { ...base, classification: "readable", reason: `codable criterion not confirmed by the noul — ${confirmation.note}` });
        continue;
      }
      out.set(key, { ...base, classification: pick, reason: `Glance answered ${pick}${certainty} under ${CLASSIFY_CALLER} (shadow); a person still ratifies it` });
      continue;
    }
    const why = byKey.get(key)?.error;
    const fb = classifyByKeyword(textOf(r));
    out.set(key, { ...fb, by: "fallback", reason: why ? `${fb.reason} (engine unavailable: ${why})` : fb.reason });
  }
  return out;
}

/**
 * Does the `shell-settles` noul back up a `codable` choice? Unconfirmed on
 * anything short of a clear yes — a missing answer, a missing registry bar and
 * a probability below it all mean the same thing here, which is that one
 * question said "a command could do this" and nothing corroborated it.
 *
 * Deliberately conservative: a wrongly-codable row becomes a drafted shell
 * assert that marks a criterion verified without ever reading the artifact, which
 * is the failure this whole feature exists to prevent. A wrongly-readable row
 * costs a question file a person deletes.
 */
export function confirmCodable(answer: unknown, bar: number | undefined, callersPath?: string): Confirmation {
  const question = SHELL_SETTLES_ID;
  if (typeof bar !== "number") {
    return { question, confirmed: false, note: `no ${SHELL_SETTLES_ID} bar registered for caller ${CLASSIFY_CALLER}, so nothing can confirm a codable choice` };
  }
  const a = answer as { type?: string; noul?: number } | undefined;
  if (!a || a.type !== "noul" || !Number.isFinite(a.noul)) {
    return { question, bar, confirmed: false, note: "the engine returned no usable answer to whether a shell command would settle the criterion" };
  }
  const probability = a.noul as number;
  // The noul's raw probability of yes at or above the registered bar, read from decide().yes (never compared here).
  const decision = decide(CLASSIFY_CALLER, SHELL_SETTLES_ID, { type: "noul", noul: probability }, callersPath);
  const confirmed = decision.yes === true;
  return {
    question, bar, probability, confirmed,
    note: confirmed
      ? "a shell command with no reading would settle this criterion"
      : "asked separately, the engine did not say a shell command with no reading would settle this criterion",
  };
}

// ── Estate triage ────────────────────────────────────────────────────────────
export const TRIAGE_CLASSES = ["retire", "codable", "readable", "taste", "prose", "keep-manual"] as const;
export const STALE_WORK_AGE_MS = 21 * 24 * 60 * 60 * 1000;
export type TriageClass = typeof TRIAGE_CLASSES[number];
type Counts = Record<TriageClass, number>;
const counts = (): Counts => Object.fromEntries(TRIAGE_CLASSES.map(c => [c, 0])) as Counts;
export interface TriageRow {
  isc: string; occurrence: number; check: string; threshold: string; claim: string;
  classification: TriageClass; classified_by: ClassifierPath; reason: string; covered_by?: string[];
}
export interface TriageIsa {
  isa: string; scope: "live" | "history" | "duplicate"; rows: TriageRow[]; counts: Counts; movable: number; proposal?: string; duplicate_of?: string; history_reason?: "closed" | "stale";
}
export interface TriageOptions extends ClassifyOptions { out?: string; roots?: string[] }

export function triageScope(isa: string, text = readFileSync(isa, "utf8"), now = Date.now()): "live" | "history" {
  if (!/\/MEMORY\/WORK\//.test(realpathSync(isa))) return "live";
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!front) return "live";
  // Census includes historical documents with duplicate bookkeeping keys.
  // Read the phase without letting unrelated YAML diagnostics abort the estate.
  const phase = parseDocument(front, { uniqueKeys: false }).get("phase");
  if (typeof phase === "string" && /^(complete|done|closed|learn|archived)$/i.test(phase.trim())) return "history";
  return now - statSync(isa).mtimeMs > STALE_WORK_AGE_MS ? "history" : "live";
}

function historyReason(isa: string, text: string, now = Date.now()): "closed" | "stale" | undefined {
  if (triageScope(isa, text, now) !== "history") return undefined;
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const phase = front ? parseDocument(front, { uniqueKeys: false }).get("phase") : undefined;
  return typeof phase === "string" && /^(complete|done|closed|learn|archived)$/i.test(phase.trim()) ? "closed" : "stale";
}

function gitWorktree(isa: string): { linked: boolean; mainIsa?: string } {
  try {
    const realIsa = realpathSync(isa);
    const [gitDir, commonDir, top] = execFileSync("git", ["-C", dirname(realIsa), "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split(/\r?\n/);
    if (!gitDir || !commonDir || !top) return { linked: false };
    const linked = gitDir !== commonDir;
    if (!linked) return { linked: false };
    return { linked: true, mainIsa: resolve(dirname(commonDir), relative(top, realIsa)) };
  } catch { return { linked: false }; }
}

/** Compare criteria and manual rows before suppressing an ISA's worklist entry. */
function isaSignature(isa: string, text: string, entries: ReturnType<typeof readRows>): string | undefined {
  if (!entries.length || entries.some((entry) => !entry.source)) return;
  const lines = isaBody(text).split(/\r?\n/);
  const criteria = parseIsaClaimsText(text, { path: isa, includeParents: true }).claims
    .map((c) => JSON.stringify([c.id, c.anti, claimProse(lines[c.line - 1] ?? "")])).sort();
  const rows = entries.map(({ source }) => JSON.stringify(source!.probe)).sort();
  return JSON.stringify([criteria, rows]);
}

/** Bookkeeping is not an assertion about an artifact. Explicit human decisions stay human. */
export function triageOnlyClass(row: Pick<TriageRow, "check" | "claim">): "prose" | "keep-manual" | null {
  const check = row.check.trim();
  if (/\bhistorical (?:event|notes?|record|evidence only)\b|\bno ongoing state(?: to assert)?\b/i.test(check)) return "prose";
  if (/^(?:shipped(?:\s+(?:in|at)\b|\s*[:—–-]|$)|commit (?:narrative|record)\b|(?:implemented|landed|completed|delivered) in\b)/i.test(check)
    && !/\b(?:verify|check|assert|must|should|returns?|contains?|exists?)\b/i.test(check)) return "prose";
  if (/\b(?:owner|human|person|principal)\b.{0,35}\b(?:sign.off|approval|approves?|ratif\w*|attestation)\b|\b(?:keep manual|remain manual|physical inspection|in.person)\b/i.test(`${check} ${row.claim}`)) return "keep-manual";
  if (!check || /^(?:manual|attested|pending|tbd|n\/a|—|-)$/i.test(check)) return "keep-manual";
  return null;
}

/** Use execution-parser results as the census. Locate rejected diagnostics for stable row numbering. */
function readRows(isa: string, text: string): { row: TriageRow; source?: ManualRow }[] {
  const strategy = parseTestStrategyText(text, isa);
  const accepted = pairManualRows(strategy.probes, text, isa);
  const seen = new Map<string, number>();
  const result: { row: TriageRow; source?: ManualRow }[] = [];
  const add = (isc: string, check: string, threshold: string, reason: string, source?: ManualRow) => {
    const occurrence = (seen.get(isc) ?? 0) + 1;
    seen.set(isc, occurrence);
    if (source) source.occurrence = occurrence;
    result.push({ source, row: { isc, occurrence, check, threshold, claim: source?.claim ?? "",
      classification: "keep-manual", classified_by: "fallback", reason } });
  };
  const addAccepted = (source: ManualRow) => {
    const { isc, check, threshold } = source.probe;
    add(isc, check, threshold, "", source);
  };
  const invalid = Map.groupBy(strategy.invalid ?? [], (row: InvalidRow) => row.raw);
  const dropped = Map.groupBy(strategy.dropped, (row: DroppedRow) => row.raw);
  if (invalid.size || dropped.size) {
    let fence: string | undefined;
    let section = false;
    let columns = resolveColumns(null);
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (fence) {
        if (line.length >= fence.length && [...line].every((c) => c === fence![0])) fence = undefined;
        continue;
      }
      const open = /^(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
      if (open) { fence = open[1] ?? open[2]; continue; }
      if (line.startsWith("## ")) {
        section = /^##\s+Test Strategy\s*$/i.test(line);
        if (!section) columns = resolveColumns(null);
        continue;
      }
      if (!section || !line.startsWith("|")) continue;
      const cells = splitRow(line);
      if (isTestStrategyHeader(cells)) { columns = resolveColumns(cells); continue; }
      const invalidRow = invalid.get(line)?.shift();
      if (invalidRow) {
        add(invalidRow.isc, invalidRow.check, cells[columns.threshold] ?? "", "execution parser marked this row invalid; repair it before migration");
      } else if (normalizeTypeWord(cells[columns.type] ?? "") === "manual") {
        const isc = cells[columns.isc] ?? "";
        const check = cells[columns.check] ?? "";
        const diagnostic = dropped.get(line)?.shift();
        if (diagnostic) {
          add(isc, check, cells[columns.threshold] ?? "", `execution parser rejected this manual row: ${diagnostic.reason}`);
        } else if (accepted[0]?.probe.isc === isc && accepted[0].probe.check === check) {
          addAccepted(accepted.shift()!);
        }
      }
    }
  }
  for (const source of accepted) addAccepted(source);
  return result;
}

export function assertRetireSibling(row: ManualRow): void {
  invariant(row.siblings?.some(p => p.isc === row.probe.isc && p.type !== "manual"), `retire ${rowKey(row)} requires a non-manual sibling on the same criterion`);
}

export async function triage(opts: TriageOptions = {}) {
  const out = resolve(opts.out ?? "LIFEOS/MEMORY/WORK/isc-tier-triage");
  const files = await isaFiles(opts.roots ?? censusRoots(opts.env));
  const isas: TriageIsa[] = [];
  const proposals: { path: string; value: IscTierProposal }[] = [];
  const totals = { all: counts(), live: counts(), history: counts(), duplicate: counts(), isas: { live: 0, history: 0, duplicate: 0 } };
  const source = files.map(isa => {
    const original = readFileSync(isa, "utf8");
    const entries = readRows(isa, original);
    return { isa, original, entries, signature: isaSignature(isa, original, entries), worktree: gitWorktree(isa) };
  });
  const signatures = new Map<string, typeof source>();
  for (const item of source) {
    const { signature } = item;
    if (!signature) continue;
    signatures.set(signature, [...(signatures.get(signature) ?? []), item]);
  }
  const duplicateOf = new Map<string, string>();
  for (const group of signatures.values()) {
    if (group.length < 2) continue;
    const canonical = [...group].sort((a, b) => Number(a.worktree.linked) - Number(b.worktree.linked) || realpathSync(a.isa).length - realpathSync(b.isa).length || realpathSync(a.isa).localeCompare(realpathSync(b.isa)))[0]!;
    for (const item of group) if (item !== canonical) duplicateOf.set(item.isa, canonical.isa);
  }
  const byPath = new Map(source.map((item) => [realpathSync(item.isa), item]));
  for (const item of source) {
    const mainIsa = item.worktree.mainIsa;
    if (!mainIsa || !item.signature) continue;
    try {
      const canonical = realpathSync(mainIsa);
      if (canonical === realpathSync(item.isa) || !statSync(canonical).isFile()) continue;
      const mainEntry = byPath.get(canonical);
      const text = mainEntry?.original ?? readFileSync(canonical, "utf8");
      const signature = mainEntry ? mainEntry.signature : isaSignature(canonical, text, readRows(canonical, text));
      if (signature === item.signature) duplicateOf.set(item.isa, canonical);
    } catch { /* No readable canonical ISA. */ }
  }
  let engineRows = 0;
  const offline = opts.offline || (opts.env ?? process.env).LIFEOS_GLANCE_DISABLED === "1";
  const logPath = opts.logPath ?? join(out, "classify.jsonl");
  let engineUnavailable: string | undefined;
  for (const { isa, original, entries } of source) {
    const duplicate = duplicateOf.get(isa);
    const scope = duplicate ? "duplicate" : triageScope(isa, original);
    const pending: ManualRow[] = [];
    for (const entry of entries) {
      if (!entry.source) continue;
      const retired = retireVerdict(entry.source);
      const special = triageOnlyClass(entry.row);
      if (retired.retire) {
        assertRetireSibling(entry.source);
        Object.assign(entry.row, { classification: "retire", reason: retired.reason, covered_by: retired.covered_by });
      } else if (special) Object.assign(entry.row, { classification: special, reason: special === "prose" ? "bookkeeping narrative; no verifier predicate" : "explicit human decision or no actionable check" });
      else pending.push(entry.source);
    }
    // Keep this task's writes in its output directory, but include existing daily
    // usage in the budget. A custom registry/log pair is an isolated caller estate.
    if (!offline && !engineUnavailable && !opts.callersPath && resolve(logPath) !== resolve(defaultLogPath())) {
      const cfg = safeCallerConfig(CLASSIFY_CALLER);
      const shared = todayUsage(CLASSIFY_CALLER);
      const local = todayUsage(CLASSIFY_CALLER, logPath);
      if (cfg && (shared.calls + local.calls >= cfg.budget.calls_per_day || shared.tokens + local.tokens >= cfg.budget.tokens_per_day)) {
        engineUnavailable = "registry daily budget exhausted (shared + triage ledger)";
      }
    }
    const verdicts = scope === "duplicate" ? new Map() : await classifyRows(pending, { ...opts, offline: offline || Boolean(engineUnavailable), poolPerIsa: true, session: isa, logPath });
    for (const v of verdicts.values()) {
      if (v.by === "fallback" && /engine unavailable:.*(?:disabled|not set|budget|fetch failed|network|timed? ?out|requires the registered)/i.test(v.reason)) {
        engineUnavailable ??= v.reason;
      }
    }
    for (const entry of entries) {
      const v = verdicts.get(`${entry.row.isc}#${entry.row.occurrence}`);
      if (v) Object.assign(entry.row, { classification: v.classification === "manual" ? "keep-manual" : v.classification, classified_by: v.by, reason: v.reason });
    }
    const record: TriageIsa = { isa, scope, rows: entries.map(e => e.row), counts: counts(), movable: 0, ...(duplicate ? { duplicate_of: duplicate } : {}), ...(scope === "history" ? { history_reason: historyReason(isa, original) } : {}) };
    for (const row of record.rows) {
      invariant(TRIAGE_CLASSES.includes(row.classification), "triage row must have exactly one known class");
      record.counts[row.classification]++;
      if (scope === "duplicate") totals.duplicate[row.classification]++;
      else { totals.all[row.classification]++; totals[scope][row.classification]++; }
      if (row.classified_by === "engine-shadow") engineRows++;
    }
    totals.isas[scope]++;
    record.movable = record.counts.retire + record.counts.codable + record.counts.readable;
    if (scope === "live" && record.counts.retire) {
      const retireRows = entries.filter(e => e.row.classification === "retire").map(e => {
        invariant(e.source, "retire source must exist"); assertRetireSibling(e.source);
        return { ...e.row, classification: "retire", ratified: false } as ProposalRow;
      });
      const slug = relative(process.cwd(), isa).replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
      record.proposal = join(out, "proposals", `${slug}-${sha256(isa).slice(0, 10)}.json`);
      proposals.push({ path: record.proposal, value: { version: PROPOSAL_VERSION, isa: resolve(isa), isa_sha256: sha256(original), generated: new Date().toISOString(),
        classifier: { path: "fallback", caller: CLASSIFY_CALLER, note: "ISC-35 deterministic retirement only; unratified estate triage" }, rows: retireRows } });
    }
    invariant(readFileSync(isa, "utf8") === original, `triage ISA changed while reading: ${isa}`);
    isas.push(record);
  }
  const worklist = isas.filter(i => i.scope === "live").sort((a, b) => b.movable - a.movable || a.isa.localeCompare(b.isa));
  const report = { generated: new Date().toISOString(), out, offline: Boolean(offline), engineRows, engineUnavailable, totals, isas, worklist: worklist.map(i => ({ isa: i.isa, movable: i.movable, counts: i.counts, proposal: i.proposal })) };
  const lines = ["# ISC estate triage", "", "Classification only. No producers, mutation passes, or ISA edits. Retire proposals require ratification.", "",
    `Estate: ${totals.isas.live} live / ${totals.isas.history} history (closed + stale) / ${totals.isas.duplicate} duplicate ISAs. Engine-classified rows: ${engineRows}.`, "",
    "| Class | Estate | Live | History | Duplicate |", "|---|---:|---:|---:|---:|",
    ...TRIAGE_CLASSES.map(c => `| ${c} | ${totals.all[c]} | ${totals.live[c]} | ${totals.history[c]} | ${totals.duplicate[c]} |`), "",
    "## Live ISAs ranked by movable rows", "", "Movable = retire + codable + readable. History is counted above and excluded here.", "",
    "| ISA | Movable | Retire | Codable | Readable | Taste | Prose | Keep manual | Proposal |", "|---|---:|---:|---:|---:|---:|---:|---:|---|",
    ...worklist.map(i => `| ${relative(process.cwd(), i.isa)} | ${i.movable} | ${TRIAGE_CLASSES.map(c => i.counts[c]).join(" | ")} | ${i.proposal ? `[unratified](${relative(out, i.proposal)})` : "—"} |`), ""];
  mkdirSync(join(out, "proposals"), { recursive: true });
  for (const p of proposals) writeFileSync(p.path, renderProposal(p.value));
  writeFileSync(join(out, "triage.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "Triage.md"), lines.join("\n"));
  return report;
}

const USAGE = "Usage: bun LIFEOS/TOOLS/IscTierTriage.ts --estate [--offline] [--out <dir>]";

/** CLI entry. Exit 0 with a JSON summary, 1 on bad input or a failed triage. */
export async function main(argv: string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) { console.log(USAGE); return 0; }
  if (!argv.includes("--estate")) { console.error(`triage requires --estate\n\n${USAGE}`); return 1; }
  const outAt = argv.indexOf("--out");
  const out = outAt >= 0 ? argv[outAt + 1] : undefined;
  if (outAt >= 0 && (!out || out.startsWith("--"))) { console.error(`--out needs a directory\n\n${USAGE}`); return 1; }
  try {
    const report = await triage({ offline: argv.includes("--offline"), out });
    console.log(JSON.stringify({ isas: report.isas.length, totals: report.totals, worklist: report.worklist.length, engineRows: report.engineRows, out: report.out }, null, 2));
    return 0;
  } catch (e) { console.error(`triage: ${(e as Error).message}`); return 1; }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
