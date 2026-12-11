/**
 * @version 1.0.0.0
 * OutputJoin.ts — Errata's read-only joins over the output ledger and Assay receipts (assay-everywhere S10).
 *
 * Errata stores complaints only; it sees everything by joining them to what was delivered:
 *   erratum.context.output_ids -> output line (MEMORY/OBSERVABILITY/outputs-*.jsonl)
 *   output.skill (or output.run_id -> the run line in MEMORY/SKILLS/execution.jsonl) -> the skill
 *   output.receipt_id -> the receipt (receiptDir()/<id>.json), usable only when its sha256 is the output's sha256
 *
 * Four read-only reports, none of which writes a ledger:
 *   skillRows()        per skill: outputs delivered, complaints, complaint rate, false passes   (ISC-26)
 *   falsePasses()      complaints whose output had a passing receipt, with a suggested `Proof.ts miss` command  (ISC-37)
 *   retireCandidates() standing checks dismissed >= 3 times with no matching complaint                          (ISC-37)
 *   impact()           complaint rate per output for N days before vs after a date                              (ISC-40)
 *
 * Every source is injectable so tests run on synthesized ledgers; the defaults read the live stores. A missing source
 * reads as empty, never as an error.
 */
import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "fs";
import { basename, dirname, join } from "path";
import { decide, type ManyItem, type ManyOptions, type ManyResult } from "../ASSAY/Assay";
import type { NoulQuestion, Questions } from "../ASSAY/Engine";
import { makeJudge } from "../ASSAY/EngineJudge";
import { rateVerdict, type RateVerdict } from "../ASSAY/Impact";
import { invariant } from "../TOOLS/Invariant";
import { getLifeosDir } from "../TOOLS/Paths";
import { readOutputLines, type OutputLine } from "../TOOLS/lib/OutputLedger";
import { findReceiptBySha, receiptDir } from "../TOOLS/lib/ProofReceipt";
import { addUpgrade as addUpgradeReal, appendNote as appendNoteReal, getUpgrade as getUpgradeReal, isAnswerRef, listUpgrades as listUpgradesReal, setStatus as setStatusReal, type UpgradeInput, type UpgradeRecord } from "../TOOLS/Upgrades";
import { scrub } from "./Triage4";
import type { Erratum } from "./Schema";
import type { ErrataStore } from "./Store";

/** Kinds that count as a complaint; praise, questions and feature requests do not. */
export const COMPLAINT_KINDS: ReadonlySet<string> = new Set(["complaint", "correction", "bug", "incident"]);
export const RETIRE_AFTER_DISMISSALS = 3;
export const NO_SKILL = "(no skill)";
const DAY_MS = 86_400_000;

export type ReceiptLite = {
  sha256: string;
  verdict: string;
  /** The checked file's path; only its file name ever leaves the machine (attributionState). */
  artifact?: string;
  findings?: { check?: string }[];
  dismissals?: { check: string; at?: string; reason?: string }[];
};
export type LabelLite = { id?: string; ts?: string; source?: string; kind?: string; receipt_id?: string; check_id?: string; verdict?: string; note?: string };
export type StandingCheck = { id: string; note?: string; /** The case a loop-landed check was written from (assay-everywhere ISC-83). */ case?: { erratum_id: string; output_id: string }; retired?: true };

export interface JoinSources {
  outputs: OutputLine[];
  /** run_id -> skill from the run ledger; only consulted for an output with no skill of its own. */
  runSkill: (runId: string) => string | null;
  receipt: (receiptId: string) => ReceiptLite | null;
  /** The newest valid receipt for these bytes from the store's sha index, with its key (assay-everywhere ISC-50). */
  receiptBySha?: (sha: string) => { key: string; receipt: ReceiptLite } | null;
  /** Every receipt in the store as [receipt_id, receipt], for dismissal counting. */
  receipts: () => [string, ReceiptLite][];
  labels: LabelLite[];
  standing: Map<string, StandingCheck[]>;
}

export interface SourceOptions {
  outputsDir?: string;
  executionFile?: string;
  receiptsDir?: string;
  labelsFile?: string;
  standingRoot?: string;
}

function readJsonl<T>(path: string): T[] {
  try {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").flatMap((l) => {
      if (!l.trim()) return [];
      try { return [JSON.parse(l) as T]; } catch { return []; }
    });
  } catch { return []; }
}

/** The live sources, or the overrides a test passes. Nothing is read until a join asks for it. */
export function loadSources(o: SourceOptions = {}): JoinSources {
  const lifeos = () => getLifeosDir();
  const execFile = o.executionFile ?? join(lifeos(), "MEMORY", "SKILLS", "execution.jsonl");
  const recDir = o.receiptsDir ?? receiptDir();
  let runs: Map<string, string> | null = null;
  const bySha = new Map<string, { key: string; receipt: ReceiptLite } | null>();
  const readReceipt = (p: string): ReceiptLite | null => {
    try { const r = JSON.parse(readFileSync(p, "utf8")); return r && typeof r.sha256 === "string" && typeof r.verdict === "string" ? r : null; } catch { return null; }
  };
  const standing = new Map<string, StandingCheck[]>();
  const root = o.standingRoot ?? join(lifeos(), "USER", "CUSTOMIZATIONS", "SKILLS");
  try {
    for (const skill of readdirSync(root)) {
      const f = join(root, skill, "StandingChecks.json");
      if (!existsSync(f)) continue;
      try {
        const j = JSON.parse(readFileSync(f, "utf8")) as { checks?: { id?: unknown; note?: unknown; retired?: unknown; case?: { erratum_id?: unknown; output_id?: unknown } }[] };
        // A retired check is kept only for its case, so a rerun never lands a retired miss again (ISC-86).
        const checks: StandingCheck[] = (j.checks ?? []).filter((c) => typeof c?.id === "string" && (!c.retired || c.case)).map((c) => ({
          id: c.id as string, ...(typeof c.note === "string" ? { note: c.note } : {}),
          ...(typeof c.case?.erratum_id === "string" && typeof c.case?.output_id === "string" ? { case: { erratum_id: c.case.erratum_id, output_id: c.case.output_id } } : {}),
          ...(c.retired ? { retired: true as const } : {}),
        }));
        if (checks.length) standing.set(skill, checks);
      } catch { /* an unreadable standing file reads as none */ }
    }
  } catch { /* no root */ }
  return {
    outputs: readOutputLines(o.outputsDir),
    runSkill: (runId) => {
      if (!runs) {
        runs = new Map();
        for (const l of readJsonl<{ run_id?: string; skill?: string }>(execFile)) if (l.run_id && l.skill) runs.set(l.run_id, l.skill);
      }
      return runs.get(runId) ?? null;
    },
    receipt: (id) => (/^[0-9a-f]{64}$/.test(id) ? readReceipt(join(recDir, `${id}.json`)) : null),
    // Memoized per loadSources(): a report asks about the same bytes many times, and each lookup lists the store.
    receiptBySha: (sha) => {
      if (!bySha.has(sha)) { const f = findReceiptBySha(sha, { dir: recDir }); bySha.set(sha, f ? { key: f.key, receipt: f.receipt as unknown as ReceiptLite } : null); }
      return bySha.get(sha)!;
    },
    receipts: () => {
      try {
        return readdirSync(recDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)).flatMap((f) => {
          const r = readReceipt(join(recDir, f));
          return r ? [[f.slice(0, -5), r] as [string, ReceiptLite]] : [];
        });
      } catch { return []; }
    },
    labels: readJsonl<LabelLite>(o.labelsFile ?? process.env.LIFEOS_LABEL_STORE ?? join(lifeos(), "USER", "ASSAY", "labels.jsonl")),
    standing,
  };
}

