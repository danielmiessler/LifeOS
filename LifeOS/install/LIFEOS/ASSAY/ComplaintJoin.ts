#!/usr/bin/env bun
/**
 * ComplaintJoin.ts — measures a judgment check on {{PRINCIPAL_NAME}}'s real reactions: did the replies it flagged draw his complaints?
 *
 * A check that reads my replies (is this done, is this plain) is only worth something if what it flags is what he
 * complains about. Every complaint captured in Errata carries the hash of the reply it was about (context.response_hash,
 * sha256 of the reply text, first 16 hex) and a preview of it, so a check's verdict on a reply joins to whether that
 * reply drew a complaint, with no model and no labelling session. This prints, per check question: how many replies it
 * judged, how many drew a complaint, the complaint rate where it said bad against where it said fine, how well its
 * score ranks complained replies above the rest (AUC), and a Fisher test of the difference.
 *
 * It is measurement only, the same rule as tune: it writes no label, threshold, mode or ledger line. A reply with no
 * complaint is not an approval, so these are complaint rates, never accuracy; promotion still reads the principal's
 * own labels (AssaySystem.md § Labels and calibration).
 *
 *   bun LIFEOS/ASSAY/ComplaintJoin.ts [--caller done-check|plain-lead] [--json]
 *
 * Sources (each overridable for tests): Errata ledgers (LIFEOS_ERRATA_DIR), done-check outcomes (DONECHECK_OUTCOMES),
 * plain-lead review log (PLAIN_LEAD_LOG).
 *
 * Uses Assay's judgment layer records (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md).
 * Exit: 0 printed · 2 usage or unreadable source.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLifeosDir } from "../TOOLS/Paths";
import { fisherAtLeast } from "./Impact";

/** A complaint: {{PRINCIPAL_NAME}}'s own Errata entry about a reply, keyed by that reply's hash. */
export interface Complaint { id: string; ts: string; session: string | null; hash: string; preview: string; kind: string }
/** One verdict a check gave on one reply: a score where higher means the check thinks the reply is bad. */
export interface Verdict { caller: string; question: string; session: string; ts: string; hash?: string; lead?: string; bad: number }
export interface Row { caller: string; question: string; n: number; complained: number; flagged: number; rateFlagged: number | null; rateFine: number | null; auc: number | null; p: number | null; read: string }

export const COMPLAINT_KINDS = new Set(["complaint", "correction", "bug"]);
const SEP = "|::|";

export function errataDir(): string { return process.env.LIFEOS_ERRATA_DIR ?? join(getLifeosDir(), "USER", "ERRATA"); }
export function doneCheckPath(): string { return process.env.DONECHECK_OUTCOMES ?? join(getLifeosDir(), "MEMORY", "OBSERVABILITY", "done-check-outcomes.jsonl"); }
export function plainLeadPath(): string { return process.env.PLAIN_LEAD_LOG ?? join(getLifeosDir(), "MEMORY", "OBSERVABILITY", "plain-lead.jsonl"); }

const jsonl = (p: string): any[] => existsSync(p) ? readFileSync(p, "utf8").split("\n").flatMap(l => { if (!l.trim()) return []; try { return [JSON.parse(l)]; } catch { return []; } }) : [];

/** {{PRINCIPAL_NAME}}'s complaints, corrections and bug reports that name the reply they were about. Patch lines are skipped. */
export function readComplaints(dir = errataDir()): Complaint[] {
  if (!existsSync(dir)) return [];
  const out = new Map<string, Complaint>();
  for (const f of readdirSync(dir).filter(f => /^errata-\d{4}-\d{2}\.jsonl$/.test(f)).sort()) for (const o of jsonl(join(dir, f))) {
    if (o.op || o.source !== "principal" || !COMPLAINT_KINDS.has(o.kind)) continue;
    const h = o.context?.response_hash; if (typeof h !== "string" || !/^[0-9a-f]{16}$/.test(h)) continue;
    out.set(o.id, { id: o.id, ts: o.ts, session: o.context?.session_id ?? null, hash: h, preview: String(o.context?.response_preview ?? ""), kind: o.kind });
  }
  return [...out.values()];
}

/** done-check's outcome lines: its turn is the reply hash, its value the probability of yes. "accounts" questions are
 *  good when yes, "overstates" questions are bad when yes. */
