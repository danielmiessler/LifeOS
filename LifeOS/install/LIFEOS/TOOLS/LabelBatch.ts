#!/usr/bin/env bun
/**
 * LabelBatch: the weekly label supply (assay-everywhere ISC-30).
 *
 * Labels are how a flag earns the right to decide, and they only arrive if somebody asks for them. This picks recent
 * receipts that carry unearned flags nobody has labelled, turns each flag into one numbered question, and writes the
 * principal's answers to the label store tied to receipt_id + check_id.
 *
 *   bun LIFEOS/TOOLS/LabelBatch.ts next [--n 10] [--json] [--deliver]   pick flags, write a batch file, print the questions;
 *                                                             --deliver writes the questions text to a state file, proofs it (Assay Proof,
 *                                                             destination handoff), then copies it to ~/Downloads (the weekly job) and records
 *                                                             the ledger line with the receipt_id. Exit 1: Proof failed, nothing delivered.
 *                                                             Exit 2: Proof could not measure, nothing delivered.
 *   bun LIFEOS/TOOLS/LabelBatch.ts answer <batch-id> 1y 2n 3s    y = flag was right, n = wrong, s = unsure
 *   bun LIFEOS/TOOLS/LabelBatch.ts stats [--json]            labels per ISO week, principal vs proxy
 *
 * Batch files: LIFEOS/USER/ASSAY/batches/<batch-id>.json (override LIFEOS_LABEL_BATCH_DIR; a per-process temp dir under bun test).
 * Receipts are read from the proof receipt store (ProofReceipt.receiptDir). An "unsure" answer is recorded and counts for nothing.
 */
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { invariant } from "./Invariant.ts";
import { getLifeosDir } from "./Paths.ts";
import { receiptDir, receiptId, type ProofReceipt } from "./lib/ProofReceipt.ts";
import { addLabel, readLabels, recordedChecks, PROOF_GLANCE_CALLER, PROOF_GLANCE_QUESTION, type Label, type LabelVerdict } from "./lib/LabelStore.ts";
import { recordOutput } from "./lib/OutputLedger.ts";
import { atomicWrite } from "./lib/Boundary.ts";
import { withKernelLock } from "./lib/LedgerCore.ts";
import { readRegistry, thresholdRows, type CallerRegistry } from "../ASSAY/Registry.ts";

/**
 * caller + question are set when the flag was a glance-tier finding, so the answer lands on the key earnedStatus asks that Glance question under.
 * derived_from (the criterion the check was compiled from) and probability (the Glance p(yes)) are copied from the finding so the
 * question shows what the flag is about (public issue #2763, @drpaulobernardy). passage is the line of the artifact that shares the
 * most of the criterion's key terms, read only from the same bytes the receipt proofed, and shown as a guess (passageGuess).
 */
export type BatchItem = { n: number; receipt_id: string; check_id: string; artifact: string; artifact_sha256: string; message: string; derived_from?: string; probability?: number; passage?: string; caller?: string; question?: string; criterion?: string; answered?: { verdict: LabelVerdict; at: string } };
export type Batch = { v: 1; id: string; created: string; items: BatchItem[] };

/** Newest receipts scanned per batch: a store of thousands must not make `next` slow. */
export const SCAN_MAX_FILES = 2000;