/** The skill an output belongs to: its own, else its run line's, else NO_SKILL. */
export function skillOf(out: OutputLine, src: JoinSources): string {
  if (out.skill) return out.skill;
  return (out.run_id ? src.runSkill(out.run_id) : null) ?? NO_SKILL;
}

type Complaint = { erratum: Erratum; outputs: OutputLine[] };

/**
 * erratum id -> the output id the complaint is about, or null when it is about none or several (assay-everywhere ISC-44).
 * Built by attributeComplaints(); a complaint missing from the map was never asked about.
 */
export type Attributions = Map<string, string | null>;

/**
 * The outputs a complaint can be a false pass on. With an attribution map: only the attributed output, and nothing for an
 * unasked complaint. Without one: the old rule, a complaint citing exactly one output, since a complaint citing everything a
 * turn delivered does not say which one it is about, and counting it against each would turn one complaint into many misses.
 */
function attributedOutputs(c: Complaint, attribution?: Attributions): OutputLine[] {
  if (!attribution) return c.outputs.length === 1 ? c.outputs : [];
  const id = attribution.get(c.erratum.id);
  return id ? c.outputs.filter((o) => o.output_id === id) : [];
}

/** Every complaint-kind erratum that carries output_ids resolving to at least one ledger line. */
export function resolveComplaints(rows: Erratum[], src: JoinSources): Complaint[] {
  const byId = new Map(src.outputs.map((o) => [o.output_id, o]));
  const out: Complaint[] = [];
  for (const e of rows) {
    if (!COMPLAINT_KINDS.has(e.kind)) continue;
    const ids = e.context?.output_ids;
    if (!Array.isArray(ids) || ids.length === 0) continue;
    const outputs = ids.flatMap((id) => { const o = byId.get(id); return o ? [o] : []; });
    if (outputs.length) out.push({ erratum: e, outputs });
  }
  return out;
}

/**
 * The receipt for these exact bytes: the line's own receipt_id when it describes them, else the newest receipt the sha
 * index finds for them. A reply is proofed after its output line is written, so most reply lines carry no receipt_id
 * while their receipt exists. A receipt for other bytes proves nothing.
 */
export function receiptFor(o: OutputLine, src: JoinSources): { id: string; receipt: ReceiptLite } | null {
  if (o.receipt_id) {
    const r = src.receipt(o.receipt_id);
    if (r && r.sha256 === o.sha256) return { id: o.receipt_id, receipt: r };
  }
  const f = src.receiptBySha?.(o.sha256) ?? null;
  return f && f.receipt.sha256 === o.sha256 ? { id: f.key, receipt: f.receipt } : null;
}

/** True when a receipt for the output's exact bytes passed. */
export function hadPassingReceipt(o: OutputLine, src: JoinSources): boolean {
  return receiptFor(o, src)?.receipt.verdict === "pass";
}

export interface SkillRow {
  skill: string;
  outputs: number;
  complaints: number;
  /** complaints / outputs; null when the skill delivered nothing in the window. */
  rate: number | null;
  false_passes: number;
}

export interface WindowOptions { since?: Date; until?: Date }
const inWindow = (ts: string, w: WindowOptions) => {
  const t = Date.parse(ts);
  return Number.isFinite(t) && (!w.since || t >= w.since.getTime()) && (!w.until || t < w.until.getTime());
};

/** Per-skill delivered, complaints, rate and false passes. A complaint counts once per skill it touches. Read-only. */
export function skillRows(rows: Erratum[], src: JoinSources, w: WindowOptions = {}, attribution?: Attributions): SkillRow[] {
  const acc = new Map<string, { outputs: number; complaints: Set<string>; fp: Set<string> }>();
  const get = (s: string) => { let a = acc.get(s); if (!a) { a = { outputs: 0, complaints: new Set(), fp: new Set() }; acc.set(s, a); } return a; };
  // A "blocked" line is a refused hand-off, never delivered: it is not an output the skill delivered.
  for (const o of src.outputs) if (inWindow(o.ts, w) && o.decision !== "blocked") get(skillOf(o, src)).outputs++;
  for (const c of resolveComplaints(rows.filter((e) => inWindow(e.ts, w)), src)) {
    for (const o of c.outputs) {
      const a = get(skillOf(o, src));
      a.complaints.add(c.erratum.id);
    }
    for (const o of attributedOutputs(c, attribution)) if (hadPassingReceipt(o, src)) get(skillOf(o, src)).fp.add(c.erratum.id);
  }
  return [...acc.entries()]
    .map(([skill, a]) => ({ skill, outputs: a.outputs, complaints: a.complaints.size, rate: a.outputs ? Math.round((a.complaints.size / a.outputs) * 10_000) / 10_000 : null, false_passes: a.fp.size }))
    .sort((x, y) => y.complaints - x.complaints || y.outputs - x.outputs || x.skill.localeCompare(y.skill));
}

/** Markdown for the triage report; empty string when the output ledger holds nothing, so reports without S3 data are unchanged. */
export function skillRowsMarkdown(rows: SkillRow[]): string {
  if (!rows.length) return "";
  const pct = (r: number | null) => (r === null ? "-" : `${(r * 100).toFixed(1)}%`);
  return [
    "## Per-skill output quality (output ledger x errata x receipts)", "",
    "| skill | outputs delivered | complaints | complaint rate | false passes |", "|---|---:|---:|---:|---:|",
    ...rows.map((r) => `| ${r.skill} | ${r.outputs} | ${r.complaints} | ${pct(r.rate)} | ${r.false_passes} |`),
    "", "A false pass is a complaint about an output whose receipt (for the same bytes) passed.", "",
  ].join("\n");
}

export interface FalsePass {
  erratum_id: string;
  ts: string;
  skill: string;
  output_id: string;
  receipt_id: string;
  kind: string;
  complaint: string;
  /** The whole complaint, which the own-words screen reads (ISC-78); `complaint` is the 200-character display copy. */
  complaint_text?: string;
  suggested: string;
  /** The erratum's neutral description of the defect (enrichment.what_upset), when enrichment ran. */
  defect?: string;
  /** The standing check drafted from the complaint (draftMisses); absent until drafting runs. */
  draft?: MissDraft;
  /** The output's file as its passing receipt recorded it, and the bytes' sha256: what a draft is proven on (ISC-81). */
  artifact?: string;
  sha256?: string;
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** A double-quoted shell argument with `\\`, `"`, `$` and backticks escaped: nothing in a pasted complaint expands. */
const dqQuote = (s: string) => `"${s.replace(/[\\"$`]/g, "\\$&")}"`;
/** A record field as one shell word: bare when it is a plain id (or the <Skill> placeholder), else single-quoted. */
const shellWord = (s: string) => (/^[\w.@%+=:,\/-]+$/.test(s) || s === "<Skill>" ? s : shellQuote(s));

/** The command that would turn this miss into a standing check. The check JSON is a template; the principal fills the pattern. */
export function suggestMissCommand(skill: string, kind: string, complaint: string): string {
  const note = complaint.replace(/\s+/g, " ").trim().slice(0, 160);
  const isText = kind === "text" || kind === "doc";
  const check = isText ? { type: "text-absent", pattern: "<EDIT: the text that should not be there>" } : { type: "glance", question: "<EDIT: the yes/no question the missed defect answers>" };
  const skillArg = skill === NO_SKILL ? "<Skill>" : skill;
  return `bun skills/Assay/Tools/Proof.ts miss --skill ${shellWord(skillArg)} --kind ${shellWord(kind)} --check ${shellQuote(JSON.stringify(check))} --note ${dqQuote(note.length >= 8 ? note : `${note} (principal complaint)`)}`;
}

