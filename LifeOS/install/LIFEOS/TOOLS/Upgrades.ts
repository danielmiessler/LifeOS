#!/usr/bin/env bun
/**
 * @version 1.3.1.2
 * Upgrades.ts — the Upgrades store: every system-improvement candidate as one
 * typed record with a lifecycle, regardless of where it came from.
 *
 * Proof gate (Review ISA F18, 2026-11-12): a record lists the recorded misses it answers in `answers` (Errata ids
 * or `session:turn`, set at `add --answers` or backfilled from Errata's links.upgrade_id by `answers-backfill`), and
 * reaches `verified` only through setStatus naming proof evidence (`verify <id> --evidence <ev-id>`): a file
 * `Review.ts prove` wrote after running the unfixed control and the fix on one of them, whose counts the gate
 * re-derives from the arms' raw output. A watch verdict or an impact reading is a `note`, never the status.
 * Legacy records verified before the gate can carry a `grandfathered` reason in place of proof.
 * A move to applied or verified writes back to the answered errata (Review ISA ISC-256, writeBackErrata): applied
 * links each one to the record, verified marks each one fixed.
 *
 * Generator budgets (2026-11-10, /al change 2): every generator shares one budget of the principal's
 * attention (HillClimbing.md § Attention is the scarce resource), split by source in
 * USER/CONFIG/upgrades-budgets.json. `add` refuses a new record from a source whose open (recommended)
 * records have reached its share, and the reason names the source and its count.
 * Directive, correction and review carry the principal's instructions or approvals and have no budget.
 * A budget of 0 pauses a source. `budget` prints each source's count against its share.
 *
 * Census dual-write (Census ISA F8, Replay migration step 1): after each store
 * write succeeds, the same change is written as a `proposal:<id>` RES through
 * LIFEOS/CENSUS/res.ts: add → create, accept/reject/apply/verify/expire → move
 * (plus a set of ledger_id on apply). The store stays the truth: a RES write
 * that fails or is refused never fails the store write; it is counted in
 * `resDualWrite` and in `.res-dualwrite.json` beside the records. A move to
 * accepted lands in the record only when the caller passes the principal's
 * channel as `by` (`principal:<channel>`); any other writer's accept is refused
 * there and recorded on the `move` stream, so `compare things-proposal` shows it.
 *
 * Store:   LIFEOS/MEMORY/UPGRADES/records/<id>.md   (frontmatter + body)
 * Sidecar: LIFEOS/MEMORY/UPGRADES/.state.json       (claim-hash dedup)
 *
 * Lifecycle: recommended → accepted → applied → verified | rejected | expired
 * Sources:   directive | correction | upgrade-skill | algo-run | autonomous | manual | analysis (/a)
 *            (autonomous records live in WISDOM/FRAMES/_hypotheses/ and are
 *             merged in at the Pulse layer — the deriver's format is unchanged)
 *
 * The Ledger (MEMORY/SYSTEMUPDATES/) stays applied-only; `apply` here stamps
 * ledger_id so the pending half and the applied half point at each other.
 *
 * Fix judgment (conversation-video-fixes F5, ISC-8): `add` on the CLI (addUpgradeJudged) asks Assay's
 * judgment layer one question about the claim, caller `upgrade-fix-judge`: does the proposed fix remove
 * the cause, or does it add a rule, step, exemption or phrase-keyed check that leaves the cause in
 * place (Constitution § Self-Healing Infrastructure)? The verdict (yes | no | unavailable) and a
 * one-line reason are written on the record (`fix_verdict`, `fix_reason`), and a no is marked in
 * `list`. The caller is advisory (shadow): it flags and never blocks the add, and a judge that cannot
 * answer records "unavailable". Programmatic addUpgrade stays synchronous and unjudged.
 *
 * Uses Assay's judgment layer (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md); judgment caller `upgrade-fix-judge`.
 *
 * Consumed by: SatisfactionCapture.hook.ts (directive capture),
 * PULSE/modules/upgrades.ts (dashboard), skills/Upgrade + /algo intents
 * (persist recommendations), LIFEOS/TOOLS/CreateUpdate.ts (--upgrade-id).
 */

import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from "fs";
import { join, resolve } from "path";
import { createHash, randomUUID } from "crypto";
import { invariant, InvariantViolation } from "./Invariant";
import { confinedPath } from "./lib/Boundary";
import { scriptSuffix } from "./lib/UnicodeKey"; // public discussion #3107
import { getClaudeDir, getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { proportionVerdict } from "../ASSAY/Impact";
import { lifeosUserDir } from "./LifeosConfig";
import { writeEventOnce as replayWriteEventOnce } from "../REPLAY/index";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

function storePaths() {
  // LIFEOS_UPGRADES_DIR redirects the store so a test never writes the live queue.
  const upgradesDir = process.env.LIFEOS_UPGRADES_DIR || join(getLifeosDir(), "MEMORY", "UPGRADES");
  return {
    upgradesDir,
    recordsDir: join(upgradesDir, "records"),
    stateFile: join(upgradesDir, ".state.json"),
  };
}
const EXPIRY_DAYS = 30;
/** The store root as an absolute path, taken before any write holds a directory (a relative env value must never resolve against a held one). */
function storeRoot(): string {
  return resolve(storePaths().upgradesDir);
}
/** A minted id is `<15-char stamp>_<slug>-<6 hex>`; capping the slug keeps every minted id inside isValidUpgradeId's 200. */
const SLUG_MAX = 150;

export type UpgradeStatus = "recommended" | "accepted" | "applied" | "verified" | "rejected" | "expired";
export type UpgradeSource = "directive" | "correction" | "upgrade-skill" | "algo-run" | "autonomous" | "manual" | "coach" | "errata" | "assay-miss" | "hillclimb" | "review" | "evidence" | "analysis" | "loop" | "distill" | "integrity";

/** Runtime allow-lists: the TypeScript unions vanish at the CLI boundary, so the values are enforced here. */
export const UPGRADE_SOURCES: readonly UpgradeSource[] = ["directive", "correction", "upgrade-skill", "algo-run", "autonomous", "manual", "coach", "errata", "assay-miss", "hillclimb", "review", "evidence", "analysis", "loop", "distill", "integrity"];
export const UPGRADE_STATUSES: readonly UpgradeStatus[] = ["recommended", "accepted", "applied", "verified", "rejected", "expired"];

/** An id becomes a filename: one safe path segment, no separators, no dot-dot, bounded. */
export function isValidUpgradeId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) && !id.includes("..");
}

/** A frontmatter value must stay on one line: a newline lets a caller forge later keys (e.g. status). */
const hasLineBreak = (v: unknown): boolean => typeof v === "string" && /[\r\n\u2028\u2029]/.test(v);

export interface UpgradeInput {
  claim: string;                 // what should change (one sentence is fine)
  source: UpgradeSource;
  current_state?: string;        // what happens today
  recommendation?: string;       // the proposed encoding
  target_surface?: string;       // hook | doctrine | rule | skill | settings | context
  confidence?: number;           // 0-1
  session_id?: string;
  evidence?: string[];           // session ids, incident dirs, report paths, URLs
  // ── coach source (CoachReview.ts) — behavioral recs mined from corrections ──
  quote?: string;                // verbatim correction, in the principal's words. REQUIRED when source=coach (the record's anchor + Pulse headline).
  category?: string;             // voice | format | process | verification | delegation | judgment
  // ── loop source (LIFEOS/LOOP) — the ideal-state row or goal id the proposed move closes ──
  serves?: string;               // IS-NNNN or a goal id; one token, no spaces
  /** The recorded misses this record answers: Errata ids (ERR-…) or `session:turn`. A proof must be run on one of them (Review ISA ISC-119). */
  answers?: string[];
}

// ── Proof (Review ISA F18, ISC-119..124) ──

/** How a fix was proven on the miss it was made for. */
export type ProofKind = "turn-replay" | "escape-replay" | "regression";
export const PROOF_KINDS: readonly ProofKind[] = ["turn-replay", "escape-replay", "regression"];

/**
 * The evidence a proof run leaves: written by `Review.ts prove` (LIFEOS/REVIEW/Proof.ts), the only code that runs the
 * arms, into `LIFEOS/USER/REVIEW/proofs/<id>.json`, and hashed over its whole content. `raw` is each arm's own output:
 * the `bun test` output of a regression arm, the TurnReplay arm result, the Assay case summary of an escape arm. The
 * gate re-derives every count from `raw`, never from a field a caller states.
 *   run.fixture_miss  turn-replay: the miss the Rewind fixture was built from (its Errata id, or session:turn)
 *   run.name          regression: the test name, which must carry the miss id
 *   run.case_source   escape-replay: the case's source values, one of which must be the miss
 */
export interface ProofEvidence {
  v: 1; id: string; record_id: string; kind: ProofKind; miss: string; at: string;
  run: {
    fixture_miss?: string; model?: string; k?: number;
    test?: string; name?: string; pre_fix_commit?: string; fixed_commit?: string; repo?: string; sandbox?: string;
    file?: string; case_id?: string; case_source?: string[];
  };
  raw: { control: string; fixed: string };
  hash: string;
}

/** What setStatus writes on a verified record: derived from its evidence by the gate, never handed in by a caller. */
export interface UpgradeProof {
  kind: ProofKind;
  ref: string;               // evidence:<id>
  hash: string;              // the evidence's content hash when the gate read it
  miss: string;
  control: "fail";
  fixed: "pass";
  at: string;
  arms: { control: ProofArm; fixed: ProofArm };
  k?: number;
  model?: string;
  pre_fix_commit?: string;
  fixed_commit?: string;
  test?: string;
}
export interface ProofArm { pass?: number; n?: number; fail?: number; ran?: number }

/** A recorded miss: an Errata id, or a session id and a prompt index. */
const ERRATA_ID_RE = /^ERR-\d{8}-\d{6}-[0-9a-f]{4,12}$/;
const SESSION_TURN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}:\d{1,6}$/;
export const isAnswerRef = (v: unknown): v is string => typeof v === "string" && (ERRATA_ID_RE.test(v) || SESSION_TURN_RE.test(v));

/**
 * What a record's proof needs, recorded when it moves to applied (Review ISA F23, ISC-269): the miss from its answers,
 * the regression case (a repo-relative test file and a case name carrying the miss) and the commits it fails on and
 * passes on. Regression only: it is the one door Review's daily run proves with no model call (ISC-274).
 */
export interface ProofPlan { kind: "regression"; miss: string; test: string; name: string; pre_fix: string; fixed: string }
const PLAN_KEYS = ["kind", "miss", "test", "name", "pre_fix", "fixed"];
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
/** Why a plan cannot prove this record, or null. Pure. */
export function proofPlanRefusal(p: unknown, record: { answers?: string[] }): string | null {
  if (!p || typeof p !== "object" || Array.isArray(p)) return "the plan is not an object";
  const q = p as Record<string, unknown>;
  const extra = Object.keys(q).filter((k) => !PLAN_KEYS.includes(k));
  if (extra.length) return `the plan has unknown fields: ${extra.join(", ")}`;
  if (q.kind !== "regression") return "a plan's kind is regression, the one door the daily run proves with no model call";
  const answers = record.answers ?? [];
  if (typeof q.miss !== "string" || !answers.includes(q.miss)) return `the plan's miss must be one of the record's answers (${answers.join(", ") || "none yet: add one with Upgrades.ts answers <id> --add <ERR-id|session:turn>"})`;
  if (typeof q.test !== "string" || !/^[A-Za-z0-9_.@/-]+\.test\.(ts|tsx|js|mjs)$/.test(q.test) || q.test.includes("..") || q.test.startsWith("/")) return "the plan's test is a repo-relative *.test.ts file";
  if (typeof q.name !== "string" || !q.name.includes(q.miss) || hasLineBreak(q.name) || q.name.length > 300) return `the plan's case name is one line that carries the miss ${q.miss}`;
  for (const k of ["pre_fix", "fixed"] as const) if (typeof q[k] !== "string" || !COMMIT_RE.test(q[k] as string)) return `the plan's ${k} is a commit id (7 to 40 hex)`;
  if (q.pre_fix === q.fixed) return "the plan's pre_fix and fixed are different commits";
  return null;
}
/** Why a no-proof reason is not one, or null. Pure. */
export function noProofRefusal(s: unknown): string | null {
  return typeof s === "string" && s.trim().length >= 8 && s.length <= 300 && !hasLineBreak(s) ? null : "the no-proof reason is one line of 8 to 300 characters";
}
/** The reason prefix setStatus returns for a move to applied that records neither a plan nor a no-proof reason. */
export const PLAN_REQUIRED = "proof_plan_required";
export const PLAN_HOW = 'record what its proof needs: a regression plan (--miss <answer> --proof-test <file> --proof-name "<case carrying the miss>" --pre-fix <commit> --fixed <commit>), or --no-proof "<why no proof applies>" (Review ISA ISC-269)';