export function batchDir(): string {
  if (process.env.LIFEOS_LABEL_BATCH_DIR) return process.env.LIFEOS_LABEL_BATCH_DIR;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-label-batches-test-${process.pid}`);
  return join(getLifeosDir(), "USER", "ASSAY", "batches");
}

const BATCH_ID = /^[A-Za-z0-9-]{6,64}$/;
const batchPath = (id: string): string => { invariant(BATCH_ID.test(id), `invalid batch id: ${id}`); return join(batchDir(), `${id}.json`); };

export class UsageError extends Error {}

function isFlag(f: ProofReceipt["findings"][number]): boolean {
  return f.severity === "flag" && f.earned !== true;
}

/** The Glance caller and question a glance-tier finding was asked under: its own when it names them, else Proof's (LabelStore.recordedChecks reads the same key). */
export function glanceKeyOf(f: ProofReceipt["findings"][number]): { caller?: string; question?: string } {
  if (f.tier !== "glance") return {};
  const own = f as typeof f & { caller?: unknown; question?: unknown };
  const s = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  return { caller: s(own.caller) ? own.caller : PROOF_GLANCE_CALLER, question: s(own.question) ? own.question : PROOF_GLANCE_QUESTION };
}

/** The registry threshold the flag's Glance question decides at, or null when the flag names none or the registry has no row. */
function thresholdFor(item: Pick<BatchItem, "caller" | "question">, registry: CallerRegistry): number | null {
  if (!item.caller || !item.question) return null;
  const v = thresholdRows(registry.callers[item.caller])[item.question]?.value;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * A code-review finding's check id (`review:<severity>:<file>[:<line>]`, named in Review.ts writeReviewReceipt) carries its own
 * file and line, so it is its own check, never repeats, and cannot reach the label floor; the reviewer lane earns from
 * `calibration:code-review`, which only Review's ruling labels write. A verdict on one of these changes nothing, so the weekly
 * batch does not ask for it (public issue #3254).
 */
export function isPerLineReviewCheck(check: string): boolean {
  return /^review:[^:]+:./.test(check);
}

/**
 * Pick up to n unearned flags that have no principal label yet (receipt_id + check_id), most informative first (public issue
 * #2764, @drpaulobernardy): a flag whose Glance probability sits nearest its question's threshold ranks first, a flag with no
 * probability or threshold last, newest receipt breaking ties. No receipt or check takes more than a third of the batch while
 * others are waiting, and a glance flag on a criterion a code check on the same receipt already failed is not asked.
 */
export function pickFlags(n: number, opts: { receipts?: string; labelPath?: string; callersPath?: string } = {}): BatchItem[] {
  const dir = opts.receipts ?? receiptDir();
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".history.json"))
    .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, SCAN_MAX_FILES);
  const labelled = new Set(readLabels({ path: opts.labelPath }).filter((l) => l.source === "principal" && l.receipt_id && l.check_id).map((l) => `${l.receipt_id}\u0000${l.check_id}`));
  const registry = readRegistry(opts.callersPath);
  const found: Array<{ ran: number; dist: number; item: Omit<BatchItem, "n"> }> = [];
  for (const { f } of files) {
    let r: ProofReceipt;
    try { r = JSON.parse(readFileSync(join(dir, f), "utf8")) as ProofReceipt; } catch { continue; }
    if (!r || !Array.isArray(r.findings) || typeof r.sha256 !== "string") continue;
    const receipt_id = basename(f, ".json");
    const codeDecided = new Set(r.findings.filter((x) => x.tier === "code" && x.severity === "fail" && typeof x.derived_from === "string").map((x) => x.derived_from));
    const seen = new Set<string>();
    // The criterion key each compiled intent check was asked under (#3094), read the way the label join reads it.
    let criteria = new Map<string, string>();
    try { criteria = new Map(recordedChecks(r).flatMap((c) => (c.criterion ? [[c.check, c.criterion] as const] : []))); } catch { /* a receipt the join cannot read names no criterion */ }
    for (const fd of r.findings.filter(isFlag)) {
      if (isPerLineReviewCheck(fd.check)) continue;
      if (seen.has(fd.check) || labelled.has(`${receipt_id}\u0000${fd.check}`)) continue;
      if (fd.tier === "glance" && typeof fd.derived_from === "string" && codeDecided.has(fd.derived_from)) continue;
      seen.add(fd.check);
      const item: Omit<BatchItem, "n"> = {
        receipt_id, check_id: fd.check, artifact: r.artifact, artifact_sha256: r.sha256, message: fd.message.replace(/\s+/g, " ").slice(0, 200),
        ...(typeof fd.derived_from === "string" && fd.derived_from.trim() ? { derived_from: fd.derived_from.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
        ...(typeof fd.probability === "number" && Number.isFinite(fd.probability) ? { probability: fd.probability } : {}),
        ...glanceKeyOf(fd),
        ...(criteria.has(fd.check) ? { criterion: criteria.get(fd.check)! } : {}),
      };
      const thr = thresholdFor(item, registry);
      found.push({ ran: Date.parse(r.ran_at) || 0, dist: item.probability !== undefined && thr !== null ? Math.abs(item.probability - thr) : Infinity, item });
    }
  }
  const ranked = found.sort((a, b) => (a.dist === b.dist ? 0 : a.dist < b.dist ? -1 : 1) || b.ran - a.ran);
  const cap = Math.max(1, Math.ceil(n / 3));
  const perReceipt = new Map<string, number>(), perCheck = new Map<string, number>();
  const picked: typeof ranked = [], held: typeof ranked = [];
  for (const x of ranked) {
    if (picked.length >= n) break;
    const rc = perReceipt.get(x.item.receipt_id) ?? 0, cc = perCheck.get(x.item.check_id) ?? 0;
    if (rc >= cap || cc >= cap) { held.push(x); continue; }
    perReceipt.set(x.item.receipt_id, rc + 1); perCheck.set(x.item.check_id, cc + 1);
    picked.push(x);
  }
  // The caps spread the batch; they never leave it short while capped flags are waiting.
  for (const x of held) { if (picked.length >= n) break; picked.push(x); }
  return picked.map((x, i) => { const passage = x.item.derived_from ? passageFor(x.item.artifact, x.item.artifact_sha256, x.item.derived_from) : null; return { n: i + 1, ...x.item, ...(passage ? { passage } : {}) }; });
}

/** The longest passage a question shows, and the largest artifact read to find one. */
export const PASSAGE_MAX = 240;
export const PASSAGE_READ_MAX = 2_000_000;
const STOP = new Set("that this with from into when then than they them their there these those what which while where each every have has been being does must should would could about over under only also more most such very other output outputs never always says said".split(" "));
/** The key terms of a criterion: distinct lower-cased words of four or more letters that are not stopwords. */
const keyTerms = (criterion: string): string[] => [...new Set((criterion.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]{3,}/gu) ?? []).filter((w) => !STOP.has(w)))];

/**
 * The line of the text that holds the most of the criterion's key terms (the first such line on a tie), cut to PASSAGE_MAX
 * around its first hit, or null when no line holds any. A guess at the passage a flag is about, never the engine's own span. Pure.
 * Public issue #2763, @drpaulobernardy.
 */
export function passageGuess(text: string, criterion: string): string | null {
  const terms = keyTerms(criterion);
  if (!terms.length) return null;
  let best: { line: string; score: number } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const low = line.toLowerCase();
    const score = terms.filter((t) => low.includes(t)).length;
    if (score > 0 && (!best || score > best.score)) best = { line, score };
  }
  if (!best) return null;
  if (best.line.length <= PASSAGE_MAX) return best.line;
  const low = best.line.toLowerCase();
  const hit = Math.min(...terms.map((t) => low.indexOf(t)).filter((k) => k >= 0));
  const start = Math.max(0, Math.min(hit - Math.floor(PASSAGE_MAX / 3), best.line.length - PASSAGE_MAX));
  return `${start > 0 ? "..." : ""}${best.line.slice(start, start + PASSAGE_MAX).trim()}${start + PASSAGE_MAX < best.line.length ? "..." : ""}`;
}

/** passageGuess over the artifact, only when its bytes are still the ones the receipt proofed and it reads as text; else null. */
function passageFor(artifact: string, sha256: string, criterion: string): string | null {
  try {
    if (!existsSync(artifact) || statSync(artifact).size > PASSAGE_READ_MAX) return null;
    const bytes = readFileSync(artifact);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256 || bytes.includes(0)) return null;
    return passageGuess(bytes.toString("utf8"), criterion);
  } catch { return null; }
}

export function createBatch(n = 10, opts: { receipts?: string; labelPath?: string; callersPath?: string; now?: Date } = {}): Batch | null {
  invariant(Number.isInteger(n) && n >= 1 && n <= 50, "batch size must be 1-50");
  const items = pickFlags(n, opts);
  if (items.length === 0) return null;
  const created = (opts.now ?? new Date()).toISOString();
  const batch: Batch = { v: 1, id: `${created.slice(0, 10)}-${randomUUID().slice(0, 8)}`, created, items };
  mkdirSync(batchDir(), { recursive: true });
  writeFileSync(batchPath(batch.id), JSON.stringify(batch, null, 2), { mode: 0o600 });
  return batch;
}

/** A home-directory prefix in text that goes to the principal is written as ~, never as the absolute path. */
export function tildify(s: string, home: string = homedir()): string {
  return home.length > 1 ? s.split(home).join("~") : s;
}

/** Artifacts appear by basename and any home path inside a flag message is shown as ~/…, so the question text carries no absolute home path. */
export function formatQuestions(b: Batch): string {
  return tildify([`Batch ${b.id}: was each flag right? Answer with: LabelBatch.ts answer ${b.id} ${b.items.slice(0, 3).map((i, k) => `${i.n}${"yns"[k]}`).join(" ")} (y right, n wrong, s unsure)`, "",
    ...b.items.map((i) => `${i.n}. ${basename(i.artifact)}: flag "${i.check_id}"${i.derived_from ? ` on the criterion "${i.derived_from}"` : ""}${i.probability !== undefined ? ` (Glance p(yes)=${i.probability.toFixed(2)})` : ""} said: ${i.message}.${i.passage ? ` Passage it may be about (a guess, the line sharing the most of the criterion's words): "${i.passage}".` : ""} Was this flag right? y/n`)].join("\n"));
}

/** Where a delivered batch lands: ~/Downloads, or LIFEOS_LABEL_DELIVER_DIR (tests). Questions to the principal only; nothing is sent anywhere. */
export function deliverDir(): string {
  if (process.env.LIFEOS_LABEL_DELIVER_DIR) return process.env.LIFEOS_LABEL_DELIVER_DIR;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-label-deliver-test-${process.pid}`);
  return join(homedir(), "Downloads");
}