/**
 * Every complaint that cites exactly one output whose receipt passed for its bytes. Oldest first. A complaint citing
 * several outputs does not identify which one it is about, so it names no false pass.
 */
export function falsePasses(rows: Erratum[], src: JoinSources, w: WindowOptions = {}, attribution?: Attributions): FalsePass[] {
  const out: FalsePass[] = [];
  for (const c of resolveComplaints(rows.filter((e) => inWindow(e.ts, w)), src)) {
    for (const o of attributedOutputs(c, attribution)) {
      if (!hadPassingReceipt(o, src)) continue;
      const skill = skillOf(o, src);
      out.push({
        erratum_id: c.erratum.id, ts: c.erratum.ts, skill, output_id: o.output_id, receipt_id: receiptFor(o, src)!.id, kind: o.kind,
        complaint: c.erratum.complaint.replace(/\s+/g, " ").slice(0, 200), complaint_text: c.erratum.complaint, suggested: suggestMissCommand(skill, o.kind, c.erratum.complaint),
        sha256: o.sha256, ...(receiptFor(o, src)!.receipt.artifact ? { artifact: receiptFor(o, src)!.receipt.artifact } : {}),
        ...(c.erratum.enrichment?.what_upset ? { defect: c.erratum.enrichment.what_upset.replace(/\s+/g, " ").slice(0, 400) } : {}),
      });
    }
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts));
}

export interface RetireCandidate { skill: string; check: string; dismissals: number; note: string | null }

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);

/** A complaint on this skill matches a check when it names the check id, or shares at least half of the note's content words. */
function complaintMatches(c: Complaint, skill: string, check: StandingCheck, src: JoinSources): boolean {
  if (!c.outputs.some((o) => skillOf(o, src) === skill)) return false;
  const text = [c.erratum.complaint, c.erratum.enrichment?.which_part, c.erratum.enrichment?.what_upset, c.erratum.enrichment?.class].filter(Boolean).join(" ").toLowerCase();
  if (text.includes(check.id.toLowerCase())) return true;
  const nw = check.note ? words(check.note) : new Set<string>();
  if (nw.size === 0) return false;
  const tw = words(text);
  let hit = 0;
  for (const w of nw) if (tw.has(w)) hit++;
  return hit / nw.size >= 0.5;
}

/**
 * Standing checks dismissed >= RETIRE_AFTER_DISMISSALS times with no matching complaint. Dismissals come from receipts'
 * `dismissals` and from the label store (proxy check labels that call a flag wrong); the same flag counted in both is one.
 */
export function retireCandidates(rows: Erratum[], src: JoinSources, min = RETIRE_AFTER_DISMISSALS): RetireCandidate[] {
  if (src.standing.size === 0) return [];
  const bySkillOfReceipt = new Map<string, string>();
  for (const o of src.outputs) if (o.receipt_id) bySkillOfReceipt.set(o.receipt_id, skillOf(o, src));
  const owners = new Map<string, string[]>(); // check id -> skills whose standing set holds it
  for (const [skill, checks] of src.standing) for (const c of checks) if (!c.retired) owners.set(c.id, [...(owners.get(c.id) ?? []), skill]);
  const seen = new Set<string>();
  const counts = new Map<string, number>(); // `${skill}\0${check}`
  const bump = (receiptId: string | undefined, check: string, uniq: string) => {
    const skill = (receiptId ? bySkillOfReceipt.get(receiptId) : undefined) ?? (owners.get(check)?.length === 1 ? owners.get(check)![0] : undefined);
    if (!skill || !src.standing.get(skill)?.some((c) => c.id === check && !c.retired)) return;
    const key = `${skill}\0${check}\0${uniq}`;
    if (seen.has(key)) return;
    seen.add(key);
    counts.set(`${skill}\0${check}`, (counts.get(`${skill}\0${check}`) ?? 0) + 1);
  };
  for (const [id, r] of src.receipts()) for (const d of r.dismissals ?? []) bump(id, d.check, `${id}|${d.check}|${d.at ?? ""}`);
  for (const l of src.labels) {
    if (l.source !== "proxy" || l.kind !== "check" || l.verdict !== "wrong" || !l.check_id) continue;
    // A label for a receipt dismissal already counted above is the same dismissal.
    const dup = l.receipt_id && (src.receipt(l.receipt_id)?.dismissals ?? []).some((d) => d.check === l.check_id);
    if (dup) continue;
    bump(l.receipt_id, l.check_id, `label|${l.id ?? l.ts ?? ""}`);
  }
  const complaints = resolveComplaints(rows, src);
  const out: RetireCandidate[] = [];
  for (const [key, n] of counts) {
    if (n < min) continue;
    const [skill, check] = key.split("\0");
    const sc = src.standing.get(skill)!.find((c) => c.id === check)!;
    if (complaints.some((c) => complaintMatches(c, skill, sc, src))) continue;
    out.push({ skill, check, dismissals: n, note: sc.note ?? null });
  }
  return out.sort((a, b) => b.dismissals - a.dismissals || a.skill.localeCompare(b.skill) || a.check.localeCompare(b.check));
}

export interface ImpactWindow { from: string; to: string; outputs: number; complaints: number; rate: number | null }
export interface Impact { skill: string; since: string; days: number; before: ImpactWindow; after: ImpactWindow; delta: number | null; verdict: RateVerdict; change_pct: number | null; mde_pct: number }

/** Complaint rate per output for `days` before vs `days` from `since` (capped at `now`), judged by Assay`s rule so a move smaller than chance allows reads `underpowered` (ISC-68). Read-only. */
export function impact(rows: Erratum[], src: JoinSources, skill: string, since: Date, days = 14, now = new Date()): Impact {
  const s = since.getTime();
  const win = (from: number, to: number): ImpactWindow => {
    const r = skillRows(rows, src, { since: new Date(from), until: new Date(to) }).find((x) => x.skill === skill);
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), outputs: r?.outputs ?? 0, complaints: r?.complaints ?? 0, rate: r?.rate ?? null };
  };
  const before = win(s - days * DAY_MS, s);
  const after = win(s, Math.min(s + days * DAY_MS, Math.max(now.getTime(), s)));
  const delta = before.rate !== null && after.rate !== null ? Math.round((after.rate - before.rate) * 10_000) / 10_000 : null;
  const r = delta === null ? { verdict: "insufficient-data" as const, change_pct: null, mde_pct: Infinity } : rateVerdict({ events: before.complaints, n: before.outputs }, { events: after.complaints, n: after.outputs });
  return { skill, since: since.toISOString(), days, before, after, delta, verdict: r.verdict, change_pct: r.change_pct, mde_pct: r.mde_pct };
}

export function formatImpact(i: Impact): string {
  const pct = (r: number | null) => (r === null ? "n/a (no outputs)" : `${(r * 100).toFixed(1)}%`);
  const line = (n: string, w: ImpactWindow) => `${n.padEnd(7)} ${w.from.slice(0, 10)} .. ${w.to.slice(0, 10)}  ${w.outputs} outputs, ${w.complaints} complaints, rate ${pct(w.rate)}`;
  return [`impact for ${i.skill} since ${i.since.slice(0, 10)} (${i.days}-day windows)`, line("before", i.before), line("after", i.after), `delta: ${i.delta === null ? "n/a" : `${(i.delta * 100).toFixed(1)} points`} (${i.verdict}${Number.isFinite(i.mde_pct) ? `, detectable ±${i.mde_pct}%` : ""})`].join("\n");
}