/** The reason prefix setStatus returns for a move to verified with no evidence at all. */
export const PROOF_REQUIRED = "proof_required";
/** An evidence id: `ev-<yyyymmdd>-<12 hex>`. */
export const EVIDENCE_ID_RE = /^ev-\d{8}-[0-9a-f]{12}$/;
/** The fewest trials an escape-replay arm may run: 0/4 against 4/4 is the smallest split proportionVerdict reads as better. */
export const ESCAPE_MIN_K = 4;

/** Where proof evidence lives: Review's store (REVIEW_DIR in tests, else LIFEOS/USER/REVIEW), under proofs/. */
export function evidenceDir(): string {
  return join(process.env.REVIEW_DIR ?? join(getLifeosDir(), "USER", "REVIEW"), "proofs");
}

/** The content hash of an evidence body (every field but `hash`, in its written order). */
export function evidenceHash(body: Omit<ProofEvidence, "hash">): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

/** Test seam, never set in production: whether a commit exists in a repo (git cat-file). */
export const _proofHooks: { commitExists?: (repo: string, sha: string) => boolean } = {};

function commitExists(repo: string, sha: string): boolean {
  if (_proofHooks.commitExists) return _proofHooks.commitExists(repo, sha);
  const r = Bun.spawnSync(["git", "-C", repo, "cat-file", "-e", `${sha}^{commit}`], { stdout: "ignore", stderr: "ignore" });
  return r.exitCode === 0;
}

/** Counts from `bun test` output; a load or unhandled error is an infra error, never a failed case. Pure. */
export function parseBunTest(out: string, exitCode: number | null): { ran: number; pass: number; fail: number; error?: string } {
  const n = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
  const pass = n(/^\s*(\d+) pass\b/m), fail = n(/^\s*(\d+) fail\b/m), ran = n(/Ran (\d+) tests?/);
  const load = /(Cannot find (?:module|package)[^\n]*|Unhandled error between tests|error: Could not resolve[^\n]*|SyntaxError[^\n]*)/.exec(out);
  if (load) return { ran, pass, fail, error: load[1]!.slice(0, 200) };
  if (exitCode === null) return { ran, pass, fail, error: "timed out" };
  return { ran, pass, fail };
}

/** Reads one evidence file by id, confined to the evidence dir with symlinks resolved, and checks its hash. */
export function readEvidence(id: string): { evidence?: ProofEvidence; error?: string } {
  if (!EVIDENCE_ID_RE.test(id)) return { error: `evidence id ${JSON.stringify(id)} is not ev-<date>-<hex>` };
  const dir = realDir(evidenceDir());
  if (!dir) return { error: `no evidence dir ${evidenceDir()}` };
  const real = confinedPath(dir, `${id}.json`);
  if (!real) return { error: `evidence ${id} is not inside ${dir}` };
  let e: ProofEvidence;
  try { e = JSON.parse(readFileSync(real, "utf-8")) as ProofEvidence; } catch { return { error: `evidence ${id} is missing or not JSON` }; }
  const { hash, ...body } = e;
  if (typeof hash !== "string" || hash !== evidenceHash(body)) return { error: `evidence ${id} does not match its content hash` };
  if (e.id !== id) return { error: `evidence ${id} names itself ${e.id}` };
  return { evidence: e };
}

const parseArm = (raw: string): Record<string, unknown> | null => { try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : null; } catch { return null; } };
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * The proof a piece of evidence makes for `record`, or why it makes none. Read-only. The run must be bound to a miss the
 * record answers (ISC-119), every count is re-derived from the arms' raw output (ISC-124), a replay or escape split must
 * read better by Assay's proportionVerdict, and a regression's pre-fix and fixed commits must exist.
 */
export function proofFromEvidence(e: ProofEvidence, record: Pick<UpgradeRecord, "id" | "answers">): { proof?: UpgradeProof; refusal?: string } {
  const no = (refusal: string) => ({ refusal });
  if (e.v !== 1 || !PROOF_KINDS.includes(e.kind)) return no("evidence has no known kind");
  if (e.record_id !== record.id) return no(`evidence ${e.id} is for record ${e.record_id}, not ${record.id}`);
  const answers = record.answers ?? [];
  if (!answers.length) return no("the record lists no answers (recorded misses), so there is no miss to prove on");
  if (!answers.includes(e.miss)) return no(`evidence miss ${JSON.stringify(e.miss)} is not one of the record's answers`);
  if (typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) return no("evidence at is not an ISO time");
  const base = { kind: e.kind, ref: `evidence:${e.id}`, hash: e.hash, miss: e.miss, control: "fail" as const, fixed: "pass" as const, at: e.at };
  if (e.kind === "regression") {
    if (typeof e.run.name !== "string" || !e.run.name.includes(e.miss)) return no(`the regression case name must carry the miss it answers (${e.miss})`);
    for (const k of ["pre_fix_commit", "fixed_commit"] as const)
      if (typeof e.run[k] !== "string" || !/^[0-9a-f]{7,40}$/.test(e.run[k]!)) return no(`regression evidence records the ${k.replace(/_/g, " ")} its arm ran on`);
    const repo = e.run.repo ?? getClaudeDir();
    for (const k of ["pre_fix_commit", "fixed_commit"] as const)
      if (!commitExists(repo, e.run[k]!)) return no(`${k.replace(/_/g, " ")} ${e.run[k]} does not exist in ${repo}`);
    const c = parseBunTest(e.raw.control, 1), f = parseBunTest(e.raw.fixed, 0);
    if (c.error || !c.ran || !c.fail) return no(`the control arm's own output shows ${c.ran} run, ${c.fail} failed${c.error ? ` (${c.error})` : ""}: it did not fail on the miss`);
    if (f.error || !f.ran || f.fail) return no(`the fixed arm's own output shows ${f.ran} run, ${f.fail} failed${f.error ? ` (${f.error})` : ""}`);
    return { proof: { ...base, arms: { control: { ran: c.ran, fail: c.fail }, fixed: { ran: f.ran, fail: f.fail } }, pre_fix_commit: e.run.pre_fix_commit, fixed_commit: e.run.fixed_commit, test: `${e.run.test} -t ${e.run.name}` } };
  }
  let c: { pass: number; n: number }, f: { pass: number; n: number };
  if (e.kind === "turn-replay") {
    if (e.run.fixture_miss !== e.miss) return no(`the replay fixture was built from ${JSON.stringify(e.run.fixture_miss)}, not the miss ${e.miss}`);
    const rc = parseArm(e.raw.control), rf = parseArm(e.raw.fixed);
    if (!rc || !rf || !isCount(rc.pass) || !isCount(rc.n) || !isCount(rf.pass) || !isCount(rf.n) || rc.pass > rc.n || rf.pass > rf.n || !rc.n || !rf.n) return no("turn-replay arms' raw results carry no pass and n counts");
    c = { pass: rc.pass, n: rc.n }; f = { pass: rf.pass, n: rf.n };
  } else {
    if (!Array.isArray(e.run.case_source) || !e.run.case_source.includes(e.miss)) return no(`the escape case ${e.run.case_id ?? "?"} does not name the miss ${e.miss} in its source`);
    const rc = parseArm(e.raw.control), rf = parseArm(e.raw.fixed);
    const k = rc?.trials;
    if (!rc || !rf || !isCount(k) || rf.trials !== k) return no("escape-replay arms' raw results carry no shared trial count");
    if (k < ESCAPE_MIN_K) return no(`escape-replay ran ${k} trials per arm; ${ESCAPE_MIN_K} is the fewest that can read better`);
    if (e.run.k !== k) return no(`the escape evidence states k=${String(e.run.k)} but its raw arms ran ${k} trials`);
    // A case summary gives pass^k (all trials passed) and pass@k (any passed): only 0/k and k/k are exact counts.
    if (rc.pass_at_k !== 0) return no("the escape control arm passed the case on at least one trial, so it did not fail on the miss");
    if (rf.pass_to_k !== 1) return no("the escape fixed arm did not pass the case on every trial");
    c = { pass: 0, n: k }; f = { pass: k, n: k };
  }
  const v = proportionVerdict(c, f);
  if (v.verdict !== "better") return no(`${e.kind} arms read ${v.verdict} by proportionVerdict (control ${c.pass}/${c.n}, fixed ${f.pass}/${f.n}), not better`);
  return { proof: { ...base, arms: { control: c, fixed: f }, ...(isCount(e.run.k) ? { k: e.run.k } : {}), ...(e.run.model ? { model: e.run.model } : {}) } };
}

/** The structural check a stored proof must pass to be rendered or read back as one (the evidence was checked at the move). */
export function storedProofRefusal(p: unknown, record: Pick<UpgradeRecord, "answers">): string | null {
  if (!p || typeof p !== "object" || Array.isArray(p)) return "proof is not an object";
  const q = p as Partial<UpgradeProof>;
  if (!PROOF_KINDS.includes(q.kind as ProofKind)) return "proof kind";
  if (typeof q.ref !== "string" || !/^evidence:ev-\d{8}-[0-9a-f]{12}$/.test(q.ref)) return "proof ref names no evidence";
  if (typeof q.hash !== "string" || !/^[0-9a-f]{64}$/.test(q.hash)) return "proof carries no evidence hash";
  if (typeof q.miss !== "string" || !(record.answers ?? []).includes(q.miss)) return "proof miss is not one of the record's answers";
  if (q.control !== "fail" || q.fixed !== "pass") return "proof arms are not a failed control and a passing fix";
  if (!q.arms?.control || !q.arms?.fixed) return "proof carries no arms";
  return null;
}

/** The advisory verdict on a filed fix: it removes the cause (yes), leaves it in place (no), or the judge could not answer (unavailable). */
export type FixVerdict = "yes" | "no" | "unavailable";
export const FIX_VERDICTS: readonly FixVerdict[] = ["yes", "no", "unavailable"];

export interface UpgradeRecord extends UpgradeInput {
  /** Present only on a record filed through addUpgradeJudged. A no means the fix leaves the cause in place. */
  fix_verdict?: FixVerdict;
  /** One line saying why; written with fix_verdict. */
  fix_reason?: string;
  /** Set only by setStatus on the move to verified: the proof that passed the gate (ISC-119). */
  proof?: UpgradeProof;
  /** A record verified before proofs existed, marked so explicitly with why (one line); never set on a new move. */
  grandfathered?: string;
  /** Set on the move to applied (or by setProofPlan): what its proof needs (Review ISA ISC-269). */
  proof_plan?: ProofPlan;
  /** Set instead of a plan: one line saying why no proof applies; the record then reads proof owed with it. */
  no_proof?: string;
  id: string;
  slug: string;
  status: UpgradeStatus;
  created: string;
  expires: string;
  ledger_id: string | null;
  notes: string[];
  filename: string;
}

interface StoreState {
  schema_version: number;
  claim_hashes: Record<string, { id: string; created: string }>;
}

// ── State sidecar ──

function loadState(): StoreState {
  const { stateFile } = storePaths();
  try {
    if (existsSync(stateFile)) {
      // A linked sidecar is read through only while it resolves to a regular file inside the store, so a
      // history kept elsewhere in the store still dedups; one leading out of the store is never read.
      // saveState replaces any link with a real file holding this state, never writing through it.
      const path = lstatSync(stateFile).isSymbolicLink() ? confinedStateTarget() : stateFile;
      if (path) return JSON.parse(readFileSync(path, "utf-8"));
    }
  } catch {}
  return { schema_version: 1, claim_hashes: {} };
}

/** The real path a linked `.state.json` resolves to, when that is a regular file inside the store (Boundary.confinedPath), else null. Read-only. */
function confinedStateTarget(): string | null {
  const root = realDir(storeRoot());
  if (!root) return null;
  const real = confinedPath(root, ".state.json");
  try { return real && statSync(real).isFile() ? real : null; } catch { return null; }
}

function saveState(st: StoreState): void {
  invariant(st && typeof st.claim_hashes === "object", "saveState: state has no claim_hashes map");
  const abs = storeRoot();
  mkdirSync(abs, { recursive: true });
  // Written inside the held store root and renamed over the leaf: a symlink planted at the sidecar is
  // replaced, never written through, and a root swapped after the check never receives the bytes.
  const refused = pinnedWrite(() => realDir(abs), ".state.json", JSON.stringify(st, null, 2), "replace");
  if (refused) throw new UpgradeStoreError(refused, "state sidecar");
}