/** What Proof said about the text, in the terms deliverBatch needs. exit follows Proof: 0 pass, 1 code failure, 2 could not measure. */
export type ProofOutcome = { exit: number; verdict: string; receipt_id: string | null; detail?: string };
export type ProofFn = (file: string) => Promise<ProofOutcome>;

type Finding = { severity?: string; check?: string; message?: string };
const PROOF_SCRIPT = join(import.meta.dir, "..", "..", "skills", "Assay", "Tools", "Proof.ts");

/** The first fail or unavailable finding, as the one line that says why a delivery stopped. */
function firstProblem(findings: Finding[] | undefined): string | undefined {
  const all = findings ?? [];
  const f = all.find((x) => x.severity === "fail") ?? all.find((x) => x.severity === "unavailable");
  return f ? `${f.check ?? "check"}: ${String(f.message ?? "").replace(/\s+/g, " ").slice(0, 160)}` : undefined;
}

type ProofModule = { runProof: (o: { artifact: string; destination: "handoff" }) => Promise<{ exit: number; receipt: { verdict: string; findings: Finding[] } }> };

/**
 * Proof the text in-process through runProof (skills/Assay/Tools/Proof.ts) with destination handoff; when that module cannot be
 * imported, spawn `bun Proof.ts run --artifact <f> --destination handoff --json`. Proof writes the receipt itself.
 */