/** `misses` report: false passes with suggested commands, then retire candidates. */
export function formatMisses(fp: FalsePass[], retire: RetireCandidate[]): string {
  const out: string[] = [`false passes: ${fp.length}`];
  for (const f of fp) out.push(`- ${f.erratum_id} · ${f.skill} · ${f.output_id}`, `  complaint: ${f.complaint}`, `  suggest: ${f.suggested}`);
  out.push("", `retire candidates (dismissed ${RETIRE_AFTER_DISMISSALS}+ times, no matching complaint): ${retire.length}`);
  for (const r of retire) out.push(`- ${r.skill} · ${r.check} · dismissed ${r.dismissals}x${r.note ? ` · ${r.note}` : ""}`, `  retire: bun skills/Assay/Tools/Proof.ts retire --skill ${shellWord(r.skill)} --check ${shellWord(r.check)} --reason "<why it keeps missing>"`);
  return out.join("\n");
}

export interface AssayMissDeps {
  /** Injected for tests; defaults to the real Upgrades store. */
  addUpgrade?: (input: UpgradeInput) => { created: boolean; id: string; reason?: string };
  listUpgrades?: (filter: { source: string }) => (Pick<UpgradeRecord, "evidence"> & Partial<Pick<UpgradeRecord, "id" | "status" | "recommendation" | "notes">>)[];
  /** Attaches a draft to an earlier template-only proposal for the same output (assay-everywhere ISC-46). */
  appendNote?: (id: string, note: string) => { ok: boolean; reason?: string };
}
export interface AssayMissFiled { filed: number; duplicates: number; refused: number; ids: string[]; drafted?: number }

/**
 * `misses --file-upgrades`: one Upgrades item (source "assay-miss") per false pass, so a check that passed an output the
 * principal then called wrong becomes a queued fix instead of a line in a report. Deduped by output id: an assay-miss item
 * that already carries the output id as evidence is not filed again, and the claim embeds the output id so the store's own
 * claim-hash dedup catches a repeat too. Two complaints about one output file one item.
 */
export function fileAssayMissUpgrades(fp: FalsePass[], deps: AssayMissDeps = {}): AssayMissFiled {
  const add = deps.addUpgrade ?? addUpgradeReal;
  const list = deps.listUpgrades ?? ((f) => listUpgradesReal(f));
  const seen = new Set<string>();
  // An open proposal for an output that carries no draft yet (filed before drafting existed) gets the draft as a note,
  // so it can land on the principal's yes instead of waiting for someone to write the check by hand.
  const undrafted = new Map<string, string>();
  for (const r of list({ source: "assay-miss" })) {
    for (const e of r.evidence ?? []) seen.add(e);
    // Only a pending proposal gains a draft. An approved proposal must use the version shown for approval.
    const d = draftOf(r);
    if (r.id && r.status === "recommended" && (!d || d.source === "template")) for (const e of r.evidence ?? []) if (/^out_/.test(e)) undrafted.set(e, r.id);
  }
  const out: AssayMissFiled = { filed: 0, duplicates: 0, refused: 0, ids: [] };
  for (const f of fp) {
    // An erratum re-attributed to another output (new questions, new engine) is still one complaint and files one proposal.
    if (seen.has(f.erratum_id) && !seen.has(f.output_id)) { out.duplicates++; continue; }
    if (seen.has(f.output_id)) {
      out.duplicates++;
      const id = undrafted.get(f.output_id);
      if (id && f.draft?.source === "compiled" && (deps.appendNote ?? appendNoteReal)(id, `${DRAFT_MARK}${JSON.stringify(f.draft)}`).ok) { out.drafted = (out.drafted ?? 0) + 1; undrafted.delete(f.output_id); }
      continue;
    }
    seen.add(f.output_id);
    seen.add(f.erratum_id);
    const res = add({
      claim: `A passing receipt let output ${f.output_id} (${f.skill}, ${f.kind}) through and the principal then reported it wrong; add or sharpen a check so this class of miss fails.`,
      source: "assay-miss",
      current_state: `The output carried a passing receipt (${f.receipt_id.slice(0, 12)}). Complaint (${f.erratum_id}): ${f.complaint}`,
      // With a draft the record carries it as one JSON line that `misses --apply` lands exactly (ISC-49); without one, the template command.
      recommendation: f.draft
        ? `Accept to land this standing check${f.draft.skill ? ` for ${f.draft.skill}` : ` for every ${f.draft.kind} output`} (${f.draft.source === "compiled" ? "drafted by Assay from the complaint" : "template: edit the check before accepting"}). ${DRAFT_MARK}${JSON.stringify(f.draft)}`
        : `Record the miss, which compiles it into a standing check for the skill: ${f.suggested}`,
      target_surface: "skill",
      confidence: 0.6,
      evidence: [f.output_id, f.receipt_id, f.erratum_id],
      // The complaint is the miss this record answers, so the fix can be proven on it (Review ISA ISC-239).
      answers: [f.erratum_id].filter(isAnswerRef),
    });
    if (res.created) { out.filed++; out.ids.push(res.id); }
    else if (res.reason === "duplicate") out.duplicates++;
    else out.refused++;
  }
  return out;
}

// ── Attribution (assay-everywhere ISC-44; Errata ISA ISC-64, ISC-65) ────────────────────────────────────────────
// A complaint is a false pass only on the output whose content it is about. Complaints rarely name the output they mean,
// and many are about speed, process or direction rather than content, so a path match finds nothing and a single-output
// rule both drops real misses and keeps complaints about waiting. One judgment question per
// candidate asks whether the complaint is about that output's content; exactly one yes attributes it. These are Assay's
// judgment-layer questions (AssaySystem.md § Judgment layer), answered on the engine ATTRIBUTION_ENGINE names.

export const ATTRIBUTION_CALLER = "errata-attribution";
export const ATTRIBUTION_QUESTION = "about_output";
export const CONTENT_QUESTION = "content_complaint";
/** Bumped when the questions or the state change, so cached answers to old questions are asked again. */
export const ATTRIBUTION_VERSION = 2;
/**
 * The engine that answers attribution, chosen by comparing engines on labeled candidates through EngineJudge (too few
 * labels to count as a calibration, enough to choose an engine). Few complaints a day reach this question, so the
 * stronger engine costs seconds. The caller stays uncalibrated until the principal's dispositions supply labels.
 */
export const ATTRIBUTION_ENGINE = "opus" as const;
/** Beyond this many linked outputs a complaint is too diffuse to pin on one; it is cached as attributed to none. */
export const MAX_ATTRIBUTION_CANDIDATES = 12;
export const ATTRIBUTION_STATE_MAX = 3000;
const wireId = (n: number) => `${ATTRIBUTION_QUESTION}_${n}`;

/** Is the message a complaint about the content of something delivered at all, as opposed to speed, process or direction? */
export function contentQuestion(): NoulQuestion {
  return {
    type: "noul",
    instructions: "Is `user_message` complaining about a defect in the content of something the assistant delivered (what an image, video, page, file or text shows or says), as opposed to speed, waiting, process, the direction of the work, a request for something, or the assistant's behavior in general?",
    criteria: {
      true: "the message describes something wrong in delivered content",
      false: "the message is about speed, process, direction, a request, or behavior, not about delivered content",
    },
  };
}

/** Could the described defect be in output n? Judged on the output's kind and file name; the content question rules out the rest. */
export function attributionQuestion(n: number): NoulQuestion {
  return {
    type: "noul",
    instructions: `Look only at output "${n}" in \`outputs\`. Judging by its kind and file name, could the defect described in \`user_message\` be in output "${n}"? An image or video can show people and objects; text and pages carry words and layout.`,
    criteria: {
      true: `the described defect is something output "${n}" could contain`,
      false: `output "${n}" could not contain the described defect, or the message describes no defect`,
    },
  };
}