export function doneCheckVerdicts(path = doneCheckPath()): Verdict[] {
  return jsonl(path).filter(o => o.caller === "done-check" && typeof o.turn === "string" && Number.isFinite(o.jev_value)).map(o => ({
    caller: "done-check", question: o.question, session: o.session, ts: o.timestamp, hash: o.turn,
    bad: /^overstates/.test(o.question) ? o.jev_value : 1 - o.jev_value,
  }));
}
/** plain-lead's review rows: the lead is the reply's first line, so it is matched inside the complaint's preview. */
export function plainLeadVerdicts(path = plainLeadPath()): Verdict[] {
  return jsonl(path).flatMap(o => {
    if (typeof o.lead !== "string" || !o.lead.trim() || o.cut) return [];
    const base = { caller: "plain-lead", session: o.session, ts: o.ts, lead: o.lead.trim() };
    const out: Verdict[] = [];
    if (o.plain === "plain" || o.plain === "not_plain") out.push({ ...base, question: "plain", bad: o.plain === "not_plain" ? 1 : 0 });
    if (typeof o.stands === "string" && o.stands) out.push({ ...base, question: "says_where_it_stands", bad: o.stands === "unclear" ? 1 : 0 });
    return out;
  });
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** Whether this verdict's reply drew a complaint: by hash when the check recorded one, else by the lead inside a
 *  complaint's preview in the same session. */
export function complainedAbout(v: Verdict, byHash: Map<string, Complaint>, bySession: Map<string, Complaint[]>): Complaint | null {
  if (v.hash) return byHash.get(v.hash) ?? null;
  if (!v.lead) return null;
  const lead = squash(v.lead);
  return (bySession.get(v.session) ?? []).find(c => squash(c.preview).includes(lead)) ?? null;
}

/** Area under the ROC curve of the bad score against complained (ties count half). Null when one class is empty. */
export function auc(scores: number[], positive: boolean[]): number | null {
  const pos = scores.filter((_, i) => positive[i]), neg = scores.filter((_, i) => !positive[i]);
  if (!pos.length || !neg.length) return null;
  let s = 0; for (const a of pos) for (const b of neg) s += a > b ? 1 : a === b ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

const r3 = (n: number | null) => n === null ? null : Math.round(n * 1000) / 1000;
export function measure(verdicts: Verdict[], complaints: Complaint[]): Row[] {
  const byHash = new Map(complaints.map(c => [c.hash, c] as const));
  const bySession = new Map<string, Complaint[]>();
  for (const c of complaints) if (c.session) bySession.set(c.session, [...(bySession.get(c.session) ?? []), c]);
  const groups = new Map<string, Verdict[]>();
  for (const v of verdicts) { const k = v.caller + SEP + v.question; groups.set(k, [...(groups.get(k) ?? []), v]); }
  return [...groups.entries()].map(([k, vs]) => {
    const [caller, question] = k.split(SEP);
    // one verdict per reply: the latest the check gave
    const seen = new Map<string, Verdict>(); for (const v of vs) seen.set(v.hash ?? v.session + SEP + v.lead, v);
    const rows = [...seen.values()], hit = rows.map(v => complainedAbout(v, byHash, bySession) !== null);
    const flagged = rows.map(v => v.bad >= 0.5);
    const nF = flagged.filter(Boolean).length, nOk = rows.length - nF;
    const cF = rows.filter((_, i) => flagged[i] && hit[i]).length, cOk = rows.filter((_, i) => !flagged[i] && hit[i]).length;
    const complained = cF + cOk;
    const a = auc(rows.map(v => v.bad), hit);
    const p = nF && nOk && complained ? fisherAtLeast(cF, nF, cOk, nOk) : null;
    const read = !complained ? "no complaint joined yet: nothing to measure"
      : complained < 5 ? "too few complaints joined to read (" + complained + ")"
      : a !== null && p !== null && a >= 0.6 && p < 0.05 ? "signal: what it flags draws more complaints"
      : a !== null && a <= 0.4 ? "backwards: what it calls fine draws more complaints"
      : "no signal against complaints";
    return { caller, question, n: rows.length, complained, flagged: nF, rateFlagged: nF ? r3(cF / nF) : null, rateFine: nOk ? r3(cOk / nOk) : null, auc: r3(a), p: r3(p), read };
  }).sort((x, y) => (x.caller + x.question).localeCompare(y.caller + y.question));
}

export function render(rows: Row[], complaints: number): string {
  const pct = (x: number | null) => x === null ? "–" : (100 * x).toFixed(1) + "%";
  return ["Judgment checks against {{PRINCIPAL_NAME}}'s complaints (" + complaints + " complaints that name their reply)", ...rows.map(r =>
    "  " + r.caller + " · " + r.question + ": " + r.n + " replies, " + r.complained + " complained · flagged " + r.flagged + " · complaint rate flagged " + pct(r.rateFlagged) + " vs fine " + pct(r.rateFine) + " · AUC " + (r.auc ?? "–") + " · p " + (r.p ?? "–") + " · " + r.read)].join("\n");
}

if (import.meta.main) {
  const argv = process.argv.slice(2), arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const want = arg("--caller");
  if (want && !["done-check", "plain-lead"].includes(want)) { console.error("usage: ComplaintJoin.ts [--caller done-check|plain-lead] [--json]"); process.exit(2); }
  const complaints = readComplaints();
  const verdicts = [...(!want || want === "done-check" ? doneCheckVerdicts() : []), ...(!want || want === "plain-lead" ? plainLeadVerdicts() : [])];
  const rows = measure(verdicts, complaints);
  console.log(argv.includes("--json") ? JSON.stringify({ complaints: complaints.length, rows }, null, 1) : render(rows, complaints.length));
}