export const runProofOnFile: ProofFn = async (file) => {
  let mod: ProofModule | null = null;
  try { mod = (await import(PROOF_SCRIPT)) as ProofModule; } catch { mod = null; }
  if (mod && typeof mod.runProof === "function") {
    const r = await mod.runProof({ artifact: file, destination: "handoff" });
    return { exit: r.exit, verdict: r.receipt.verdict, receipt_id: receiptId(file), detail: firstProblem(r.receipt.findings) };
  }
  const p = Bun.spawnSync([process.execPath, PROOF_SCRIPT, "run", "--artifact", file, "--destination", "handoff", "--json"], { stdout: "pipe", stderr: "pipe" });
  let j: { verdict?: unknown; findings?: Finding[] } | null = null;
  try {
    const parsed: unknown = JSON.parse(p.stdout.toString());
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) j = parsed as typeof j;
  } catch { j = null; }
  // Unparseable or verdict-less output is never a pass, whatever the exit code says.
  if (j === null || typeof j.verdict !== "string") {
    return { exit: 2, verdict: "unavailable", receipt_id: receiptId(file), detail: `Proof output was not a receipt (exit ${p.exitCode ?? "none"})` };
  }
  return { exit: p.exitCode ?? 2, verdict: j.verdict, receipt_id: receiptId(file), detail: firstProblem(Array.isArray(j.findings) ? j.findings : []) };
};