export function claimHash(claim: string): string {
  const norm = claim.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim(); // letters of any script count (public discussion #3107)
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

// ── Record I/O ──

function slugify(text: string): string {
  // A digest in the claim (a false-pass output id) keeps its first 8 characters: a 40+ hex run in an id reads as a
  // credential to the record, which then refuses every commit row naming the file (2026-12-01).
  const slug = text.toLowerCase().replace(/[a-f0-9]{16,}/g, (h) => h.slice(0, 8)).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").slice(0, 8).join("-");
  const suffix = scriptSuffix(text); // a non-Latin proposal keeps its own name, not "upgrade" (public discussion #3107)
  return `${slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "") || "upgrade"}${suffix}`;
}

function esc(s: string): string {
  return s.replace(/"/g, '\\"').replace(/\n/g, " ");
}

function renderRecord(r: UpgradeRecord): string {
  // Persistent-state writer: every scalar that lands in the frontmatter is one line and
  // the enums hold. addUpgrade/setStatus validate first; reaching this is an impossible state.
  invariant(isValidUpgradeId(r.id), `renderRecord: invalid upgrade id ${JSON.stringify(r.id)}`);
  invariant(UPGRADE_STATUSES.includes(r.status), `renderRecord: invalid status ${r.status}`);
  // Legacy records carry retired sources (principal, session, ...); only a line break is impossible.
  invariant(typeof r.source === "string" && !hasLineBreak(r.source), `renderRecord: source contains a line break`);
  for (const [k, v] of Object.entries({ slug: r.slug, created: r.created, expires: r.expires, target_surface: r.target_surface, category: r.category, session_id: r.session_id, ledger_id: r.ledger_id, confidence: r.confidence }))
    invariant(!hasLineBreak(typeof v === "number" ? String(v) : v), `renderRecord: frontmatter field ${k} contains a line break`);
  const evidence = (r.evidence ?? []).map((e) => `  - "${esc(e)}"`).join("\n");
  // category/quote are emitted only when present, so non-coach records render
  // byte-identically to before this field pair existed.
  const category = r.category ? `category: ${r.category}\n` : "";
  const quote = r.quote ? `quote: "${esc(r.quote)}"\n` : "";
  // serves is emitted only when present (loop records), so other records render byte-identically.
  invariant(r.serves === undefined || /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(r.serves), `renderRecord: invalid serves ${JSON.stringify(r.serves)}`);
  const serves = r.serves ? `serves: ${r.serves}\n` : "";
  // fix_verdict/fix_reason are emitted only when present, so a record never judged renders byte-identically.
  invariant(r.fix_verdict === undefined || FIX_VERDICTS.includes(r.fix_verdict), `renderRecord: invalid fix_verdict ${JSON.stringify(r.fix_verdict)}`);
  invariant(r.fix_reason === undefined || (typeof r.fix_reason === "string" && !hasLineBreak(r.fix_reason)), "renderRecord: fix_reason is not one line");
  const fix = (r.fix_verdict ? `fix_verdict: ${r.fix_verdict}\n` : "") + (r.fix_reason ? `fix_reason: "${esc(r.fix_reason)}"\n` : "");
  // answers, proof and grandfathered are emitted only when present, so a record without them renders byte-identically.
  invariant(r.answers === undefined || (Array.isArray(r.answers) && r.answers.every(isAnswerRef)), `renderRecord: answers must be Errata ids or session:turn`);
  // Structural here: the evidence was read and checked in setStatus's gate, and a moved repo must never make a note unwritable.
  invariant(r.proof === undefined || storedProofRefusal(r.proof, r) === null, `renderRecord: proof on ${r.id} is not a proof: ${r.proof ? storedProofRefusal(r.proof, r) : ""}`);
  invariant(r.grandfathered === undefined || (typeof r.grandfathered === "string" && r.grandfathered.trim().length > 0 && !hasLineBreak(r.grandfathered)), "renderRecord: grandfathered is one non-empty line");
  invariant(r.proof_plan === undefined || proofPlanRefusal(r.proof_plan, r) === null, `renderRecord: proof_plan on ${r.id} is not a plan`);
  invariant(r.no_proof === undefined || noProofRefusal(r.no_proof) === null, "renderRecord: no_proof is one line");
  invariant(r.status !== "verified" || !!r.proof || !!r.grandfathered, `renderRecord: ${r.id} is verified with neither a proof nor a grandfathered mark`);
  const answers = r.answers?.length ? `answers:\n${r.answers.map((a) => `  - "${a}"`).join("\n")}\n` : "";
  const proof = (r.proof ? `proof: ${JSON.stringify(r.proof)}\n` : "") + (r.grandfathered ? `grandfathered: "${esc(r.grandfathered)}"\n` : "")
    + (r.proof_plan ? `proof_plan: ${JSON.stringify(r.proof_plan)}\n` : "") + (r.no_proof ? `no_proof: "${esc(r.no_proof)}"\n` : "");
  return `---
id: ${r.id}
slug: ${r.slug}
status: ${r.status}
source: ${r.source}
created: ${r.created}
expires: ${r.expires}
confidence: ${r.confidence ?? 0.5}
target_surface: ${r.target_surface ?? "unknown"}
${category}${quote}${serves}${fix}${proof}session_id: ${r.session_id ?? ""}
ledger_id: ${r.ledger_id ?? ""}
evidence:
${evidence}
${answers}---

## Claim

${r.claim}

## Current State

${r.current_state ?? "(not stated)"}

## Recommendation

${r.recommendation ?? "(not yet drafted)"}

## Notes
${r.notes.map((n) => `\n- ${n}`).join("")}
`;
}

/**
 * The real records dir, confined against the store root (Boundary.confinedPath, symlinks resolved first),
 * or null. The trust boundary is the store, never the records dir itself: a `records` that is a link out
 * of the store resolves outside it and is refused, and so is one that collapses onto the store root.
 */
function realRecordsDir(abs: string = storeRoot()): string | null {
  const root = realDir(abs);
  if (!root) return null;
  const dir = confinedPath(root, "records");
  return dir && dir !== root ? dir : null;
}

/** The real path of an absolute directory path, or null when it does not resolve. */
function realDir(abs: string): string | null {
  try { return realpathSync(abs); } catch { return null; }
}

/** Resolve a record file to a real path inside the store's records dir, or null. Symlinks are dereferenced BEFORE the boundary check. */
function containedRecordPath(filename: string): string | null {
  if (!filename.endsWith(".md") || !isValidUpgradeId(filename.slice(0, -3))) return null;
  const dir = realRecordsDir();
  if (!dir) return null;
  const real = confinedPath(dir, filename);
  if (!real) return null;
  try { return statSync(real).isFile() ? real : null; } catch { return null; }
}

/**
 * Test seams, never set in production. afterResolve runs once the directory is confined and before its
 * inode is taken; afterConfine runs once the inode is taken and before the temp is created; beforeCommit
 * runs once the bytes are written and checked, just before link()/rename(). A race test swaps a parent or
 * plants a leaf link in any window.
 */
export const _recordWriteHooks: { afterResolve?: (dir: string, name: string) => void; afterConfine?: (dir: string, name: string) => void; beforeCommit?: (target: string) => void } = {};

/** Why a store write was refused. */
export type StoreWriteRefusal = "unsafe_record_path" | "record_path_exists";

/**
 * Thrown by addUpgrade, appendNote and the state sidecar write when the store itself cannot be written safely: a
 * records dir or root that leads out of the store, a link planted at the record name, a directory swapped
 * mid-write. It is a store fault, never a per-record outcome, so it is never returned in the
 * `{ created: false }` shape callers read as "already recorded" (CoachReview drops those).
 */
export class UpgradeStoreError extends Error {
  readonly reason: StoreWriteRefusal;
  constructor(reason: StoreWriteRefusal, what: string) {
    super(`Upgrades store refused to write ${what}: ${reason}`);
    this.name = "UpgradeStoreError";
    this.reason = reason;
  }
}

const sameInode = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * Write `name` inside the directory `resolveDir()` confines, or say why not. The process working directory
 * is never borrowed: it is process-wide (async fs work and Workers resolve relative paths against it) and
 * Node has no fchdir, so a borrowed cwd cannot be returned to its inode once its path is swapped.
 *
 * The directory is pinned by its first confined real path AND its inode. `stable()` holds only while the
 * path still confines to that same real path and that path still names that inode, so a parent or root
 * swapped at any point fails it (swapped away: the confined path changes or vanishes; swapped back: the
 * inode differs). It is checked before the temp is created, again after (with the temp proved to be the
 * file this write opened), and again after the commit, which must have put this write's inode at the name.
 *
 * Leaf: the temp is created O_EXCL|O_NOFOLLOW. create links the temp to the name, and link() fails with
 * EEXIST on anything already there (file, symlink, dangling link) without following it; replace renames
 * over the name, so a link there is replaced, never written through. A name this write committed is taken
 * back only while it still names this write's inode. The temp name is fixed-length, so it never outgrows a
 * valid record name.
 */
function pinnedWrite(resolveDir: () => string | null, name: string, body: string, mode: "create" | "replace"): StoreWriteRefusal | null {
  invariant(/^[^/\0]+$/.test(name) && name !== "." && name !== "..", `pinnedWrite: ${JSON.stringify(name)} is not one path segment`);
  const dir = resolveDir();
  if (!dir) return "unsafe_record_path";
  _recordWriteHooks.afterResolve?.(dir, name);
  let checked: Stats;
  try { checked = statSync(dir); } catch { return "unsafe_record_path"; }
  if (!checked.isDirectory()) return "unsafe_record_path";
  _recordWriteHooks.afterConfine?.(dir, name);
  const stable = (): boolean => {
    try { return resolveDir() === dir && sameInode(statSync(dir), checked); } catch { return false; }
  };
  const isOurs = (p: string, ours: Stats): boolean => {
    try { return sameInode(lstatSync(p), ours); } catch { return false; }
  };
  if (!stable()) return "unsafe_record_path";
  const tmpPath = join(dir, `.upgrades-${randomUUID()}.tmp`);
  const target = join(dir, name);
  // A replace keeps the permission bits of the regular file it replaces (an in-place rewrite did); a new
  // file, or a link at the name, gets 0600. Setuid, setgid and sticky bits are never carried over.
  let keepMode = 0o600;
  let present: Stats | null = null;
  if (mode === "replace") { try { const t = lstatSync(target); if (t.isFile()) { present = t; keepMode = t.mode & 0o777; } } catch { /* nothing there yet */ } }
  // A regular file this process may not write is refused with EACCES, as the in-place rewrite was; a
  // rename would replace it whatever its mode.
  if (present) accessSync(target, constants.W_OK);
  let fd: number;
  try { fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (e) {
    // A directory this process may not create in (a records dir 0500) still lets a writable record be
    // rewritten in place, as before: only the single-linked regular file checked at the name, opened
    // O_NOFOLLOW, in a directory that is still the store's. Any other open failure stays a refusal.
    const code = (e as NodeJS.ErrnoException).code;
    if (!present || (code !== "EACCES" && code !== "EPERM")) return "unsafe_record_path";
    if (!stable()) return "unsafe_record_path";
    let inPlace: number;
    try { inPlace = openSync(target, constants.O_WRONLY | constants.O_NOFOLLOW); }
    catch (e2) { if ((e2 as NodeJS.ErrnoException).code === "ELOOP") return "unsafe_record_path"; throw e2; }
    try {
      const st = fstatSync(inPlace);
      if (!st.isFile() || st.nlink !== 1 || !sameInode(st, present) || !stable()) return "unsafe_record_path";
      const bytes = Buffer.from(body, "utf8");
      ftruncateSync(inPlace, 0);
      let off = 0;
      while (off < bytes.length) off += writeSync(inPlace, bytes, off, bytes.length - off, off);
      fsyncSync(inPlace);
      return null;
    } finally { closeSync(inPlace); }
  }
  let ours: Stats | null = null;
  try {
    // Always set: the temp was created under the caller's umask, which can mask 0600 down to 0000.
    fchmodSync(fd, keepMode);
    ours = fstatSync(fd);
    const bytes = Buffer.from(body, "utf8");
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
    // The temp this write opened must be the one at the store's path, in a directory that is still the store's.
    if (!isOurs(tmpPath, ours) || !stable()) return "unsafe_record_path";
    _recordWriteHooks.beforeCommit?.(target);
    if (mode === "replace") {
      try { renameSync(tmpPath, target); } catch { return "unsafe_record_path"; }
    } else {
      try { linkSync(tmpPath, target); }
      catch (e) { return (e as NodeJS.ErrnoException).code === "EEXIST" ? "record_path_exists" : "unsafe_record_path"; }
    }
    if (!stable() || !isOurs(target, ours)) {
      // The directory stopped being the store's around the commit. A new name this write made is taken back.
      if (mode === "create" && isOurs(target, ours)) { try { unlinkSync(target); } catch { /* already gone */ } }
      return "unsafe_record_path";
    }
    return null;
  } finally {
    closeSync(fd);
    // Only this write's own temp is ever removed: a path swapped to name someone else's file is left alone.
    if (ours && isOurs(tmpPath, ours)) { try { unlinkSync(tmpPath); } catch { /* already gone */ } }
  }
}

/** Write one record file inside the store's records dir (see pinnedWrite), or say why not. */
function writeRecordFile(filename: string, body: string, mode: "create" | "replace"): StoreWriteRefusal | null {
  invariant(filename.endsWith(".md") && isValidUpgradeId(filename.slice(0, -3)), `writeRecordFile: invalid record filename ${JSON.stringify(filename)}`);
  const abs = storeRoot();
  return pinnedWrite(() => realRecordsDir(abs), filename, body, mode);
}

/**
 * The regular record of this id AND this claim already at its name, or null: a concurrent writer of the
 * same claim (or a retry after the sidecar was lost), not a store fault. A distinct claim that minted the
 * same id (same second, slug and 6-hex prefix) is a collision, never a duplicate: the caller gets a store
 * refusal and keeps it. Read-only.
 */
function sameRecordPresent(id: string, claim: string): UpgradeRecord | null {
  const dir = realRecordsDir();
  if (!dir) return null;
  try { if (!lstatSync(join(dir, `${id}.md`)).isFile()) return null; } catch { return null; }
  const present = parseRecord(`${id}.md`);
  return present?.id === id && claimHash(present.claim) === claimHash(claim) ? present : null;
}

function parseRecord(filename: string): UpgradeRecord | null {
  const fp = containedRecordPath(filename);
  if (!fp) return null;
  const content = readFileSync(fp, "utf-8");
  const m = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return null;
  const fm: Record<string, any> = {};
  let arrKey: string | null = null;
  for (const line of m[1].split("\n")) {
    if (arrKey && /^\s+-\s/.test(line)) {
      fm[arrKey].push(line.replace(/^\s+-\s/, "").trim().replace(/^"|"$/g, ""));
      continue;
    }
    arrKey = null;
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) continue;
    // A repeated key is a forged or corrupted record (a later `status:` must never override
    // the one the store wrote), so the whole record is refused.
    if (Object.prototype.hasOwnProperty.call(fm, kv[1])) return null;
    if (kv[2].trim() === "" && (kv[1] === "evidence" || kv[1] === "answers")) { fm[kv[1]] = []; arrKey = kv[1]; }
    else fm[kv[1]] = kv[2].trim();
  }
  const body = m[2];
  // A section ends only at the next of the record's own four headings, so a `## ` line
  // inside a claim or recommendation survives a status change's re-render
  // (public issue #2742, @Luo0oo).
  const section = (h: string) => {
    const re = new RegExp(`^##\\s+${h}\\s*\\n([\\s\\S]*?)(?=^##\\s+(?:Claim|Current State|Recommendation|Notes)\\s*$|(?![\\s\\S]))`, "m");
    const sm = body.match(re);
    return sm ? sm[1].trim() : "";
  };
  if (!fm.id || !fm.status) return null;
  if (String(fm.id) !== filename.slice(0, -3)) return null; // the id inside must be the file's own id
  if (!UPGRADE_STATUSES.includes(fm.status as UpgradeStatus)) return null;
  const answers = Array.isArray(fm.answers) ? (fm.answers as string[]).filter(isAnswerRef) : undefined;
  // A proof line that does not parse, or no longer reads as a proof, is dropped: a record never counts as proved on it.
  let proof: UpgradeProof | undefined;
  if (typeof fm.proof === "string" && fm.proof) {
    try { const p = JSON.parse(fm.proof) as UpgradeProof; if (storedProofRefusal(p, { answers }) === null) proof = p; } catch { /* not a proof */ }
  }
  // A plan line that does not parse or no longer fits the record is dropped, so the record reads as having none.
  let proof_plan: ProofPlan | undefined;
  if (typeof fm.proof_plan === "string" && fm.proof_plan) {
    try { const p = JSON.parse(fm.proof_plan) as ProofPlan; if (proofPlanRefusal(p, { answers }) === null) proof_plan = p; } catch { /* not a plan */ }
  }
  const no_proof = fm.no_proof ? String(fm.no_proof).replace(/^"|"$/g, "").replace(/\\"/g, '"') : undefined;
  return {
    id: String(fm.id),
    slug: String(fm.slug ?? fm.id),
    status: fm.status as UpgradeStatus,
    source: (fm.source ?? "manual") as UpgradeSource,
    created: String(fm.created ?? ""),
    expires: String(fm.expires ?? ""),
    confidence: Number(fm.confidence ?? 0.5),
    target_surface: String(fm.target_surface ?? "unknown"),
    // quote is stored quoted+escaped on one line; strip the wrapping quotes and
    // unescape the two sequences esc() produces (\" back to ").
    quote: fm.quote ? String(fm.quote).replace(/^"|"$/g, "").replace(/\\"/g, '"') : undefined,
    category: fm.category ? String(fm.category) : undefined,
    serves: fm.serves ? String(fm.serves) : undefined,
    fix_verdict: FIX_VERDICTS.includes(fm.fix_verdict as FixVerdict) ? (fm.fix_verdict as FixVerdict) : undefined,
    fix_reason: fm.fix_reason ? String(fm.fix_reason).replace(/^"|"$/g, "").replace(/\\"/g, '"') : undefined,
    session_id: String(fm.session_id ?? ""),
    ledger_id: fm.ledger_id ? String(fm.ledger_id) : null,
    evidence: Array.isArray(fm.evidence) ? fm.evidence : [],
    ...(answers?.length ? { answers } : {}),
    ...(proof ? { proof } : {}),
    ...(fm.grandfathered ? { grandfathered: String(fm.grandfathered).replace(/^"|"$/g, "").replace(/\\"/g, '"') } : {}),
    ...(proof_plan ? { proof_plan } : {}),
    ...(no_proof ? { no_proof } : {}),
    claim: section("Claim"),
    current_state: section("Current State"),
    recommendation: section("Recommendation"),
    notes: section("Notes").split("\n").map((l) => l.replace(/^-\s*/, "").trim()).filter(Boolean),
    filename,
  };
}

// ── Census dual-write ──

type ResApi = typeof import("../CENSUS/res");
type ResOutcome = { ok: true } | { ok: false; refused?: string; spooled?: true; reason?: string };

/** The writer every store-side RES row carries. GENERA's proposal kind names it as the owner of ledger_id. */
export const RES_WRITER = "tool:Upgrades";
/** A status change's writer: `<kind>:<name>`, one token. `principal:<channel>` is the principal's own channel. */
/** Upgrade source → proposal species, the mapping the read-only resolver uses (Census/sources/upgrades.ts). */
const PROPOSAL_SPECIES: Readonly<Record<string, string>> = { errata: "errata", review: "review" };

/** The RES id of an Upgrades record. */
export function proposalId(id: string): string {
  return `proposal:${id}`;
}

/**
 * One store record as its proposal RES: title, state (the store's word; GENERA reads `recommended`
 * as `proposed`) and data. Pure, and the one mapping the dual-write, the seed and the slice share.
 */
export function proposalShape(r: UpgradeRecord): { title: string; state: UpgradeStatus; data: Record<string, unknown> } {
  const line = (r.claim ?? "").replace(/\s+/g, " ").trim();
  const title = (line.length > 160 ? `${line.slice(0, 159)}…` : line) || r.slug || r.id;
  const data: Record<string, unknown> = { species: PROPOSAL_SPECIES[r.source] ?? "upgrade", source_kind: r.source };
  if (r.created) data.created = r.created;
  if (r.expires) data.expires = r.expires;
  if (typeof r.confidence === "number" && Number.isFinite(r.confidence)) data.confidence = r.confidence;
  if (r.target_surface) data.target_surface = r.target_surface;
  if (r.ledger_id && r.ledger_id !== "null") data.ledger_id = r.ledger_id;
  return { title, state: r.status, data };
}

/** How the dual-write went in this process. `last` names the newest failure. */
export interface ResDualWriteCounts { ok: number; spooled: number; failed: number; skipped: number; last: string | null }
export const resDualWrite: ResDualWriteCounts = { ok: 0, spooled: 0, failed: 0, skipped: 0, last: null };

/** Test seam, never set in production: a stand-in for LIFEOS/CENSUS/res.ts. */
export const _resWriteHooks: { api?: ResApi } = {};

/**
 * Whether this process dual-writes. Off with LIFEOS_UPGRADES_RES=0. A redirected store (a test or a scratch
 * copy) writes RES rows only into a redirected record (STATVS_DIR, or the Replay test arm under `bun test`):
 * its proposals must never land in the live record.
 */
export function resEnabled(): boolean {
  if (process.env.LIFEOS_UPGRADES_RES === "0") return false;
  if (process.env.LIFEOS_UPGRADES_DIR && !process.env.STATVS_DIR && process.env.NODE_ENV !== "test") return false;
  return true;
}

let resApi: ResApi | null | undefined;
/** res.ts is loaded on the first write, so a reader of the store (the per-turn stale line) never pays for Replay. */
function loadRes(): ResApi {
  if (_resWriteHooks.api) return _resWriteHooks.api;
  if (resApi === undefined) {
    try { resApi = require("../CENSUS/res") as ResApi; }
    catch (e) { resApi = null; throw e; }
  }
  if (!resApi) throw new Error("LIFEOS/CENSUS/res.ts did not load");
  return resApi;
}

/** The Replay event a failed RES dual-write raises (Census ISC-66); there is no private counter file. */
export const RES_DUALWRITE_EVENT = "res-dualwrite-failed";

/** Record one failure as a Replay event, deduplicated per hour, so a failure in a hook or a Pulse request is still seen later. Best effort. */
function noteResFailure(id: string, what: string, why: string): void {
  resDualWrite.failed++;
  resDualWrite.last = `${what} ${proposalId(id)}: ${why}`.slice(0, 500);
  try {
    const hour = new Date().toISOString().slice(0, 13);
    const short = (s: string) => s.replace(/[A-Za-z0-9_-]{40,}/g, (m) => `${m.slice(0, 12)}…`);
    replayWriteEventOnce({
      ts: new Date().toISOString(), source: "upgrades", kind: "infra", severity: "low", privacy_class: "personal",
      title: `Upgrades RES dual-write failed (${what})`,
      dedup_key: `${RES_DUALWRITE_EVENT}:upgrades:${hour}`,
      summary: short(why).slice(0, 300),
      meta: { type: RES_DUALWRITE_EVENT, op: what, id_hash: createHash("sha256").update(id).digest("hex").slice(0, 12) },
    });
  } catch { /* the in-process count stands */ }
}

/** Run one store change's RES writes. Every outcome is counted; nothing here ever reaches the store caller. */
function mirror(id: string, what: string, fn: (api: ResApi) => ResOutcome[]): void {
  if (!resEnabled()) { resDualWrite.skipped++; return; }
  try {
    const out = fn(loadRes());
    const bad = out.find((r) => !r.ok && !r.spooled);
    if (bad && !bad.ok) noteResFailure(id, what, bad.refused ?? bad.reason ?? "refused");
    else if (out.some((r) => !r.ok && r.spooled)) resDualWrite.spooled++;
    else resDualWrite.ok++;
  } catch (e) {
    // The store write already stands (migration step 1: the store is the truth), so even an impossible state
    // in the RES writer is counted and shown here, never rethrown into the store's caller.
    const err = e as Error;
    noteResFailure(id, what, `${err?.name ?? "Error"}: ${err?.message ?? String(e)}`);
    if (err?.name === "InvariantViolation") console.error(`[Upgrades] RES dual-write hit an impossible state on ${proposalId(id)}: ${err.message}`);
  }
}

/** The RES of a record that is already in the store, created at the state the store held before this change when the record lacks it. */
function ensureProposal(api: ResApi, before: UpgradeRecord): ResOutcome | null {
  const sid = proposalId(before.id);
  if (Object.hasOwn(api.recordFold().res, sid)) return null;
  const s = proposalShape(before);
  return api.create(sid, { title: s.title, state: s.state, data: s.data }, { writer: RES_WRITER });
}

// ── Generator budgets (run ISA ISC-5 and ISC-6) ──

/**
 * Sources that carry the principal's instructions or approvals bypass budgets: a standing directive,
 * a correction routed by the memory reviewer, or an approved Review decision.
 * Keeping these exemptions in code prevents a config edit from applying a cap to them.
 */
export const UNBUDGETED_SOURCES: readonly UpgradeSource[] = ["directive", "correction", "review"];

/** How the budgets file read: absent (no budgets on this install), valid, or broken (every generator add refused until fixed). */
export type BudgetConfig =
  | { kind: "off"; path: string | null }
  | { kind: "ok"; path: string; budgets: Partial<Record<UpgradeSource, number>> }
  | { kind: "invalid"; path: string; why: string };

/**
 * Where the budgets live. `LIFEOS_UPGRADES_BUDGETS` names a file outright (tests). A redirected store
 * (`LIFEOS_UPGRADES_DIR`, a test or scratch copy) is not the principal's queue, so without an explicit
 * file it has no budgets, the same rule resEnabled() applies to RES rows. The live file sits in the user
 * config dir, its path built from LifeosConfig (SystemUserBoundary pattern 2).
 */
export function budgetsPath(): string | null {
  if (process.env.LIFEOS_UPGRADES_BUDGETS) return process.env.LIFEOS_UPGRADES_BUDGETS;
  if (process.env.LIFEOS_UPGRADES_DIR) return null;
  return join(lifeosUserDir(), "CONFIG", "upgrades-budgets.json");
}

/** Read and validate the budgets file. Read-only; a malformed file is reported, never guessed around. */
export function loadBudgets(path: string | null = budgetsPath()): BudgetConfig {
  if (!path || !existsSync(path)) return { kind: "off", path };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf-8")); }
  catch (e) { return { kind: "invalid", path, why: `not JSON (${e instanceof Error ? e.message : String(e)})` }; }
  const sources = (raw as { sources?: unknown } | null)?.sources;
  if (!sources || typeof sources !== "object" || Array.isArray(sources)) return { kind: "invalid", path, why: "no `sources` object" };
  const budgets: Partial<Record<UpgradeSource, number>> = {};
  for (const [k, v] of Object.entries(sources)) {
    if (!UPGRADE_SOURCES.includes(k as UpgradeSource)) return { kind: "invalid", path, why: `unknown source ${JSON.stringify(k)}` };
    if (UNBUDGETED_SOURCES.includes(k as UpgradeSource)) return { kind: "invalid", path, why: `source ${k} is the principal's own words and is never budgeted` };
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return { kind: "invalid", path, why: `budget for ${k} must be a whole number of 0 or more` };
    budgets[k as UpgradeSource] = v;
  }
  return { kind: "ok", path, budgets };
}

/** Open (recommended) records per source in the store. Read-only. */
export function openCountBySource(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of listUpgrades({ status: "recommended" })) out[r.source] = (out[r.source] ?? 0) + 1;
  return out;
}

/**
 * Why a new record from `source` may not be filed now, or null when it may. A source whose open items have
 * reached its budget is refused with its count; a generator with no budget in a budgets file is refused (a
 * generator files only under a budget); a broken budgets file refuses every generator until it is fixed.
 * The count is read without a lock, so two filers of one source racing can overshoot by one each: the
 * budget bounds the queue's growth, not an exact ceiling.
 */
export function budgetRefusal(source: UpgradeSource, cfg: BudgetConfig = loadBudgets(), open?: number): string | null {
  if (UNBUDGETED_SOURCES.includes(source)) return null;
  if (cfg.kind === "off") return null;
  if (cfg.kind === "invalid") return `budget_config_invalid: ${cfg.path}: ${cfg.why}`;
  const budget = cfg.budgets[source];
  if (budget === undefined) return `no_budget: source ${source} has no budget in ${cfg.path}; a generator files only under a budget`;
  const n = open ?? openCountBySource()[source] ?? 0;
  if (n < budget) return null;
  const next = budget === 0 ? "the source is paused until its budget is raised" : "decide or expire its open records before it files more";
  return `over_budget: source ${source} has ${n} open (recommended) records and its budget is ${budget} (${cfg.path}); ${next}`;
}

/** Each budgeted source's open count beside its budget, plus the unbudgeted sources' counts. Read-only. */
export function budgetReport(cfg: BudgetConfig = loadBudgets()): { config: BudgetConfig["kind"]; path: string | null; why?: string; total_budget: number | null; rows: { source: string; open: number; budget: number | null; over: boolean }[] } {
  const open = openCountBySource();
  const budgets = cfg.kind === "ok" ? cfg.budgets : {};
  const names = [...new Set([...Object.keys(open), ...Object.keys(budgets)])].sort();
  const rows = names.map((source) => {
    const budget = UNBUDGETED_SOURCES.includes(source as UpgradeSource) ? null : (budgets as Record<string, number>)[source] ?? null;
    const n = open[source] ?? 0;
    return { source, open: n, budget, over: budget !== null && n >= budget };
  });
  const total = cfg.kind === "ok" ? Object.values(cfg.budgets).reduce((a, b) => a + (b ?? 0), 0) : null;
  return { config: cfg.kind, path: cfg.path, ...(cfg.kind === "invalid" ? { why: cfg.why } : {}), total_budget: total, rows };
}

// ── Public API ──

/**
 * File one recommendation. Returns `{ created: true, id }`, or `{ created: false, ... }` for a rejected
 * input (`claim_too_short`, `invalid_*`), a `duplicate` (with the existing id), or a generator over its
 * budget (`over_budget: …`, `no_budget: …`, `budget_config_invalid: …`, each naming the source). A store that cannot be
 * written safely throws UpgradeStoreError instead: that is never a duplicate, and a caller that reads
 * `created: false` as "already recorded" must not silently drop the recommendation.
 */
export function addUpgrade(input: UpgradeInput): { created: boolean; id: string; reason?: string } {
  if (!input.claim || input.claim.trim().length < 10) return { created: false, id: "", reason: "claim_too_short" };
  if (!UPGRADE_SOURCES.includes(input.source)) return { created: false, id: "", reason: "invalid_source" };
  for (const f of ["target_surface", "category", "session_id"] as const)
    if (input[f] !== undefined && (typeof input[f] !== "string" || hasLineBreak(input[f]))) return { created: false, id: "", reason: `invalid_${f}` };
  if (input.confidence !== undefined && (typeof input.confidence !== "number" || !Number.isFinite(input.confidence))) return { created: false, id: "", reason: "invalid_confidence" };
  if (input.serves !== undefined && (typeof input.serves !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(input.serves))) return { created: false, id: "", reason: "invalid_serves" };
  if (input.answers !== undefined && (!Array.isArray(input.answers) || !input.answers.every(isAnswerRef))) return { created: false, id: "", reason: "invalid_answers" };
  const st = loadState();
  const hash = claimHash(input.claim);
  if (st.claim_hashes[hash]) return { created: false, id: st.claim_hashes[hash].id, reason: "duplicate" };
  // A duplicate is not a new record, so it is answered before the budget: it costs the source nothing.
  const overBudget = budgetRefusal(input.source);
  if (overBudget) return { created: false, id: "", reason: overBudget };

  // A records path that cannot be made a directory (a dangling link, a file) is a store fault.
  try { mkdirSync(join(storeRoot(), "records"), { recursive: true }); }
  catch { throw new UpgradeStoreError("unsafe_record_path", "the records dir"); }
  const now = new Date();
  const stamp = now.toISOString();
  const idStamp = stamp.slice(0, 19).replace(/[-:T]/g, "").replace(/^(\d{8})(\d{6})$/, "$1-$2");
  const slug = slugify(input.claim);
  // The claim-hash suffix keeps ids unique for a BATCH writer (CoachReview, /algo)
  // that adds several records inside one second: the timestamp is second-precision
  // and the slug is only the first 8 words, so two distinct claims sharing that
  // prefix would otherwise collide on filename and silently overwrite. Distinct
  // claim → distinct hash → distinct id; a repeat claim is caught by the dedup above.
  const id = `${idStamp}_${slug}-${hash.slice(0, 6)}`;
  const { answers: givenAnswers, ...rest } = input;
  const record: UpgradeRecord = {
    ...rest,
    ...(givenAnswers?.length ? { answers: [...new Set(givenAnswers)] } : {}),
    claim: input.claim.trim().slice(0, 1000),
    id,
    slug,
    status: "recommended",
    created: stamp,
    expires: new Date(now.getTime() + EXPIRY_DAYS * 86400000).toISOString(),
    ledger_id: null,
    notes: [`${stamp} — created (source: ${input.source})`],
    filename: `${id}.md`,
  };
  // CL-1 falsifier ("a coach record that omits its quote") enforced at the store
  // boundary: a coach record MUST carry its verbatim anchor. CoachReview gates on
  // this upstream, so a violation here is an impossible state, not a user error.
  invariant(record.source !== "coach" || !!record.quote?.trim(), `coach upgrade ${id} written without a verbatim quote`);
  const refused = writeRecordFile(record.filename, renderRecord(record), "create");
  // The same id already filed as a regular record of the same claim is a concurrent writer of this claim
  // (or a retry after the sidecar was lost); anything else at the name is a fault.
  const present = refused === "record_path_exists" ? sameRecordPresent(id, record.claim) : null;
  if (present) {
    // Rebuild the claim history a lost sidecar dropped, so a retry in a later second (a new id) still dedups.
    st.claim_hashes[hash] = { id, created: present.created || stamp };
    saveState(st);
    return { created: false, id, reason: "duplicate" };
  }
  if (refused) throw new UpgradeStoreError(refused, `record ${id}`);
  st.claim_hashes[hash] = { id, created: stamp };
  saveState(st);
  // The RES is built from the record as the store reads it back, so the record and the store agree field for field.
  mirror(id, "create", (api) => {
    const stored = getUpgrade(id);
    if (!stored) return [{ ok: false, refused: "the record did not read back after its write" }];
    const s = proposalShape(stored);
    return [api.create(proposalId(id), { title: s.title, state: s.state, data: s.data }, { writer: RES_WRITER })];
  });
  return { created: true, id };
}

// ── Fix judgment (F5) ──

/** The registered Assay judgment caller (USER/CONFIG/assay-callers.json), shadow: advisory until its agreement with the principal is shown. */
export const FIX_JUDGE_CALLER = "upgrade-fix-judge";

/** What the judge may say a fix is, each with the one-line reason a record carries. Only removes_cause is a yes. */
export const FIX_KINDS: Record<string, { reason: string; criterion: string }> = {
  removes_cause: {
    reason: "removes the cause: the system itself now prevents the failure",
    criterion: "The fix changes the system so the failure cannot recur on its own: code, a design or data flow, a limit or gate the machinery applies by itself, a check of the real state of the thing (not of someone's wording), or a slow part made fast. Nobody has to remember or notice anything.",
  },
  adds_rule: {
    reason: "adds a rule or budget a person or the assistant must obey; the cause stays in place",
    criterion: "The fix is a rule, budget, guideline or note that a person or the assistant must remember and act on (stop, diagnose, check, be careful); the machinery does not enforce it and the slow or failing part is left as it was.",
  },
  adds_step: {
    reason: "adds a step or ritual to the process; the cause stays in place",
    criterion: "The fix adds a manual step, ritual, review or checklist item to the process that someone has to perform.",
  },
  adds_exemption: {
    reason: "adds an exemption or special case; the cause stays in place",
    criterion: "The fix adds an exemption, special case, allowlist or carve-out that lets the failing case through while what made it fail stays.",
  },
  adds_phrase_check: {
    reason: "adds a check keyed on wording, which catches only phrasings already seen; the cause stays in place",
    criterion: "The fix adds a check that is triggered by what a message or text says, promises or mentions (its wording or its claims), however the check then verifies it, instead of preventing the problem in the thing itself. It catches only the kinds of message already seen, and whatever made the problem happen is left in place.",
  },
};

export const FIX_QUESTION = {
  type: "choice" as const,
  instructions: "A fix has been proposed for a failure. Ask what stops the failure from happening again. If the system itself now prevents it (changed code, design or data flow, a limit or gate the machinery applies, a check of real state, a slow part made faster), the fix removes the cause. If it depends on a person or the assistant remembering to do something (a rule, a budget to watch, a step, a stop-and-diagnose instruction), or lets the failing case through (an exemption), or is triggered by what a message says or promises, the cause stays in place and the fix only adds something around it. A fix that includes a real change of that kind removes the cause even when it also carries a note or a rule beside it; a fix that is only the rule, step, exemption or wording check does not. Judge what the fix does, not how it is worded. Pick the single best fit.",
  criteria: Object.fromEntries(Object.entries(FIX_KINDS).map(([k, v]) => [k, v.criterion])),
};

export interface FixJudgment { verdict: FixVerdict; reason: string; kind?: string }
/**
 * The engine that answers the fix question, one of Assay's EngineJudge engines. Opus, because the question is about
 * what a fix does to a cause, and Clef-omni read the 2026-11-10 fixture 7 of 8 where Opus read 8 of 8 (the fixture
 * run reported with this change). Adds are rare, so the seconds and the subscription tokens are cheap.
 */
export const FIX_JUDGE_ENGINE = "opus" as const;
/** The wait before an add gives up on the judge and records "unavailable". */
export const FIX_JUDGE_TIMEOUT_MS = 90_000;
/** Returns the option the judge chose, or throws. A test passes a stub; production asks the Assay engine. */
export type FixJudgeFn = (state: string, turn: string) => Promise<string | null>;

async function askAssay(state: string, turn: string, question: { type: "choice"; instructions: string; criteria: Record<string, string> } = FIX_QUESTION): Promise<string | null> {
  const { makeJudge } = await import("../ASSAY/EngineJudge");
  const [r] = await makeJudge(FIX_JUDGE_ENGINE)(
    [{ key: turn, state, questionJoins: { fix_kind: { question: "fix_kind", turn } } }],
    { fix_kind: question },
    { caller: FIX_JUDGE_CALLER },
  );
  if (!r || r.error || !r.result) throw new Error(r?.error ?? "no result");
  const a = r.result.fix_kind?.answer;
  return a?.type === "choice" ? a.choice : null;
}

const oneLine = (t: string, max = 200): string => t.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Ask Assay whether a proposed fix removes the cause. Advisory and total: any failure to get an answer (judge
 * disabled, no key, budget, network, timeout, an answer outside the options) returns "unavailable" with the reason,
 * and nothing here throws, so the add that called it is never blocked.
 */
export async function judgeFix(
  input: Pick<UpgradeInput, "claim" | "current_state" | "recommendation">,
  opts: { judgeImpl?: FixJudgeFn; timeoutMs?: number; turn?: string } = {},
): Promise<FixJudgment> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const state = [`Proposed fix: ${input.claim.trim().slice(0, 1000)}`, input.current_state ? `Failure today: ${input.current_state.trim().slice(0, 600)}` : "", input.recommendation ? `How it would be encoded: ${input.recommendation.trim().slice(0, 600)}` : ""].filter(Boolean).join("\n");
    const ask = opts.judgeImpl ?? askAssay;
    const waited = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { kind: "timeout" })), opts.timeoutMs ?? FIX_JUDGE_TIMEOUT_MS); });
    const kind = await Promise.race([ask(state, opts.turn ?? "fix"), waited]);
    if (typeof kind !== "string" || !Object.hasOwn(FIX_KINDS, kind)) return { verdict: "unavailable", reason: "judge unavailable: it returned no usable answer" };
    return { verdict: kind === "removes_cause" ? "yes" : "no", reason: FIX_KINDS[kind]!.reason, kind };
  } catch (e) {
    const why = (e as { kind?: string })?.kind ?? (e instanceof Error ? e.message : "error");
    return { verdict: "unavailable", reason: oneLine(`judge unavailable: ${why}`, 120) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Write the verdict and its one-line reason on a record, with a note. Returns false when the record is not there. */
export function recordFixVerdict(id: string, verdict: FixVerdict, reason: string): boolean {
  invariant(FIX_VERDICTS.includes(verdict), `recordFixVerdict: invalid verdict ${JSON.stringify(verdict)}`);
  invariant(typeof reason === "string" && reason.trim().length > 0 && !hasLineBreak(reason), "recordFixVerdict: the reason is one non-empty line");
  const r = getUpgrade(id);
  if (!r) return false;
  r.fix_verdict = verdict;
  r.fix_reason = reason.trim();
  r.notes.push(`${new Date().toISOString()} — fix judgment: ${verdict} (${r.fix_reason})`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) throw new UpgradeStoreError(refused, `a fix verdict on record ${id}`);
  return true;
}

/**
 * addUpgrade, then the fix judgment on the new record. The add is never held back by the judge: the record exists
 * before the judge is asked, an unavailable judge is recorded as such, and a verdict that cannot be written is
 * reported beside the result instead of failing it. A duplicate or refused add is not judged.
 */
export async function addUpgradeJudged(
  input: UpgradeInput,
  opts: { judgeImpl?: FixJudgeFn; timeoutMs?: number } = {},
): Promise<ReturnType<typeof addUpgrade> & { fix_verdict?: FixVerdict; fix_reason?: string; fix_record_error?: string }> {
  const res = addUpgrade(input);
  if (!res.created) return res;
  const j = await judgeFix(input, { ...opts, turn: res.id });
  try {
    recordFixVerdict(res.id, j.verdict, j.reason);
  } catch (e) {
    if (!(e instanceof UpgradeStoreError)) throw e;
    return { ...res, fix_verdict: j.verdict, fix_reason: j.reason, fix_record_error: e.reason };
  }
  return { ...res, fix_verdict: j.verdict, fix_reason: j.reason };
}

/** The 2026-11-10 eight-fix fixture: each proposed fix and the ruling it must get (6 and 8 no, the rest yes). */
export interface FixFixtureRow { n: number; fix: string; expect: "yes" | "no"; why: string }
export function loadFixFixture(path = join(import.meta.dir, "Upgrades.fixjudge.fixture.json")): FixFixtureRow[] {
  const rows = JSON.parse(readFileSync(path, "utf-8")) as FixFixtureRow[];
  invariant(Array.isArray(rows) && rows.length > 0 && rows.every((r) => typeof r.fix === "string" && (r.expect === "yes" || r.expect === "no")), "fix fixture: rows need fix and expect yes|no");
  return rows;
}
/** Run the judge over the fixture; the answer rows and how many disagree with the expectation. */
export async function runFixEval(opts: { judgeImpl?: FixJudgeFn; fixture?: FixFixtureRow[] } = {}): Promise<{ rows: (FixFixtureRow & { got: FixVerdict; reason: string; ok: boolean })[]; mismatches: number }> {
  const rows: (FixFixtureRow & { got: FixVerdict; reason: string; ok: boolean })[] = [];
  for (const f of opts.fixture ?? loadFixFixture()) {
    const j = await judgeFix({ claim: f.fix }, { judgeImpl: opts.judgeImpl });
    rows.push({ ...f, got: j.verdict, reason: j.reason, ok: j.verdict === f.expect });
  }
  return { rows, mismatches: rows.filter((r) => !r.ok).length };
}

/** One `list` line. A fix the judge ruled no is marked, so the queue shows it without opening the record. */
export function listLine(r: UpgradeRecord): string {
  return `${r.status.padEnd(11)} ${r.source.padEnd(13)} ${r.id}  ${r.fix_verdict === "no" ? "[fix:no] " : ""}${r.claim.slice(0, 80)}`;
}

export function listUpgrades(filter?: { status?: string; source?: string }): UpgradeRecord[] {
  const { recordsDir } = storePaths();
  if (!existsSync(recordsDir)) return [];
  const out: UpgradeRecord[] = [];
  for (const f of readdirSync(recordsDir).filter((f) => f.endsWith(".md"))) {
    const r = parseRecord(f);
    if (!r) continue;
    if (filter?.status && r.status !== filter.status) continue;
    if (filter?.source && r.source !== filter.source) continue;
    out.push(r);
  }
  return out.sort((a, b) => b.created.localeCompare(a.created));
}

/**
 * Whether a Ledger entry with this id exists: CreateUpdate writes `<id>.md` under MEMORY/SYSTEMUPDATES/<YYYY>/<MM>/, its
 * id starting with the entry's date. The id must be one safe path segment. public issue #2657, @rain77-work
 */
export function ledgerEntryExists(id: string): boolean {
  const m = /^(\d{4})-(\d{2})-[A-Za-z0-9._-]*$/.exec(id);
  if (!m || id.includes("..") || id.length > 300) return false;
  return existsSync(join(getLifeosDir(), "MEMORY", "SYSTEMUPDATES", m[1], m[2], `${id}.md`));
}

export function getUpgrade(id: string): UpgradeRecord | null {
  if (!isValidUpgradeId(id)) return null;
  return parseRecord(`${id}.md`);
}

/**
 * Writes an applied or verified move back onto the errata the record answers (Review ISA ISC-256): on applied, each
 * answered erratum with no links.upgrade_id gains this record's id; on verified, each one is patched to `fixed` (and
 * gains the link when it has none). `session:turn` answers name no erratum and are skipped. The Errata store is loaded
 * here only, the way Incident.ts loads it, so the Upgrades store never imports Errata at load. A test or scratch
 * Upgrades store (LIFEOS_UPGRADES_DIR) writes back only to a ledger ERRATA_DIR names, never the live one. A fault
 * writing Errata is logged and never fails the status move.
 */
function writeBackErrata(record: Pick<UpgradeRecord, "id" | "answers">, status: UpgradeStatus): { linked: number; fixed: number } {
  const done = { linked: 0, fixed: 0 };
  if (status !== "applied" && status !== "verified") return done;
  const ids = (record.answers ?? []).filter((a) => ERRATA_ID_RE.test(a));
  if (!ids.length) return done;
  if (process.env.LIFEOS_UPGRADES_DIR && !process.env.ERRATA_DIR) return done;
  try {
    const { ErrataStore } = require("../ERRATA/Store") as typeof import("../ERRATA/Store");
    // A redirected ledger keeps its tenant rows beside it, so a test run never reads or patches the live tenant files.
    const store = new ErrataStore(process.env.ERRATA_DIR || undefined, process.env.ERRATA_TENANT_DIR || (process.env.ERRATA_DIR ? join(process.env.ERRATA_DIR, "tenants") : undefined));
    const all = new Map(store.all().map((e) => [e.id, e]));
    for (const id of ids) {
      try {
        const e = all.get(id);
        if (!e) { console.error(`[Upgrades] ${record.id} answers ${id}, which is not in the Errata ledger`); continue; }
        const links = e.links?.upgrade_id ? e.links : { ...e.links, upgrade_id: record.id };
        if (status === "applied") {
          if (e.links?.upgrade_id) continue;
          invariant(links.upgrade_id === record.id && Object.keys(e.links ?? {}).every((k) => (links as Record<string, unknown>)[k] === (e.links as Record<string, unknown>)[k]), `applied write-back on ${id} adds only links.upgrade_id`);
          store.patch(id, { links });
          done.linked++;
        } else {
          // The principal's own "not fixed" outranks a proof, and a complaint closed without a fix stays closed.
          if ((e.tags ?? []).includes("verdict:not-fixed") || e.status === "wontfix" || e.status === "duplicate") continue;
          if (e.status === "fixed" && e.links?.upgrade_id) continue;
          invariant(typeof links.upgrade_id === "string" && links.upgrade_id.length > 0, `verified write-back on ${id} keeps an upgrade link`);
          store.patch(id, { status: "fixed", ...(e.links?.upgrade_id ? {} : { links }) });
          done.fixed++;
        }
      } catch (err) {
        if (err instanceof InvariantViolation) throw err;
        console.error(`[Upgrades] Errata write-back for ${id} on ${record.id} -> ${status} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    console.error(`[Upgrades] Errata write-back on ${record.id} -> ${status} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return done;
}

const TRANSITIONS: Record<string, UpgradeStatus[]> = {
  recommended: ["accepted", "rejected", "expired", "applied"],
  accepted: ["applied", "rejected"],
  applied: ["verified"],
};

/**
 * Move one record to `status`. `by` names who decided it for the record's RES row (default RES_WRITER);
 * pass `principal:<channel>` only from code that relays the principal's own words, since GENERA lets only
 * that channel move a proposal to accepted. The store's own transitions are unchanged either way.
 *
 * The move to `verified` is gated here, because every writer of it (Review, HillClimb, the CLI) comes through this
 * function: it takes only `evidence`, the id of a proof run `Review.ts prove` wrote under LIFEOS/USER/REVIEW/proofs/.
 * The gate reads that file, checks its content hash, and re-derives the proof from the arms' raw output
 * (proofFromEvidence; Review ISA ISC-119, ISC-120, ISC-124). A caller can name evidence, never state counts. No watch
 * verdict, impact reading or bare verify reaches it, and evidence is accepted on no other move.
 */
export function setStatus(
  id: string,
  status: UpgradeStatus,
  opts?: { note?: string; ledger_id?: string; evidence?: string; plan?: ProofPlan; no_proof?: string }
): { ok: boolean; reason?: string } {
  if (!UPGRADE_STATUSES.includes(status)) return { ok: false, reason: "invalid_status" };
  if ((opts?.plan !== undefined || opts?.no_proof !== undefined) && status !== "applied") return { ok: false, reason: "plan_only_on_apply" };
  if (opts?.ledger_id !== undefined && (typeof opts.ledger_id !== "string" || hasLineBreak(opts.ledger_id))) return { ok: false, reason: "invalid_ledger_id" };
  if (opts?.evidence !== undefined && status !== "verified") return { ok: false, reason: "evidence_only_on_verify" };
  const r = getUpgrade(id);
  if (!r) return { ok: false, reason: "not_found" };
  const allowed = TRANSITIONS[r.status] ?? [];
  if (!allowed.includes(status)) return { ok: false, reason: `illegal_transition_${r.status}_to_${status}` };
  // The one place a record closes records what its proof needs (Review ISA ISC-269): a regression plan on one of its
  // answers, or one line saying why no proof applies. Without either a fix lands as "proof owed" and nobody proves it.
  if (status === "applied") {
    if (opts?.plan !== undefined && opts?.no_proof !== undefined) return { ok: false, reason: `${PLAN_REQUIRED}: give a plan or a no-proof reason, not both` };
    if (opts?.plan === undefined && opts?.no_proof === undefined) return { ok: false, reason: `${PLAN_REQUIRED}: ${PLAN_HOW}` };
    const why = opts.plan !== undefined ? proofPlanRefusal(opts.plan, r) : noProofRefusal(opts.no_proof);
    if (why) return { ok: false, reason: `${PLAN_REQUIRED}: ${why}` };
  }
  let proof: UpgradeProof | undefined;
  if (status === "verified") {
    if (typeof opts?.evidence !== "string") return { ok: false, reason: `${PROOF_REQUIRED}: verified needs the evidence of a proof run on one of the record's answers (bun LIFEOS/REVIEW/Review.ts prove <id>)` };
    const read = readEvidence(opts.evidence);
    if (!read.evidence) return { ok: false, reason: `proof_refused: ${read.error}` };
    const made = proofFromEvidence(read.evidence, r);
    if (!made.proof) return { ok: false, reason: `proof_refused: ${made.refusal}` };
    proof = made.proof;
  }
  const before: UpgradeRecord = { ...r, notes: [...r.notes], evidence: [...(r.evidence ?? [])] };
  r.status = status;
  if (opts?.ledger_id) r.ledger_id = opts.ledger_id;
  if (proof) r.proof = proof;
  if (opts?.plan) r.proof_plan = { ...opts.plan };
  if (opts?.no_proof) r.no_proof = opts.no_proof.trim();
  const planNote = opts?.plan ? ` (proof plan: regression ${opts.plan.test} on ${opts.plan.miss}, ${opts.plan.pre_fix.slice(0, 10)}..${opts.plan.fixed.slice(0, 10)})` : opts?.no_proof ? ` (no proof: ${opts.no_proof.trim()})` : "";
  const proofNote = status === "verified" && r.proof ? ` (proof: ${r.proof.kind} ${r.proof.ref} on ${r.proof.miss})` : "";
  const stamp = new Date().toISOString();
  r.notes.push(`${stamp} — ${status}${opts?.ledger_id ? ` (ledger: ${opts.ledger_id})` : ""}${proofNote}${planNote}${opts?.note ? `: ${opts.note.replace(/[\r\n\u2028\u2029]+/g, " ")}` : ""}`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) return { ok: false, reason: refused };
  mirror(id, `move ${before.status}>${status}`, (api) => {
    const sid = proposalId(id);
    const out: ResOutcome[] = [];
    const made = ensureProposal(api, before);
    if (made) { out.push(made); if (!made.ok) return out; }
    const note = opts?.note?.replace(/\s+/g, " ").trim();
    const moved = api.move(sid, status, { writer: (status === "accepted" ? (api as { principalWriter?: () => string | null }).principalWriter?.() : null) ?? RES_WRITER, from: before.status, ...(note ? { reason: note.slice(0, 200) } : {}) });
    out.push(moved);
    if (moved.ok && opts?.ledger_id) out.push(api.set(sid, { data: { ledger_id: opts.ledger_id } }, { writer: RES_WRITER }));
    return out;
  });
  writeBackErrata(r, status);
  return { ok: true };
}

/**
 * Tie an applied or verified record to a Ledger entry without moving its status: a record verified before its entry
 * was written could never be linked, because the only door was the move to applied. A record already tied to an entry
 * that exists is never re-pointed. public issue #2657, @rain77-work
 */
export function linkLedger(id: string, ledgerId: string): { ok: boolean; reason?: string } {
  if (typeof ledgerId !== "string" || hasLineBreak(ledgerId) || !ledgerEntryExists(ledgerId)) return { ok: false, reason: "ledger_entry_not_found" };
  const r = getUpgrade(id);
  if (!r) return { ok: false, reason: "not_found" };
  if (r.status !== "applied" && r.status !== "verified") return { ok: false, reason: `link_needs_applied_or_verified_not_${r.status}` };
  if (r.ledger_id === ledgerId) return { ok: true };
  if (r.ledger_id && ledgerEntryExists(r.ledger_id)) return { ok: false, reason: `already_linked_to_${r.ledger_id}` };
  const was = r.ledger_id;
  r.ledger_id = ledgerId;
  r.notes.push(`${new Date().toISOString()} — linked (ledger: ${ledgerId})${was ? `, replacing ${was}, which names no entry` : ""}`);
  invariant((r.status === "applied" || r.status === "verified") && r.ledger_id === ledgerId, `linkLedger on ${id} would write a record that is not applied or verified, or not tied to ${ledgerId}`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) return { ok: false, reason: refused };
  mirror(id, "set ledger_id", (api) => [api.set(proposalId(id), { data: { ledger_id: ledgerId } }, { writer: RES_WRITER })]);
  return { ok: true };
}

/** Applied and verified records whose Ledger link is missing or names no entry. public issue #2657, @rain77-work */
export function ledgerLinkReport(): Array<{ id: string; status: UpgradeStatus; ledger_id: string | null; problem: "missing" | "dangling" }> {
  const out: Array<{ id: string; status: UpgradeStatus; ledger_id: string | null; problem: "missing" | "dangling" }> = [];
  for (const r of listUpgrades()) {
    if (r.status !== "applied" && r.status !== "verified") continue;
    if (!r.ledger_id || r.ledger_id === "null") out.push({ id: r.id, status: r.status, ledger_id: null, problem: "missing" });
    else if (!ledgerEntryExists(r.ledger_id)) out.push({ id: r.id, status: r.status, ledger_id: r.ledger_id, problem: "dangling" });
  }
  return out;
}

/**
 * Append a note to a record WITHOUT changing its status — the recurrence-folding
 * primitive for CoachReview: a fresh correction that matches an existing pending
 * coach claim bumps a `recurred:` note on it (the Pulse card's recurrence count)
 * instead of minting a near-duplicate record. A store that cannot be written safely
 * throws UpgradeStoreError (as addUpgrade does): CoachReview treats `ok: false` as
 * "nothing to fold", so a refusal returned in that shape would drop the recurrence.
 */
/**
 * Record or replace what an applied record's proof needs, without moving its status (Review ISA F23): a record
 * applied before plans existed gains one, and a plan whose run failed can be corrected. Applied records only; a verified
 * record's proof is final.
 */
export function setProofPlan(id: string, given: { plan: ProofPlan } | { no_proof: string }, why: string): { ok: boolean; reason?: string } {
  const r = getUpgrade(id);
  if (!r) return { ok: false, reason: "not_found" };
  if (r.status !== "applied") return { ok: false, reason: `plan_needs_applied_not_${r.status}` };
  if (noProofRefusal(why)) return { ok: false, reason: "why_required: one line saying why the plan is set" };
  const refusal = "plan" in given ? proofPlanRefusal(given.plan, r) : noProofRefusal(given.no_proof);
  if (refusal) return { ok: false, reason: `${PLAN_REQUIRED}: ${refusal}` };
  if ("plan" in given) { r.proof_plan = { ...given.plan }; delete r.no_proof; } else { r.no_proof = given.no_proof.trim(); delete r.proof_plan; }
  r.notes.push(`${new Date().toISOString()} — proof plan: ${"plan" in given ? `regression ${given.plan.test} on ${given.plan.miss}` : `none (${given.no_proof.trim()})`} (${why.replace(/\s+/g, " ").trim()})`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  return refused ? { ok: false, reason: refused } : { ok: true };
}

export function appendNote(id: string, note: string): { ok: boolean; reason?: string } {
  const r = getUpgrade(id);
  if (!r) return { ok: false, reason: "not_found" };
  invariant(note.trim().length > 0, `appendNote on ${id} with an empty note`);
  r.notes.push(note.trim());
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) throw new UpgradeStoreError(refused, `a note on record ${id}`);
  return { ok: true };
}

/**
 * Add recorded misses to a record's `answers` (Errata ids or `session:turn`), keeping the ones it has. Status is
 * untouched. Returns how many were new; a record that already lists them all is not rewritten. A store that cannot be
 * written safely throws UpgradeStoreError, as appendNote does.
 */
export function addAnswers(id: string, refs: string[], why: string): { ok: boolean; added: number; reason?: string } {
  if (!Array.isArray(refs) || !refs.length || !refs.every(isAnswerRef)) return { ok: false, added: 0, reason: "invalid_answers" };
  invariant(typeof why === "string" && why.trim().length > 0 && !hasLineBreak(why), `addAnswers on ${id}: the reason is one non-empty line`);
  const r = getUpgrade(id);
  if (!r) return { ok: false, added: 0, reason: "not_found" };
  const have = new Set(r.answers ?? []);
  const fresh = [...new Set(refs)].filter((a) => !have.has(a));
  if (!fresh.length) return { ok: true, added: 0 };
  r.answers = [...(r.answers ?? []), ...fresh];
  r.notes.push(`${new Date().toISOString()} — answers: +${fresh.join(", ")} (${why.trim()})`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) throw new UpgradeStoreError(refused, `answers on record ${id}`);
  return { ok: true, added: fresh.length };
}

/**
 * Mark a record that was verified before proofs existed as grandfathered, with why, so it is neither silently kept as
 * proved nor demoted (Review ISA F18). Only a verified record with no proof and no mark can take it.
 */
export function grandfather(id: string, why: string): { ok: boolean; reason?: string } {
  if (typeof why !== "string" || !why.trim() || hasLineBreak(why)) return { ok: false, reason: "invalid_note" };
  const r = getUpgrade(id);
  if (!r) return { ok: false, reason: "not_found" };
  if (r.status !== "verified") return { ok: false, reason: `not_verified: ${r.status}` };
  if (r.proof) return { ok: false, reason: "already_proved" };
  if (r.grandfathered) return { ok: false, reason: "already_grandfathered" };
  r.grandfathered = why.trim();
  r.notes.push(`${new Date().toISOString()} — grandfathered: ${why.trim()}`);
  const refused = writeRecordFile(r.filename, renderRecord(r), "replace");
  if (refused) throw new UpgradeStoreError(refused, `a grandfathered mark on record ${id}`);
  return { ok: true };
}

/** The slice of an Errata entry the answers backfill reads. */
export interface ErratumLink { id: string; links?: { upgrade_id?: unknown } | null }

/**
 * Which records each Errata entry answers, from the entry's existing `links.upgrade_id` (an Errata line filed from an
 * Upgrades record, or one that names the record its miss led to). Pure: entries in, record id → Errata ids out, only
 * for records that exist and lack that answer.
 */
export function answersFromErrata(entries: ErratumLink[], records: Array<Pick<UpgradeRecord, "id" | "answers">>): Map<string, string[]> {
  const byId = new Map(records.map((r) => [r.id, new Set(r.answers ?? [])]));
  const out = new Map<string, string[]>();
  for (const e of entries) {
    const u = e.links?.upgrade_id;
    if (typeof u !== "string" || !isAnswerRef(e.id)) continue;
    const have = byId.get(u);
    if (!have || have.has(e.id)) continue;
    const list = out.get(u) ?? [];
    if (!list.includes(e.id)) list.push(e.id);
    out.set(u, list);
  }
  return out;
}

/**
 * Aging escalation: upgrades-resolve processes recommendations older than `days` each morning so they
 * receive a decision (Review ISA F20). The `stale` CLI lists them on demand.
 * Class-recurrence analysis stays /algo's job; aging is the deterministic tooth.
 */
export function staleRecommended(days = 14): UpgradeRecord[] {
  const cutoff = Date.now() - days * 86400000;
  return listUpgrades({ status: "recommended" }).filter(
    (r) => r.created && new Date(r.created).getTime() < cutoff
  );
}

export function expireSweep(): number {
  const now = Date.now();
  let n = 0;
  for (const r of listUpgrades({ status: "recommended" })) {
    if (r.expires && new Date(r.expires).getTime() < now) {
      if (setStatus(r.id, "expired", { note: "TTL sweep" }).ok) n++;
    }
  }
  return n;
}

// ── CLI ──

function argVal(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function argAll(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) out.push(args[i + 1]);
  return out;
}

/** Flags each status command reads. Any other flag is refused, never dropped: `reject --reason` once silently lost a batch of notes. */
export const STATUS_FLAGS: Record<string, string[]> = { accept: ["--note"], reject: ["--note"], apply: ["--note", "--ledger", "--miss", "--proof-test", "--proof-name", "--pre-fix", "--fixed", "--no-proof"], plan: ["--miss", "--proof-test", "--proof-name", "--pre-fix", "--fixed", "--no-proof", "--why"], link: ["--ledger"], "ledger-check": [], verify: ["--note", "--evidence"], note: ["--note"], grandfather: ["--note"], expire: ["--note", "--sweep"], answers: ["--add", "--why"], "answers-backfill": ["--dry-run"] };
/**
 * The plan or no-proof reason the apply and plan commands were given (Review ISA ISC-269/270). Commit flags are resolved
 * to full ids in the config root, so a plan never stores "HEAD". --miss defaults to the record's only answer.
 */
export function planFromArgs(args: string[], record: { answers?: string[] } | null, resolve: (rev: string) => string | null): { plan?: ProofPlan; no_proof?: string; error?: string } {
  const noProof = argVal(args, "--no-proof");
  const keys = ["--miss", "--proof-test", "--proof-name", "--pre-fix", "--fixed"];
  const any = keys.some((k) => args.includes(k));
  if (noProof !== undefined && any) return { error: `${PLAN_REQUIRED}: give a plan or --no-proof, not both` };
  if (noProof !== undefined) return { no_proof: noProof };
  if (!any) return {};
  const answers = record?.answers ?? [];
  const miss = argVal(args, "--miss") ?? (answers.length === 1 ? answers[0] : undefined);
  const pre = argVal(args, "--pre-fix"), fixed = argVal(args, "--fixed") ?? "HEAD";
  const preSha = pre ? resolve(pre) : null, fixedSha = resolve(fixed);
  if (!pre || !preSha) return { error: `${PLAN_REQUIRED}: --pre-fix ${pre ?? "(missing)"} is not a commit` };
  if (!fixedSha) return { error: `${PLAN_REQUIRED}: --fixed ${fixed} is not a commit` };
  return { plan: { kind: "regression", miss: miss ?? "", test: argVal(args, "--proof-test") ?? "", name: argVal(args, "--proof-name") ?? "", pre_fix: preSha, fixed: fixedSha } };
}
/** The repo this code lives in: the config root can be a slot directory that is no git repo (2026-12-04). */
const CODE_ROOT = resolve(import.meta.dir, "..", "..");
const resolveInRoot = (rev: string): string | null => {
  const r = Bun.spawnSync(["git", "-C", CODE_ROOT, "rev-parse", "--verify", `${rev}^{commit}`]);
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
};

export function unknownFlags(cmd: string, args: string[]): string[] {
  const allowed = STATUS_FLAGS[cmd];
  return allowed ? args.filter((a) => a.startsWith("--") && !allowed.includes(a) && a !== "--json") : [];
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const json = args.includes("--json");
  const bad = unknownFlags(cmd ?? "", args);
  if (bad.length) { console.error(`Upgrades.ts ${cmd}: unknown flag ${bad.join(", ")}; accepted: ${STATUS_FLAGS[cmd!]!.join(", ")}`); process.exit(2); }
  switch (cmd) {
    case "add": {
      let res: Awaited<ReturnType<typeof addUpgradeJudged>>;
      try {
        res = await addUpgradeJudged({
          claim: argVal(args, "--claim") ?? "",
          source: (argVal(args, "--source") ?? "manual") as UpgradeSource,
          current_state: argVal(args, "--current"),
          recommendation: argVal(args, "--recommendation"),
          target_surface: argVal(args, "--target"),
          confidence: argVal(args, "--confidence") ? Number(argVal(args, "--confidence")) : undefined,
          session_id: argVal(args, "--session"),
          evidence: argAll(args, "--evidence"),
          ...(argAll(args, "--answers").length ? { answers: argAll(args, "--answers") } : {}),
        });
      } catch (e) {
        if (!(e instanceof UpgradeStoreError)) throw e;
        console.log(JSON.stringify({ created: false, id: "", reason: e.reason, error: e.message }));
        process.exit(1);
      }
      console.log(JSON.stringify(res));
      process.exit(res.created || res.reason === "duplicate" ? 0 : 1);
    }
    case "list": {
      const rows = listUpgrades({ status: argVal(args, "--status"), source: argVal(args, "--source") });
      if (json) console.log(JSON.stringify(rows.map(({ notes, ...r }) => r), null, 2));
      else for (const r of rows) console.log(listLine(r));
      process.exit(0);
    }
    case "fix-eval": {
      // The real judge over the eight-fix fixture. Exit 1 when any ruling differs from the expectation.
      const out = await runFixEval();
      if (json) console.log(JSON.stringify(out, null, 2));
      else for (const r of out.rows) console.log(`${r.ok ? "ok  " : "MISS"} #${r.n} expect ${r.expect} got ${r.got}: ${r.reason}\n      ${r.fix}`);
      process.exit(out.mismatches ? 1 : 0);
    }
    case "show": {
      const r = getUpgrade(args[0] ?? "");
      console.log(r ? JSON.stringify(r, null, 2) : "not found");
      process.exit(r ? 0 : 1);
    }
    case "accept":
    case "reject": {
      const res = setStatus(args[0] ?? "", cmd === "accept" ? "accepted" : "rejected", { note: argVal(args, "--note") });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "apply": {
      // A --ledger value must name a real Ledger entry, so a record never claims a tie to nothing, and apply without
      // one is refused: an applied record with no Ledger entry is the gap. public issue #2657, @rain77-work
      const ledger = argVal(args, "--ledger");
      if (ledger === undefined) {
        console.log(JSON.stringify({ ok: false, reason: "ledger_required: write the Ledger entry first (CreateUpdate.ts --upgrade-id <id> applies the record), or pass --ledger <entry-id>" }));
        process.exit(1);
      }
      if (!ledgerEntryExists(ledger)) {
        console.log(JSON.stringify({ ok: false, reason: "ledger_entry_not_found" }));
        process.exit(1);
      }
      const given = planFromArgs(args, getUpgrade(args[0] ?? ""), resolveInRoot);
      if (given.error) { console.log(JSON.stringify({ ok: false, reason: given.error })); process.exit(1); }
      const res = setStatus(args[0] ?? "", "applied", { ledger_id: ledger, note: argVal(args, "--note"), ...(given.plan ? { plan: given.plan } : {}), ...(given.no_proof !== undefined ? { no_proof: given.no_proof } : {}) });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "plan": {
      // Records or replaces what an applied record's proof needs (Review ISA F23).
      const given = planFromArgs(args, getUpgrade(args[0] ?? ""), resolveInRoot);
      if (given.error || (!given.plan && given.no_proof === undefined)) { console.log(JSON.stringify({ ok: false, reason: given.error ?? `${PLAN_REQUIRED}: ${PLAN_HOW}` })); process.exit(1); }
      const res = setProofPlan(args[0] ?? "", given.plan ? { plan: given.plan } : { no_proof: given.no_proof! }, argVal(args, "--why") ?? "");
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "link": {
      // Ties an applied or verified record to its Ledger entry; the status is untouched. public issue #2657, @rain77-work
      const ledger = argVal(args, "--ledger");
      if (ledger === undefined) { console.error("usage: Upgrades.ts link <id> --ledger <entry-id>"); process.exit(2); }
      const res = linkLedger(args[0] ?? "", ledger);
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "ledger-check": {
      // Applied and verified records with no Ledger link, or one that names no entry. Exit 1 when any. public issue #2657, @rain77-work
      const rows = ledgerLinkReport();
      if (json) console.log(JSON.stringify(rows, null, 2));
      else for (const r of rows) console.log(`${r.problem.padEnd(8)} ${r.status.padEnd(8)} ${r.id}${r.ledger_id ? `  ledger: ${r.ledger_id}` : ""}`);
      if (!json) console.log(`${rows.length} applied/verified record(s) without a Ledger entry`);
      process.exit(rows.length ? 1 : 0);
    }
    case "verify": {
      // Takes only the id of evidence Review.ts prove wrote; the gate re-reads it. Hand-written counts have no door.
      const ev = argVal(args, "--evidence");
      const res = setStatus(args[0] ?? "", "verified", { note: argVal(args, "--note"), ...(ev !== undefined ? { evidence: ev } : {}) });
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "note": {
      // A reading that is not a proof (a watch verdict, an impact number) lands here as a note; the status is untouched.
      const text = argVal(args, "--note");
      if (!text?.trim()) { console.error("usage: Upgrades.ts note <id> --note \"…\""); process.exit(2); }
      let res: { ok: boolean; reason?: string };
      try { res = appendNote(args[0] ?? "", `${new Date().toISOString()} — note: ${text.replace(/\s+/g, " ").trim()}`); }
      catch (e) { if (!(e instanceof UpgradeStoreError)) throw e; res = { ok: false, reason: e.reason }; }
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "grandfather": {
      const res = grandfather(args[0] ?? "", argVal(args, "--note") ?? "");
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "answers": {
      const refs = argAll(args, "--add");
      if (!refs.length) { const r = getUpgrade(args[0] ?? ""); console.log(JSON.stringify(r ? { id: r.id, answers: r.answers ?? [] } : { ok: false, reason: "not_found" })); process.exit(r ? 0 : 1); }
      const res = addAnswers(args[0] ?? "", refs, argVal(args, "--why") ?? "added on the command line");
      console.log(JSON.stringify(res));
      process.exit(res.ok ? 0 : 1);
    }
    case "answers-backfill": {
      // Errata's links.upgrade_id → each linked record's answers. Loaded here only, so the store never imports Errata.
      const { ErrataStore } = await import("../ERRATA/Store");
      const plan = answersFromErrata(new ErrataStore().all() as ErratumLink[], listUpgrades());
      const dry = args.includes("--dry-run");
      let added = 0, records = 0;
      const failed: Record<string, string> = {};
      if (!dry) for (const [id, refs] of plan) {
        try { const r = addAnswers(id, refs, "backfilled from Errata links.upgrade_id"); if (r.ok) { added += r.added; if (r.added) records++; } else failed[id] = r.reason ?? "refused"; }
        catch (e) { if (!(e instanceof UpgradeStoreError)) throw e; failed[id] = e.reason; }
      }
      const byStatus: Record<string, number> = {};
      for (const id of plan.keys()) { const s = getUpgrade(id)?.status ?? "missing"; byStatus[s] = (byStatus[s] ?? 0) + 1; }
      console.log(JSON.stringify({ dry_run: dry, records_planned: plan.size, answers_planned: [...plan.values()].reduce((a, b) => a + b.length, 0), by_status: byStatus, records_written: records, answers_added: added, failed }, null, json ? 0 : 2));
      process.exit(Object.keys(failed).length ? 1 : 0);
    }
    case "expire": {
      // `expire <id>` expires that one record; bare `expire` or `expire --sweep` runs the TTL sweep
      // (public issue #2742, @Luo0oo: the id used to be ignored and every overdue record expired).
      const id = args[0] && !args[0].startsWith("--") ? args[0] : undefined;
      if (id) {
        const res = setStatus(id, "expired", { note: argVal(args, "--note") });
        console.log(JSON.stringify(res));
        process.exit(res.ok ? 0 : 1);
      }
      console.log(JSON.stringify({ expired: expireSweep() }));
      process.exit(0);
    }
    case "stale": {
      const days = argVal(args, "--days") ? Number(argVal(args, "--days")) : 14;
      const rows = staleRecommended(days);
      if (json) console.log(JSON.stringify(rows.map(({ notes, ...r }) => r), null, 2));
      else for (const r of rows) console.log(`${r.created.slice(0, 10)}  ${r.id}  ${r.claim.slice(0, 80)}`);
      process.exit(0);
    }
    case "stats": {
      const all = listUpgrades();
      const by = (k: "status" | "source") =>
        all.reduce<Record<string, number>>((acc, r) => ((acc[r[k] as string] = (acc[r[k] as string] ?? 0) + 1), acc), {});
      console.log(JSON.stringify({ total: all.length, by_status: by("status"), by_source: by("source") }, null, 2));
      process.exit(0);
    }
    case "budget": {
      // Each generator's open records against its budget (USER/CONFIG/upgrades-budgets.json). Exit 1 when the file is broken.
      const rep = budgetReport();
      if (json) console.log(JSON.stringify(rep, null, 2));
      else {
        console.log(`budgets: ${rep.config}${rep.path ? ` (${rep.path})` : ""}${rep.why ? `: ${rep.why}` : ""}${rep.total_budget !== null ? `; one budget of ${rep.total_budget} across generators` : ""}`);
        for (const r of rep.rows) {
          const label = r.budget !== null ? `budget ${r.budget}${r.budget === 0 ? "  PAUSED" : r.over ? "  FULL" : ""}` : UNBUDGETED_SOURCES.includes(r.source as UpgradeSource) ? "unbudgeted (principal's words or yes)" : UPGRADE_SOURCES.includes(r.source as UpgradeSource) ? "no budget (refused)" : "retired source (cannot file)";
          console.log(`${r.source.padEnd(18)} ${String(r.open).padStart(4)} open  ${label}`);
        }
      }
      process.exit(rep.config === "invalid" ? 1 : 0);
    }
    case "res-status": {
      // Failures are Replay events of type RES_DUALWRITE_EVENT (Census ISC-66); this prints only this process's counts.
      console.log(JSON.stringify({ enabled: resEnabled(), event: RES_DUALWRITE_EVENT, ...resDualWrite }, null, 2));
      process.exit(0);
    }
    default:
      console.log("usage: Upgrades.ts add [--answers <ERR-id|session:turn>]...|list|show|fix-eval|accept|reject|apply <id> --ledger <entry-id> (--miss <answer> --proof-test <file> --proof-name <case> --pre-fix <commit> [--fixed <commit>] | --no-proof '<why>')|plan <id> (plan flags | --no-proof '<why>') --why '<why>'|link <id> --ledger <entry-id>|ledger-check|verify <id> --evidence <ev-id>|note <id> --note|answers <id> [--add ref]...|answers-backfill [--dry-run]|grandfather <id> --note|expire [<id>|--sweep]|stale|stats|budget|res-status");
      process.exit(cmd ? 1 : 0);
  }
}