/** The state the judgment engine sees: scrubbed words, candidate outputs by kind, file name and skill, never ids or paths. Pure. */
export function attributionState(c: { erratum: Erratum; outputs: OutputLine[] }, src: JoinSources): string {
  const session = c.erratum.context?.session_id ?? "";
  const name = (o: OutputLine) => {
    const art = o.receipt_id ? src.receipt(o.receipt_id)?.artifact : undefined;
    return scrub(basename(art ?? o.target.replace(/^path:/, "")), session).slice(0, 80);
  };
  const outputs = Object.fromEntries(c.outputs.map((o, i) => [String(i + 1), `${o.kind} · ${name(o)} · from ${skillOf(o, src).slice(0, 60)}`]));
  const build = (msg: number, req: number) => JSON.stringify({
    user_message: scrub(c.erratum.complaint, session).slice(0, msg),
    user_previous_request: scrub(c.erratum.context?.requested ?? "", session).slice(0, req) || "(unknown)",
    outputs,
  });
  let s = build(1400, 700);
  for (const [m, r] of [[900, 400], [500, 200], [300, 0]] as const) if (s.length > ATTRIBUTION_STATE_MAX) s = build(m, r);
  invariant(s.length <= ATTRIBUTION_STATE_MAX, `attribution state over ${ATTRIBUTION_STATE_MAX} chars`);
  return s;
}

/** `ask_id` is the cache key (a 16-hex hash); named so a secrets scan does not read it as a credential. */
export type AttributionRow = { v: 1; erratum_id: string; ask_id: string; ts: string; output_id: string | null; reason: string; content?: number | null; answers?: { n: number; output_id: string; p: number | null; yes: boolean | null }[]; model?: string };

/** Cache key: question version, engine, the erratum and the exact outputs it links, so any change to one of them asks again. */
const questionsHash = () => createHash("sha256").update(JSON.stringify([contentQuestion(), attributionQuestion(1)])).digest("hex").slice(0, 12);
const attributionKey = (c: Complaint) => createHash("sha256").update(`v${ATTRIBUTION_VERSION}\0${ATTRIBUTION_ENGINE}\0${questionsHash()}\0${c.erratum.id}\0${c.outputs.map((o) => o.output_id).sort().join(",")}`).digest("hex").slice(0, 16);

export function attributionCachePath(): string {
  return join(getLifeosDir(), "USER", "ERRATA", "attributions.jsonl");
}

/** The cached attributions only: no engine call, no write, synchronous. Reports read this so they agree with `misses` for free. */
export function cachedAttributions(rows: Erratum[], src: JoinSources, cachePath: string = attributionCachePath()): Attributions {
  const cached = new Map(readJsonl<AttributionRow>(cachePath).map((r) => [r.ask_id, r]));
  const out: Attributions = new Map();
  for (const c of resolveComplaints(rows, src)) { const hit = cached.get(attributionKey(c)); if (hit) out.set(c.erratum.id, hit.output_id); }
  return out;
}

export interface AttributionOptions {
  judge?: (items: ManyItem[], questions: Questions, opts: ManyOptions) => Promise<ManyResult[]>;
  cachePath?: string;
  now?: () => Date;
  /** Answer from the cache only: no engine call, no write. Reports use it; uncached complaints attribute to none. */
  cacheOnly?: boolean;
}

/**
 * Attribute every complaint that touches at least one output with a passing receipt (only those can be false passes).
 * Answers are cached as JSONL keyed by erratum and linked outputs, so a rerun asks nothing; a failed call is never cached.
 * Shadow: decide()'s `yes` on the registered question attributes, and the proposal it leads to still waits for the principal.
 */