/** The Proof verdicts that clear a handoff (Proof exits 0 for exactly these); anything else is never delivered. */
export const DELIVERABLE_VERDICTS: ReadonlySet<string> = new Set(["pass", "admitted-flagged", "unmeasured"]);

export type DeliverResult =
  | { ok: true; file: string; receipt_id: string; verdict: string; state_file: string }
  | { ok: false; exit: 1 | 2; verdict: string; reason: string; receipt_id: string | null; state_file: string };

/**
 * Hand the batch to the principal as a text file (the questions plus how to answer). The text is written to a state file first
 * (the batch dir), Proof runs on it (destination handoff), and only a pass is copied to the delivery dir and recorded in the output
 * ledger with the receipt_id. A Proof fail returns exit 1 and an unavailable verdict exit 2; in both nothing is delivered and nothing
 * is recorded. The file carries only the question text (with at most one PASSAGE_MAX-character passage per question), never an artifact body.
 */
export async function deliverBatch(b: Batch, opts: { dir?: string; now?: Date; ledgerDir?: string; proof?: ProofFn; stateDir?: string } = {}): Promise<DeliverResult> {
  invariant(BATCH_ID.test(b.id), `invalid batch id: ${b.id}`);
  const stateDir = opts.stateDir ?? batchDir();
  mkdirSync(stateDir, { recursive: true });
  const stateFile = join(stateDir, `label-batch-${b.id}.txt`);
  const bytes = Buffer.from(formatQuestions(b) + "\n");
  atomicWrite(resolve(stateFile), bytes);
  const out = await (opts.proof ?? runProofOnFile)(stateFile);
  // Delivery needs BOTH a zero exit and an affirmative verdict: an exit 0 carrying "unavailable", "fail" or an
  // unknown verdict is refused as unmeasured.
  if (out.exit !== 0 || !DELIVERABLE_VERDICTS.has(out.verdict)) {
    const exit = out.exit === 1 || out.verdict === "fail" ? 1 : 2;
    const receipt_id = out.receipt_id && /^[0-9a-f]{64}$/.test(out.receipt_id) ? out.receipt_id : null;
    return { ok: false, exit, verdict: out.verdict, reason: `Proof ${exit === 1 ? "failed" : "could not measure"} the batch text (${out.verdict})${out.detail ? `: ${out.detail}` : ""}; nothing delivered`, receipt_id, state_file: stateFile };
  }
  invariant(out.receipt_id !== null && out.receipt_id.length > 0, "a passing proof carries a receipt_id");
  invariant(readFileSync(stateFile).equals(bytes), "the batch text changed while Proof was running");
  const dir = opts.dir ?? deliverDir();
  mkdirSync(dir, { recursive: true });
  const realDir = realpathSync(dir);
  const filename = `label-batch-${b.id}.txt`;
  const published = join(realDir, filename);
  const staging = mkdtempSync(join(realDir, ".label-batch-"));
  try {
    const staged = join(staging, filename);
    atomicWrite(staged, bytes);
    // Linking publishes the completed file and fails if anything already names the destination.
    linkSync(staged, published);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const rec = recordOutput({ session_id: "label-batch", workflow: "label-batch", boundary: "handoff", channel: "downloads", kind: "text", target: "path:downloads", artifact: published, receipt_id: out.receipt_id, decision: "allowed", reason: "weekly label batch questions, proofed by Assay before delivery", now: opts.now, dir: opts.ledgerDir });
  invariant(rec.ok, `the delivered batch is recorded in the output ledger: ${rec.ok ? "" : rec.error}`);
  return { ok: true, file: join(dir, filename), receipt_id: out.receipt_id, verdict: out.verdict, state_file: stateFile };
}

const ANSWER = /^(\d{1,2})([yns])$/i;
const VERDICT: Record<string, LabelVerdict> = { y: "right", n: "wrong", s: "unsure" };

/** Write one principal label per answer, tied to receipt_id + check_id. Refuses an unknown number or an item already answered, before writing anything. */
export function answerBatch(id: string, answers: string[], opts: { labelPath?: string; by?: string; now?: Date } = {}): Label[] {
  const p = batchPath(id);
  if (!existsSync(p)) throw new UsageError(`no batch ${id}`);
  const result = withKernelLock(`${p}.lock`, () => answerLocked(p, id, answers, opts));
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

function answerLocked(p: string, id: string, answers: string[], opts: { labelPath?: string; by?: string; now?: Date }): Label[] {
  const batch = JSON.parse(readFileSync(p, "utf8")) as Batch;
  invariant(batch.v === 1 && Array.isArray(batch.items), "batch file is malformed");
  if (answers.length === 0) throw new UsageError("answer needs entries like 1y 2n 3s");
  const note = `weekly label batch ${id}`;
  const prior = readLabels({ path: opts.labelPath }).filter((l) => l.source === "principal" && l.kind === "check" && l.note === note);
  const parsed = answers.map((a) => {
    const m = ANSWER.exec(a);
    if (!m) throw new UsageError(`bad answer "${a}" (expected <number><y|n|s>)`);
    const item = batch.items.find((i) => i.n === Number(m[1]));
    if (!item) throw new UsageError(`batch ${id} has no question ${m[1]}`);
    if (item.answered) throw new UsageError(`question ${item.n} of ${id} is already answered`);
    invariant(!item.caller === !item.question, `batch item ${item.n} names caller and question together or neither`);
    const verdict = VERDICT[m[2]!.toLowerCase()]!;
    const labelId = `label-batch:${id}:${item.n}`;
    const saved = prior.find((l) => l.receipt_id === item.receipt_id && l.check_id === item.check_id && l.artifact_sha256 === item.artifact_sha256);
    if (saved && saved.verdict !== verdict) throw new UsageError(`question ${item.n} of ${id} already has a saved ${saved.verdict} answer`);
    return { item, verdict, labelId, saved };
  });
  invariant(new Set(parsed.map((x) => x.item.n)).size === parsed.length, "a question is answered once per call");
  const at = (opts.now ?? new Date()).toISOString();
  const written = parsed.map(({ item, verdict, labelId, saved }) => {
    const l = saved ?? addLabel({ id: labelId, source: "principal", kind: "check", receipt_id: item.receipt_id, artifact_sha256: item.artifact_sha256, check_id: item.check_id, ...(item.caller && item.question ? { caller: item.caller, question: item.question } : {}), ...(item.probability !== undefined ? { probability: item.probability } : {}), ...(item.criterion ? { criterion: item.criterion } : {}), verdict, by: opts.by ?? "principal", note, ts: at }, { path: opts.labelPath });
    invariant(l.verdict === verdict && l.receipt_id === item.receipt_id && l.check_id === item.check_id && l.artifact_sha256 === item.artifact_sha256, `saved label does not match question ${item.n} of ${id}`);
    item.answered = { verdict: l.verdict, at: l.ts };
    return l;
  });
  atomicWrite(resolve(p), JSON.stringify(batch, null, 2));
  return written;
}

/** ISO week key, e.g. 2026-W40 (Monday-based, UTC). */
export function isoWeek(ts: string): string {
  const d = new Date(Date.parse(ts));
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

export type WeekStat = { week: string; principal: number; proxy: number; total: number };
export function labelStats(opts: { labelPath?: string } = {}): WeekStat[] {
  const by = new Map<string, WeekStat>();
  for (const l of readLabels({ path: opts.labelPath })) {
    if (!Number.isFinite(Date.parse(l.ts))) continue;
    const w = isoWeek(l.ts);
    const s = by.get(w) ?? { week: w, principal: 0, proxy: 0, total: 0 };
    s[l.source]++; s.total++;
    by.set(w, s);
  }
  return [...by.values()].sort((a, b) => a.week.localeCompare(b.week));
}

export async function main(argv: string[], deps: { proof?: ProofFn } = {}): Promise<number> {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  try {
    switch (cmd) {
      case "next": {
        const ni = args.indexOf("--n");
        const n = ni >= 0 ? Number(args[ni + 1]) : 10;
        if (!Number.isInteger(n) || n < 1 || n > 50) throw new UsageError("--n must be an integer 1-50");
        const deliver = args.includes("--deliver");
        const b = createBatch(n);
        if (!b) { console.log(json ? JSON.stringify(deliver ? { batch: null, delivered: null } : { batch: null }) : "No unlabelled unearned flags in recent receipts."); return 0; }
        const d = deliver ? await deliverBatch(b, { proof: deps.proof }) : null;
        if (d && !d.ok) {
          const verdict = d.exit === 1 ? "fail" : "unavailable";
          const reason = `Proof ${d.exit === 1 ? "failed" : "could not measure"} the batch text; nothing delivered`;
          if (json) console.log(JSON.stringify({ delivered: null, verdict, exit: d.exit, reason, receipt_id: d.receipt_id }));
          console.error(`${reason}${d.receipt_id ? ` (receipt ${d.receipt_id})` : ""}`);
          return d.exit;
        }
        const delivered = d && d.ok ? d : null;
        console.log(json ? JSON.stringify(deliver ? { batch: b, delivered: delivered ? basename(delivered.file) : null, receipt_id: delivered?.receipt_id ?? null } : b) : formatQuestions(b) + (delivered ? `\n\nDelivered to ${tildify(delivered.file)}` : ""));
        return 0;
      }
      case "answer": {
        const [id, ...ans] = args;
        if (!id) throw new UsageError("answer needs <batch-id> and entries like 1y 2n");
        const ls = answerBatch(id, ans);
        console.log(json ? JSON.stringify(ls) : `Wrote ${ls.length} principal label(s) for batch ${id}.`);
        return 0;
      }
      case "stats": {
        const s = labelStats();
        console.log(json ? JSON.stringify(s) : s.length ? ["week      principal  proxy  total", ...s.map((w) => `${w.week}  ${String(w.principal).padStart(9)}  ${String(w.proxy).padStart(5)}  ${String(w.total).padStart(5)}`)].join("\n") : "No labels yet.");
        return 0;
      }
      default:
        console.error("usage: LabelBatch.ts next [--n 10] [--deliver] | answer <batch-id> 1y 2n 3s | stats  (add --json)");
        return 64;
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error(e.message); return 64; }
    throw e;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