export async function attributeComplaints(rows: Erratum[], src: JoinSources, opts: AttributionOptions = {}): Promise<Attributions> {
  const path = opts.cachePath ?? attributionCachePath();
  const cached = new Map(readJsonl<AttributionRow>(path).map((r) => [r.ask_id, r]));
  const out: Attributions = new Map();
  const ask: { c: Complaint; key: string }[] = [];
  const fresh: AttributionRow[] = [];
  const ts = (opts.now ?? (() => new Date()))().toISOString();
  for (const c of resolveComplaints(rows, src)) {
    if (!c.outputs.some((o) => hadPassingReceipt(o, src))) continue;
    const key = attributionKey(c);
    const hit = cached.get(key);
    if (hit) { out.set(c.erratum.id, hit.output_id); continue; }
    if (opts.cacheOnly) continue;
    if (c.outputs.length > MAX_ATTRIBUTION_CANDIDATES) {
      out.set(c.erratum.id, null);
      fresh.push({ v: 1, erratum_id: c.erratum.id, ask_id: key, ts, output_id: null, reason: `too-many-outputs:${c.outputs.length}` });
      continue;
    }
    ask.push({ c, key });
  }
  if (ask.length) {
    const judge = opts.judge ?? makeJudge(ATTRIBUTION_ENGINE);
    const items: ManyItem[] = ask.map(({ c, key }) => ({
      key,
      state: attributionState(c, src),
      questions: { [CONTENT_QUESTION]: contentQuestion(), ...Object.fromEntries(c.outputs.map((_, i) => [wireId(i + 1), attributionQuestion(i + 1)])) },
      questionJoins: { [CONTENT_QUESTION]: { question: CONTENT_QUESTION, turn: key }, ...Object.fromEntries(c.outputs.map((_, i) => [wireId(i + 1), { question: ATTRIBUTION_QUESTION, turn: `${key}~${i + 1}` }])) },
    }));
    const results = await judge(items, { [wireId(1)]: attributionQuestion(1) }, { caller: ATTRIBUTION_CALLER });
    const byKey = new Map(results.map((r) => [r.key, r]));
    for (const { c, key } of ask) {
      const r = byKey.get(key);
      if (!r || r.error || !r.result) continue; // unanswered: not cached, asked again next run
      const answers = c.outputs.map((o, i) => {
        const a = r.result![wireId(i + 1)];
        const p = a?.answer.type === "noul" ? a.answer.noul : null;
        // decide() on the registered question id, so every engine is read the same way (an engine's own verdict may not map wire ids).
        return { n: i + 1, output_id: o.output_id, p, yes: a ? decide(ATTRIBUTION_CALLER, ATTRIBUTION_QUESTION, a.answer).yes : null };
      });
      const content = r.result[CONTENT_QUESTION];
      const contentYes = content ? decide(ATTRIBUTION_CALLER, CONTENT_QUESTION, content.answer).yes : null;
      if (contentYes === null || answers.some((a) => a.yes === null)) continue;
      const yeses = answers.filter((a) => a.yes);
      const output_id = contentYes && yeses.length === 1 ? yeses[0]!.output_id : null;
      out.set(c.erratum.id, output_id);
      const model = Object.values(r.result).find((x) => x.model)?.model;
      const reason = !contentYes ? "not-content" : yeses.length === 1 ? "one-yes" : yeses.length === 0 ? "no-yes" : `several-yes:${yeses.length}`;
      fresh.push({ v: 1, erratum_id: c.erratum.id, ask_id: key, ts, output_id, reason, content: content?.answer.type === "noul" ? content.answer.noul : null, answers, ...(model ? { model } : {}) });
    }
  }
  if (fresh.length) {
    for (const row of fresh) invariant(row.output_id === null || /^out_/.test(row.output_id), `attribution for ${row.erratum_id} names a non-output id`);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, fresh.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  return out;
}

// ── Drafting (assay-everywhere ISC-46) ───────────────────────────────────────────────────────────────────────────
// Compile the draft so the approval includes the actual check. The draft comes from
// Assay's own compiler (`Proof.ts plan --ask`): the complaint becomes an ask the next output must satisfy.

export const DRAFT_MARK = "Draft standing check: ";
export type MissDraft = { skill: string | null; kind: string; check: Record<string, unknown>; note: string; source: "compiled" | "template" };
export type CompileFn = (ask: string, kind: string) => Promise<{ checks: Record<string, unknown>[]; compile_unavailable?: string }>;

const PROOF_KINDS: ReadonlySet<string> = new Set(["video", "image", "audio", "text", "page", "doc"]);
/** The check types a miss most often needs, best first; measured countables are never the missed defect's best shape. */
const DRAFT_PREFERENCE = ["glance", "text-absent", "text-present", "layout-judge", "prominent", "legibility", "mark-undeclared", "money-allowlist"];

const proofPath = () => join(dirname(getLifeosDir()), "skills", "Assay", "Tools", "Proof.ts");

/** `Proof.ts plan --ask - --kind <kind> --json`, the ask on stdin: the one compiler, cached by Proof itself. */
export const defaultCompile: CompileFn = async (ask, kind) => {
  const p = Bun.spawn(["bun", proofPath(), "plan", "--ask", "-", "--kind", kind, "--json"], { stdin: new TextEncoder().encode(ask), stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  if (code !== 0) return { checks: [], compile_unavailable: `plan --ask exited ${code}` };
  try {
    const j = JSON.parse(stdout) as { checks?: Record<string, unknown>[]; compile_unavailable?: string };
    return { checks: Array.isArray(j.checks) ? j.checks : [], ...(j.compile_unavailable ? { compile_unavailable: j.compile_unavailable } : {}) };
  } catch { return { checks: [], compile_unavailable: "plan --ask printed no JSON" }; }
};

/**
 * The ask the compiler reads: the defect in neutral words when enrichment described it, else the complaint. Raw complaints
 * can make the compiler ban the complaint's own words (a `text-absent` on a word the principal used), which ISC-78 also
 * refuses in code.
 */
export function draftAsk(f: Pick<FalsePass, "kind" | "skill" | "complaint" | "defect">): string {
  const who = f.skill === NO_SKILL ? "" : ` from the ${f.skill} skill`;
  return f.defect
    ? `The ${f.kind} output${who} must not repeat this defect, which the principal caught in an earlier one: ${f.defect}`
    : `The ${f.kind} output${who} must not have the defect the principal named when rejecting an earlier one: "${f.complaint}".`;
}

/** ISC-78: a text pattern that appears in the complaint bans the principal's own words, never the defect. */
export function bansComplaintWords(check: Record<string, unknown>, complaint: string): boolean {
  const p = typeof check.pattern === "string" ? check.pattern.trim() : "";
  if (!p) return false;
  if (check.regex) { try { return new RegExp(p, "i").test(complaint); } catch { return true; } }
  return complaint.toLowerCase().includes(p.toLowerCase());
}

/** Attach a draft to each false pass: the compiler's best check, or the template when the compile is unavailable. */
export async function draftMisses(fp: FalsePass[], compile: CompileFn = defaultCompile, skip: (f: FalsePass) => boolean = () => false): Promise<FalsePass[]> {
  const one = async (f: FalsePass): Promise<FalsePass> => {
    if (skip(f)) return f;
    const kind = f.kind === "diff" ? "text" : f.kind;
    const note = f.complaint.replace(/\s+/g, " ").trim().slice(0, 160);
    const base = { skill: f.skill === NO_SKILL ? null : f.skill, kind, note: note.length >= 8 ? note : `${note} (principal complaint)` };
    const template = (): FalsePass => ({ ...f, draft: { ...base, source: "template", check: JSON.parse(suggestMissCommand(f.skill, kind, f.complaint).match(/--check '(.*?)' --note/)?.[1] ?? "{}") } });
    if (!PROOF_KINDS.has(kind)) return template();
    const r = await compile(draftAsk(f), kind);
    const usable = r.checks.filter((c) => !bansComplaintWords(c, f.complaint_text ?? f.complaint));
    const pick = DRAFT_PREFERENCE.map((t) => usable.find((c) => c.type === t)).find(Boolean);
    if (r.compile_unavailable || !pick) return template();
    const { id: _id, ...check } = pick;
    return { ...f, draft: { ...base, source: "compiled", check } };
  };
  const out: FalsePass[] = new Array(fp.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(DRAFT_CONCURRENCY, fp.length) }, async () => { while (next < fp.length) { const i = next++; out[i] = await one(fp[i]!); } }));
  return out;
}

const DRAFT_CONCURRENCY = 4;

/** Output ids an assay-miss proposal already covers with a draft, so `--file-upgrades` compiles only what can still be filed or drafted. */
export function draftedOutputIds(list: AssayMissDeps["listUpgrades"] = (f) => listUpgradesReal(f)): Set<string> {
  const done = new Set<string>();
  for (const r of list!({ source: "assay-miss" })) {
    const d = draftOf(r);
    if (r.status !== "recommended" || (d && d.source === "compiled")) for (const e of r.evidence ?? []) if (/^out_/.test(e)) done.add(e);
  }
  return done;
}

// ── Applying (assay-everywhere ISC-49) ───────────────────────────────────────────────────────────────────────────

/** A record's draft: the newest one, so a note added after filing (only ever to an open proposal) supersedes the recommendation's. */
export function draftOf(r: Partial<Pick<UpgradeRecord, "recommendation" | "notes">>): MissDraft | null {
  const fromNotes = [...(r.notes ?? [])].reverse().map((n) => parseDraft(n)).find(Boolean) ?? null;
  return fromNotes ?? parseDraft(r.recommendation);
}

export function parseDraft(recommendation: string | undefined): MissDraft | null {
  const i = recommendation?.indexOf(DRAFT_MARK) ?? -1;
  if (!recommendation || i < 0) return null;
  try {
    const d = JSON.parse(recommendation.slice(i + DRAFT_MARK.length)) as MissDraft;
    return d && typeof d.kind === "string" && d.check && typeof d.check === "object" && typeof d.note === "string" ? d : null;
  } catch { return null; }
}

export type RunMiss = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
const defaultRunMiss: RunMiss = async (argv) => {
  const p = Bun.spawn(["bun", proofPath(), ...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};

export interface ApplyDeps {
  getUpgrade?: (id: string) => (Pick<UpgradeRecord, "id" | "source" | "status" | "recommendation"> & Partial<Pick<UpgradeRecord, "notes">>) | null;
  setStatus?: (id: string, status: "applied", opts: { note: string; no_proof: string }) => { ok: boolean; reason?: string };
  appendNote?: (id: string, note: string) => { ok: boolean };
  runMiss?: RunMiss;
}

export const APPLY_MARK = "Landing standing check: ";
/** What an assay-miss record closes with (Review ISA ISC-270): its check is the skill's Assay standing check, which runs on every output, not a Review regression arm. */
export const ASSAY_MISS_NO_PROOF = "the fix is an Assay standing check that runs on every output of the skill; no Review regression arm proves it";
export type ApplyResult = { ok: true; id: string; argv: string[]; landed: string } | { ok: false; id: string; reason: string };

/**
 * `misses --apply <id>`: land an accepted assay-miss proposal's draft through Proof's miss writer, then mark it applied.
 * Refuses anything not in `accepted` (the principal's yes is the gate, ISC-46), a missing or template draft, and any other
 * source. The argv is built from the draft fields, never from shell text.
 */
export async function applyAssayMiss(id: string, deps: ApplyDeps = {}): Promise<ApplyResult> {
  const r = (deps.getUpgrade ?? getUpgradeReal)(id);
  if (!r) return { ok: false, id, reason: "not found" };
  if (r.source !== "assay-miss") return { ok: false, id, reason: `source is ${r.source}, not assay-miss` };
  if (r.status !== "accepted") return { ok: false, id, reason: `status is ${r.status}; only an accepted proposal lands` };
  const d = draftOf(r);
  if (!d) return { ok: false, id, reason: "no draft on the record" };
  if (d.source !== "compiled" || JSON.stringify(d.check).includes("<EDIT")) return { ok: false, id, reason: "the draft is a template; write the check before landing it" };
  if ((r.notes ?? []).some((n) => n.startsWith(APPLY_MARK))) return { ok: false, id, reason: "an earlier apply started and did not finish; check the skill's StandingChecks.json, then set the status by hand" };
  const argv = ["miss", ...(d.skill ? ["--skill", d.skill] : []), "--kind", d.kind, "--check", JSON.stringify(d.check), "--note", d.note];
  if (!(deps.appendNote ?? appendNoteReal)(id, `${APPLY_MARK}${JSON.stringify(d.check).slice(0, 300)}`).ok) return { ok: false, id, reason: "could not record the apply before landing" };
  const res = await (deps.runMiss ?? defaultRunMiss)(argv);
  if (res.code !== 0) return { ok: false, id, reason: `Proof.ts miss exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}` };
  const landed = res.stdout.trim().split("\n").at(-1) ?? "";
  const s = (deps.setStatus ?? ((i, st, o) => setStatusReal(i, st, o)))(id, "applied", { note: `standing check landed: ${landed.slice(0, 200)}`, no_proof: ASSAY_MISS_NO_PROOF });
  if (!s.ok) return { ok: false, id, reason: `landed, but the status write failed: ${s.reason}` };
  return { ok: true, id, argv, landed };
}

// ── Landing (assay-everywhere ISC-81 to ISC-87) ──
// A compiled draft that fires on the output it was written from lands as a shadow standing check for its skill, with no
// approval step. Shadow means it only ever flags (Proof ISC-82); the proof that it fires is a dry run writing no receipt.

export type FiresFn = (artifact: string, check: Record<string, unknown>, sha256: string) => Promise<{ fired: boolean; unavailable?: string; message?: string }>;
/** `Proof.ts fires --json`: exit 0 fired, 1 did not, 2 unavailable. */
export const defaultFires: FiresFn = async (artifact, check, sha256) => {
  const res = await defaultRunMiss(["fires", "--artifact", artifact, "--check", JSON.stringify(check), "--sha256", sha256, "--json"]);
  let j: { fired?: boolean; unavailable?: string; finding?: { message?: string } } = {};
  try { j = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "{}"); } catch { /* read as unavailable below */ }
  if (res.code === 0 && j.fired) return { fired: true, message: j.finding?.message };
  // Exit 1 is "did not fire" only when fires said so; a crash also exits 1 and is unavailable, never a quiet no.
  if (res.code === 1 && j.fired === false && !j.unavailable) return { fired: false };
  return { fired: false, unavailable: j.unavailable ?? `Proof.ts fires exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 200)}` };
};

export interface LandDeps {
  fires?: FiresFn;
  /** ISC-88: recent outputs of the same skill and kind that passed and drew no complaint; a draft that fires on any of them does not land. */
  controls?: (f: FalsePass) => { artifact: string; sha256: string }[];
  runMiss?: RunMiss;
  listUpgrades?: AssayMissDeps["listUpgrades"];
  setStatus?: ApplyDeps["setStatus"];
}
export interface LandResult {
  landed: { erratum_id: string; output_id: string; skill: string; check: string }[];
  not_landed: { erratum_id: string; output_id: string; reason: string }[];
  /** Open assay-miss proposals moved to applied because their output's check now runs (ISC-87). */
  closed: string[];
}

/**
 * `misses --land`: each false pass whose compiled draft fires on its own output becomes a shadow standing check for its
 * skill, carrying its case (ISC-83). Anything that cannot be proven lands nothing and files nothing (ISC-85); a case that
 * already has a check, live or retired, is skipped (ISC-86).
 */
export async function landMisses(fp: FalsePass[], src: Pick<JoinSources, "standing">, deps: LandDeps = {}): Promise<LandResult> {
  const out: LandResult = { landed: [], not_landed: [], closed: [] };
  const caseOut = new Set<string>(), caseErr = new Set<string>();
  for (const checks of src.standing.values()) for (const c of checks) if (c.case) { caseOut.add(c.case.output_id); caseErr.add(c.case.erratum_id); }
  const skip = (f: FalsePass, reason: string) => { out.not_landed.push({ erratum_id: f.erratum_id, output_id: f.output_id, reason }); };
  const fires = deps.fires ?? defaultFires;
  for (const f of fp) {
    if (caseOut.has(f.output_id) || caseErr.has(f.erratum_id)) continue;
    const blocked = landBlocker(f);
    if (blocked) { skip(f, blocked); continue; }
    const d = f.draft;
    if (!d || d.source !== "compiled" || JSON.stringify(d.check).includes("<EDIT")) { skip(f, "no compiled draft (the compile was unavailable or found no check)"); continue; }
    if (!d.skill) { skip(f, "no skill to scope the check to"); continue; }
    const r = await fires(f.artifact!, d.check, f.sha256!);
    if (!r.fired) { skip(f, r.unavailable ? `not proven: ${r.unavailable}` : "the draft did not fire on the output it was written from"); continue; }
    // ISC-88: a check that also fires on outputs nobody complained about is too broad to land, however well it caught this one.
    const ctl = (deps.controls ?? (() => []))(f).filter((c) => c.sha256 !== f.sha256);
    let noisy = 0, measured = 0;
    for (const c of ctl) { const cr = await fires(c.artifact, d.check, c.sha256); if (cr.fired) noisy++; if (!cr.unavailable) measured++; }
    if (noisy > 0) { skip(f, `too broad: it also fired on ${noisy} of ${measured} recent ${d.skill} outputs nobody complained about`); continue; }
    const missCase = { erratum_id: f.erratum_id, output_id: f.output_id, sha256: f.sha256 };
    const argv = ["miss", "--skill", d.skill, "--kind", d.kind, "--check", JSON.stringify(d.check), "--note", d.note, "--shadow", "--case", JSON.stringify(missCase)];
    const res = await (deps.runMiss ?? defaultRunMiss)(argv);
    if (res.code !== 0) { skip(f, `Proof.ts miss exited ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 200)}`); continue; }
    caseOut.add(f.output_id); caseErr.add(f.erratum_id);
    out.landed.push({ erratum_id: f.erratum_id, output_id: f.output_id, skill: d.skill, check: (res.stdout.match(/standing check (\S+)/)?.[1]) ?? "?" });
  }
  // ISC-87: a proposal still waiting for a check that now runs closes (landed this run or earlier), so the queue never holds a
  // landed miss and an accepted one can never land a second, blocking copy through `--apply`.
  if (caseOut.size) {
    for (const r of (deps.listUpgrades ?? ((q) => listUpgradesReal(q)))({ source: "assay-miss" })) {
      if ((r.status !== "recommended" && r.status !== "accepted") || !r.id || !(r.evidence ?? []).some((e) => caseOut.has(e))) continue;
      const s = (deps.setStatus ?? ((i, st, o) => setStatusReal(i, st, o)))(r.id, "applied", { note: "the miss loop landed a shadow standing check for this output (assay-everywhere ISC-81)", no_proof: ASSAY_MISS_NO_PROOF });
      if (s.ok) out.closed.push(r.id);
    }
  }
  invariant(out.landed.every((l) => !out.not_landed.some((n) => n.output_id === l.output_id && n.erratum_id === l.erratum_id)), "a miss is either landed or not, never both");
  return out;
}

/** What stops a miss from landing before anything is compiled or run, or null: no skill, or no output bytes to prove it on. */
export function landBlocker(f: Pick<FalsePass, "skill" | "artifact" | "sha256">): string | null {
  // shortcut: a miss with no skill does not land, because its check would run on every output of its kind; widen when a check can be scoped to its case first.
  if (f.skill === NO_SKILL) return "no skill to scope the check to";
  if (!f.artifact || !f.sha256) return "the receipt names no file for the output";
  if (!existsSync(f.artifact)) return "not proven: the output's bytes are gone";
  return null;
}

/**
 * ISC-88: up to k recent outputs of the false pass's skill and kind whose receipt passed for their bytes, whose file still
 * exists, and that no complaint names: the outputs a new check must stay quiet on. Newest first.
 */
export function controlOutputs(f: Pick<FalsePass, "skill" | "kind" | "output_id">, src: JoinSources, complained: ReadonlySet<string>, k = 5): { artifact: string; sha256: string }[] {
  const out: { artifact: string; sha256: string }[] = [];
  const seen = new Set<string>();
  for (const o of [...src.outputs].sort((a, b) => b.ts.localeCompare(a.ts))) {
    if (out.length >= k) break;
    if (o.output_id === f.output_id || complained.has(o.output_id) || o.kind !== f.kind || seen.has(o.sha256) || skillOf(o, src) !== f.skill) continue;
    if (!hadPassingReceipt(o, src)) continue;
    const art = receiptFor(o, src)?.receipt.artifact;
    if (!art || !existsSync(art)) continue;
    seen.add(o.sha256);
    out.push({ artifact: art, sha256: o.sha256 });
  }
  return out;
}

export function formatLandResult(r: LandResult): string {
  const lines = [`landed ${r.landed.length} shadow check(s), ${r.not_landed.length} not landed, ${r.closed.length} proposal(s) closed`];
  for (const l of r.landed) lines.push(`  + ${l.skill} ${l.check} from ${l.erratum_id} (${l.output_id})`);
  for (const n of r.not_landed) lines.push(`  - ${n.erratum_id} (${n.output_id}): ${n.reason}`);
  return lines.join("\n");
}

/** Convenience for the CLI and triage: rows from a store. */
export function complaintRows(store: ErrataStore, since?: string): Erratum[] {
  return store.list({ since });
}

/** The capture paths a complaint can arrive by, each its own row in the link report (assay-everywhere ISC-52). */
export const CAPTURE_SOURCES = ["hook", "er", "relay", "job", "mined", "backfill", "other"] as const;
export type CaptureSource = (typeof CAPTURE_SOURCES)[number];

/** Which capture path wrote this erratum: the hook, `/er` or `/feedback`, the transcript miner, the historical backfill, or anything else. */
export function captureSourceOf(e: Erratum): CaptureSource {
  if (e.channel === "hook:prompt" || e.channel === "hook:tool") return "hook";
  if (e.channel === "er-command" || e.channel === "feedback-command") return "er";
  if (e.channel === "relay") return "relay";
  if (e.source === "job" || e.channel === "workflow") return "job";
  if (e.source === "backfill") return typeof e.dedupe_key === "string" && e.dedupe_key.startsWith("transcript:") ? "mined" : "backfill";
  return "other";
}

/** How far back an output may sit before the complaint and still count as the thing it reacted to. */
export const LINK_WINDOW_MS = 30 * 60_000;

export type LinkRow = {
  source: CaptureSource;
  complaints: number;
  /** Carry context.output_ids. */
  linked: number;
  /** Of those, the ids resolve to a line in the output ledger. */
  resolved: number;
  /** Unlinked, while the same session landed an output in the 30 minutes before: a turn that delivered something and lost the link. */
  unlinked_after_output: number;
  /** linked / complaints, or null with no complaints. */
  share: number | null;
  /** linked / (linked + unlinked_after_output): the share among complaints that followed a delivered output (ISC-51). */
  share_after_output: number | null;
};
export type ReceiptShare = { days: number; gated: number; with_receipt: number; by_id: number; share: number | null };
export type LinkReport = { since: string | null; rows: LinkRow[]; receipts: ReceiptShare };

const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);

/** The link-share report: how often complaints carry their outputs, per capture source, and how often gated outputs join a receipt. Pure. */
export function linkShare(rows: Erratum[], src: JoinSources, w: WindowOptions & { receiptDays?: number; now?: Date } = {}): LinkReport {
  const now = w.now ?? new Date();
  const byId = new Map(src.outputs.map((o) => [o.output_id, o]));
  const bySession = new Map<string, number[]>();
  for (const o of src.outputs) {
    const t = Date.parse(o.ts);
    if (o.session_id && !Number.isNaN(t)) (bySession.get(o.session_id) ?? bySession.set(o.session_id, []).get(o.session_id)!).push(t);
  }
  const acc = new Map<CaptureSource, LinkRow>(CAPTURE_SOURCES.map((s) => [s, { source: s, complaints: 0, linked: 0, resolved: 0, unlinked_after_output: 0, share: null, share_after_output: null }]));
  for (const e of rows) {
    // Rows the evidence projector inferred are its own output, never a complaint (EVIDENCE ISC-21).
    if (!COMPLAINT_KINDS.has(e.kind) || e.source === "detected") continue;
    const t = Date.parse(e.ts);
    if (w.since && !(t >= w.since.getTime())) continue;
    const r = acc.get(captureSourceOf(e))!;
    r.complaints++;
    const ids = Array.isArray(e.context?.output_ids) ? e.context.output_ids : [];
    if (ids.length) {
      r.linked++;
      if (ids.some((id) => byId.has(id))) r.resolved++;
      continue;
    }
    const session = e.context?.session_id;
    if (typeof session === "string" && (bySession.get(session) ?? []).some((ot) => ot <= t && t - ot <= LINK_WINDOW_MS)) r.unlinked_after_output++;
  }
  for (const r of acc.values()) { r.share = ratio(r.linked, r.complaints); r.share_after_output = ratio(r.linked, r.linked + r.unlinked_after_output); }

  const days = w.receiptDays ?? 7;
  const from = now.getTime() - days * 86_400_000;
  let gated = 0, withReceipt = 0, byIdOnly = 0;
  for (const o of src.outputs) {
    const t = Date.parse(o.ts);
    if (!(t >= from && t <= now.getTime())) continue;
    gated++;
    const r = receiptFor(o, src);
    if (r) { withReceipt++; if (o.receipt_id === r.id) byIdOnly++; }
  }
  return {
    since: w.since ? w.since.toISOString() : null,
    rows: [...acc.values()].filter((r) => r.complaints > 0),
    receipts: { days, gated, with_receipt: withReceipt, by_id: byIdOnly, share: ratio(withReceipt, gated) },
  };
}

export function formatLinkShare(r: LinkReport): string {
  const pct = (x: number | null) => (x === null ? "—" : `${(x * 100).toFixed(1)}%`);
  const lines = [
    "| source | complaints | linked | resolved | unlinked after an output | share | share after an output |",
    "|---|---|---|---|---|---|---|",
    ...r.rows.map((x) => `| ${x.source} | ${x.complaints} | ${x.linked} | ${x.resolved} | ${x.unlinked_after_output} | ${pct(x.share)} | ${pct(x.share_after_output)} |`),
    "",
    `Gated outputs, last ${r.receipts.days} days: ${r.receipts.with_receipt} of ${r.receipts.gated} join a receipt for their bytes (${pct(r.receipts.share)}; ${r.receipts.by_id} by receipt_id alone).`,
  ];
  return lines.join("\n");
}
