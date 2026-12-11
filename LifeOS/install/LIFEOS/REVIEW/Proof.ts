/**
 * Proof — a fix is proven on the miss it was made for (Review ISA F18, ISC-119..124).
 *
 * An applied Upgrades record names the recorded misses it answers (`answers`: Errata ids or `session:turn`). Proving it
 * runs the miss twice, unfixed and fixed, through the door its kind of change needs:
 *   turn-replay    a prompt, doctrine or skill-text change: Rewind.ts builds the turn as a fixture and TurnReplay runs a
 *                  paired replay on one pinned model; Assay's proportionVerdict must read "better".
 *   escape-replay  a reviewer or doctrine change a recorded-escapes case governs: Assay runs the case k times (k >= 4)
 *                  with the file at the pre-fix rev (default the last release tag) and at the fixed rev (default HEAD);
 *                  the split must be 0/k against k/k, which proportionVerdict reads as better.
 *   regression     deterministic code, hooks included: a test case runs on a sandboxed archive of the pre-fix commit and
 *                  must fail, then on a sandboxed archive of the fixed commit and must pass (liveRegressionArm).
 * Each run is bound to the miss it proves: the replay fixture is rebuilt from it, a regression case's name carries its
 * id, an escape case's source names it. The arms run here and nowhere else; their raw output is written as evidence
 * under LIFEOS/USER/REVIEW/proofs/<ev-id>.json with a content hash, and Upgrades' setStatus gate reads that file and
 * re-derives the counts itself. Nothing here can mark a record verified on its own.
 *
 * Limits, stated: the evidence hash proves the file was not edited after it was written, not who wrote it; anyone who
 * can write Review's store can write a file there. The regression sandbox covers HOME, the config-root variables and
 * LIFEOS/USER, and refuses a case file naming an absolute home path; a module the case imports that reads an absolute
 * path is not detected. A fix still uncommitted cannot be proved, because the fixed arm runs the committed tree.
 *
 * A record that cannot be replayed reads `proof owed (<reason>)`: no answers, a settings change, or a miss made by a
 * tool call while TurnReplay cannot call tools (Replay ISA ISC-336). Owed records get no per-change watch and are
 * counted apart in loop-flow. Outcomes of `prove` are kept in LIFEOS/USER/REVIEW/proof-outcomes.json.
 *
 * The daily step (F23, `proveDue`, run by `Review.ts daily` and alone as `Review.ts prove-due`): every record closes
 * with a regression plan or a no-proof reason (Upgrades setStatus), and each day the plans are proved inside a budget
 * (LIFEOS/USER/REVIEW/proof-budget.json: records, minutes, Rewind reads) while plan-less turn-replay records are read
 * through Rewind and marked owed when no miss can be replayed. It never calls a model: turn-replay and escape-replay stay
 * hand-run (`Review.ts prove <id> …`). This keeps scheduled runs model-free and lets both replay variants use the same prompt.
 *
 * @version 1.1.0.0
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { defaultClaudeDir } from "../TOOLS/Paths";
import { ESCAPE_MIN_K, EVIDENCE_ID_RE, evidenceHash, parseBunTest, type ProofEvidence } from "../TOOLS/Upgrades";
import { appendJsonl, readJson, reviewPath, writeJson } from "./Store";

export type ProofKindName = "turn-replay" | "escape-replay" | "regression";
export type ProofStateName = "proved" | "provable" | "owed" | "grandfathered" | "unproved" | "not-applied";

/** The fields of an Upgrades record proof state reads. */
/** The regression plan a record carries from the moment it closed (Upgrades ProofPlan, Review ISA ISC-269). */
export interface PlanLike { kind: "regression"; miss: string; test: string; name: string; pre_fix: string; fixed: string }
export interface ProvableLike { id: string; status: string; target_surface?: string; answers?: string[]; proof?: unknown; grandfathered?: string; proof_plan?: PlanLike; no_proof?: string; created?: string }

/** One `prove` outcome as kept in proof-outcomes.json. Only an owed outcome changes a record's state; the rest are history. */
/** `deferred` (ISC-271): the daily run reached the record and could not finish it (budget, a plan to correct, a turn still to be planned); it stays provable with this reason. `plan` and `attempts` count runs of one plan, so a failing plan is not rerun every day. */
export interface ProofOutcome { ts: string; result: "proved" | "owed" | "failed" | "deferred"; reason: string; kind?: ProofKindName; miss?: string; plan?: string; attempts?: number }
export type ProofLog = Record<string, ProofOutcome>;

export const proofLogPath = (): string => reviewPath("proof-outcomes.json");
export const readProofLog = (): ProofLog => readJson<ProofLog>(proofLogPath(), {});

/** Settings carry no turn to replay and no code path to test, so no door proves them. */
const SETTINGS_SURFACE = /(^|[\s/])settings(\.json|\.local\.json)?\b/i;
/** Deterministic code: a hook, a tool, a script. Proven by a regression case run against the pre-fix tree. */
const CODE_SURFACE = /\bhooks?\b|\.(ts|tsx|js|mjs|sh|py)\b|\/Tools\/|\/TOOLS\/|^(tool|code|cli)$/i;

/** The replay door a record's kind of change needs, from its target surface. Pure. */
export function doorFor(surface: string | undefined): ProofKindName {
  return CODE_SURFACE.test(surface ?? "") ? "regression" : "turn-replay";
}

/**
 * Where one record stands. Pure. `owed` names why it cannot be replayed; `provable` names the door that can prove it;
 * `unproved` is a verified record carrying neither a proof nor a grandfathered mark, which the gate makes impossible
 * from now on and which this reports rather than hides.
 */
export function proofState(u: ProvableLike, log: ProofLog = {}): { state: ProofStateName; reason: string; door?: ProofKindName } {
  if (u.status === "verified") {
    if (u.proof) return { state: "proved", reason: "proved on its miss" };
    if (u.grandfathered) return { state: "grandfathered", reason: `verified before proofs: ${u.grandfathered}` };
    return { state: "unproved", reason: "verified with no proof and no grandfathered mark" };
  }
  if (u.status !== "applied") return { state: "not-applied", reason: `status ${u.status}` };
  // A record closed saying no proof applies reads owed with what it said (ISC-271).
  if (u.no_proof) return { state: "owed", reason: `no proof: ${u.no_proof}` };
  const owed = log[u.id];
  const lastTry = owed && (owed.result === "failed" || owed.result === "deferred") ? `; last try ${owed.ts.slice(0, 10)}: ${owed.reason}` : "";
  // A plan is newer than any owed reason an earlier triage found, so it wins.
  if (u.proof_plan) return { state: "provable", reason: `plan recorded: regression ${u.proof_plan.test} on ${u.proof_plan.miss}${lastTry}`, door: "regression" };
  if (owed?.result === "owed") return { state: "owed", reason: owed.reason };
  if (!u.answers?.length) return { state: "owed", reason: "no recorded miss: the record lists no answers (Errata id or session:turn)" };
  if (SETTINGS_SURFACE.test(u.target_surface ?? "")) return { state: "owed", reason: "settings change: no replay door replays a settings change" };
  const door = doorFor(u.target_surface);
  return { state: "provable", reason: `provable by ${door} on ${u.answers.length} recorded miss${u.answers.length === 1 ? "" : "es"}${lastTry}`, door };
}

/** Applied and verified records grouped by proof state, with each owed reason counted. Pure. */
export function proofSummary(ups: ProvableLike[], log: ProofLog = {}): { counts: Record<ProofStateName, number>; owed_reasons: Record<string, number>; unproved: string[] } {
  const counts = { proved: 0, provable: 0, owed: 0, grandfathered: 0, unproved: 0, "not-applied": 0 } as Record<ProofStateName, number>;
  const owed_reasons: Record<string, number> = {};
  const unproved: string[] = [];
  for (const u of ups) {
    const s = proofState(u, log);
    counts[s.state]++;
    if (s.state === "owed") { const k = s.reason.split(":")[0]!; owed_reasons[k] = (owed_reasons[k] ?? 0) + 1; }
    if (s.state === "unproved") unproved.push(u.id);
  }
  return { counts, owed_reasons, unproved };
}

// ── prove ───────────────────────────────────────────────────────────────────

export interface ProveOpts {
  kind?: ProofKindName; miss?: string;
  /** turn-replay: the fixed system prompt, whole or appended, and the reply check. */
  fix?: string; fixAppend?: string; expect?: string[]; refute?: string[]; k?: number; model?: string;
  /** turn-replay: the miss is in what the reply says, not in a tool call the turn made, so a text replay can see it. */
  replyMiss?: boolean;
  /** regression: the test file (relative to the repo), the case name (carrying the miss id), the pre-fix commit, the fixed commit (default HEAD), the repo (default the config root). */
  test?: string; name?: string; preFix?: string; fixed?: string; repo?: string;
  /** escape-replay: the watched file and the recorded-escapes case id; the control is the file at --pre-fix (default the last release tag), the fix at --fixed (default HEAD). */
  file?: string; caseId?: string;
  /** Epoch ms the run must finish by: each regression arm's timeouts are cut to the time left (ISC-272). */
  deadline?: number;
}

/** A fixture as Rewind writes it: the turn it rebuilt, and the Errata id when it was picked by one. */
export interface FixtureLike { session: string; turn: number; errata?: string; tool_calls?: Array<{ name: string; outcome: string }>; system?: unknown; model?: string | null }
export interface ReplayArmLike { arm: "control" | "treatment"; pass: number; n: number; errors?: number; models?: string[] }
export interface TurnReplayLike { fixture: string; model: string; k: number; arms: ReplayArmLike[]; verdict: { verdict: string }; error?: string }
/** One arm's raw run: the test runner's whole output and exit, or why it never ran. */
export interface TestRun { output: string; exit: number | null; error?: string }
/** One escape arm: the Assay case summary for the case, run `trials` times. */
export interface EscapeArm { trials: number; pass_to_k: number; pass_at_k: number; summary: string; model?: string }
export interface EscapeCaseLike { id: string; source?: Record<string, string> }

export interface ProveDeps {
  now: () => Date;
  getUpgrade: (id: string) => (ProvableLike & { claim?: string }) | null;
  /** Upgrades setStatus(id, "verified", { evidence }): its gate reads the evidence file and re-derives the proof. */
  verify: (id: string, evidenceId: string, note: string) => { ok: boolean; reason?: string };
  /** Build the miss's turn as a fixture; `owed` when no turn can be rebuilt (no session, transcript gone). */
  rewind: (miss: string) => Promise<{ path: string; fixture: FixtureLike } | { owed: string }>;
  turnReplay: (o: { fixturePath: string; fix: { system?: string; append?: string }; expect: string[]; refute: string[]; k?: number; model?: string }) => Promise<TurnReplayLike>;
  /** The full commit id `rev` names in `repo`, or null. */
  resolveCommit: (repo: string, rev: string) => string | null;
  /** Whether `older` is an ancestor of `newer` in `repo`. */
  isAncestor: (repo: string, older: string, newer: string) => boolean;
  /** Run the case on a sandboxed archive of `commit` (liveRegressionArm). */
  regressionArm: (o: { test: string; name: string; commit: string; repo: string; caseFrom?: string; deadline?: number }) => TestRun;
  /** The recorded-escapes case by id. */
  escapeCase: (caseId: string) => EscapeCaseLike | null;
  /** Run the case on the system prompt with `file` as it is at `rev`, `k` times. */
  escapeArm: (o: { file: string; caseId: string; rev: string; k: number }) => Promise<EscapeArm>;
  /** The release tag the escape control defaults to. */
  lastReleaseTag: () => string | null;
  repoRoot: () => string;
}

export interface ProveResult { id: string; result: "proved" | "owed" | "provable" | "failed" | "not-applied"; reason: string; kind?: ProofKindName; miss?: string; evidence?: string }

function record(id: string, out: ProveResult, now: Date): ProveResult {
  if (out.result === "proved" || out.result === "owed" || out.result === "failed") {
    const log = readProofLog();
    log[id] = { ts: now.toISOString(), result: out.result, reason: out.reason, ...(out.kind ? { kind: out.kind } : {}), ...(out.miss ? { miss: out.miss } : {}) };
    writeJson(proofLogPath(), log);
  }
  return out;
}

/** Keep a long run output's head (load errors) and tail (the runner's counts). */
const RAW_HEAD = 4_000, RAW_TAIL = 16_000;
export const clipRaw = (s: string): string => (s.length <= RAW_HEAD + RAW_TAIL ? s : `${s.slice(0, RAW_HEAD)}\n…[${s.length - RAW_HEAD - RAW_TAIL} chars cut]…\n${s.slice(-RAW_TAIL)}`);

/** Writes one run's evidence into Review's store, hashed over its content, and returns its id. */
export function writeEvidence(body: Omit<ProofEvidence, "id" | "hash" | "v">, now: Date): string {
  const id = `ev-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(6).toString("hex")}`;
  invariant(EVIDENCE_ID_RE.test(id), `evidence id ${id} has the ev-<date>-<hex> shape`);
  const full: Omit<ProofEvidence, "hash"> = { v: 1, id, record_id: body.record_id, kind: body.kind, miss: body.miss, at: body.at, run: body.run, raw: { control: clipRaw(body.raw.control), fixed: clipRaw(body.raw.fixed) } };
  writeJson(reviewPath("proofs", `${id}.json`), { ...full, hash: evidenceHash(full) });
  return id;
}

/** Absolute paths outside a sandboxed tree that a case file names; a case that reads them can see the live install. Pure. */
const OUTSIDE_PATH = /["'`](\/Users\/|\/home\/|\/root\/|~\/)[^"'`]*/g;
export function outsidePaths(source: string): string[] {
  return [...new Set([...source.matchAll(OUTSIDE_PATH)].map((m) => m[0].slice(1, 80)))];
}

/**
 * Prove one applied record on a miss it answers, through the door its change needs. The arms run here and nowhere else:
 * the result is written as evidence under LIFEOS/USER/REVIEW/proofs/, and the record moves to verified only when
 * Upgrades' gate, reading that evidence itself, accepts it. Each run is bound to the miss: the replay fixture is built
 * from it, a regression case's name carries it, an escape case's source names it.
 */
export async function prove(deps: ProveDeps, id: string, opts: ProveOpts = {}): Promise<ProveResult> {
  const now = deps.now();
  const u = deps.getUpgrade(id);
  if (!u) throw new Error(`no Upgrades record ${id}`);
  // Read from the record alone: an owed reason found by an earlier run (a tool-call miss, a lost transcript) is tried
  // again here and re-recorded or replaced, and an owed reason the record itself carries is never stored, so adding
  // answers later makes it provable at once.
  const state = proofState(u);
  if (u.status !== "applied") return { id, result: state.state === "proved" ? "proved" : "not-applied", reason: state.reason };
  if (state.state === "owed") return { id, result: "owed", reason: state.reason };
  const kind = opts.kind ?? state.door!;
  const answers = u.answers ?? [];
  const miss = opts.miss ?? answers[0]!;
  if (!answers.includes(miss)) return { id, result: "provable", reason: `--miss ${miss} is not one of the record's answers (${answers.join(", ")})` };
  const base = { id, kind, miss };
  const at = now.toISOString();

  if (kind === "turn-replay") {
    if (!opts.fix && !opts.fixAppend) return { ...base, result: "provable", reason: "turn-replay needs the fixed prompt text: --fix <file> or --fix-append <file>" };
    if (!opts.expect?.length && !opts.refute?.length) return { ...base, result: "provable", reason: "turn-replay needs a reply check: --expect <regex> or --refute <regex>" };
    const rw = await deps.rewind(miss);
    if ("owed" in rw) return record(id, { ...base, result: "owed", reason: rw.owed }, now);
    const built = rw.fixture.errata ?? `${rw.fixture.session}:${rw.fixture.turn}`;
    if (built !== miss) return record(id, { ...base, result: "failed", reason: `Rewind built the fixture for ${built}, not the miss ${miss}` }, now);
    const ran = (rw.fixture.tool_calls ?? []).filter((c) => c.outcome === "ran");
    if (ran.length && !opts.replyMiss)
      return record(id, { ...base, result: "owed", reason: `tool-call miss: the turn ran ${ran.length} tool call${ran.length === 1 ? "" : "s"} (${[...new Set(ran.map((c) => c.name))].slice(0, 5).join(", ")}) and TurnReplay cannot call tools while Replay ISC-336 is open; pass --reply-miss when the miss is in what the reply says` }, now);
    const r = await deps.turnReplay({ fixturePath: rw.path, fix: opts.fix ? { system: opts.fix } : { append: opts.fixAppend }, expect: opts.expect ?? [], refute: opts.refute ?? [], k: opts.k, model: opts.model });
    const c = r.arms.find((a) => a.arm === "control"), f = r.arms.find((a) => a.arm === "treatment");
    if (r.error || !c || !f) return record(id, { ...base, result: "failed", reason: `turn replay did not finish: ${r.error ?? "an arm is missing"}` }, now);
    const counts = `control ${c.pass}/${c.n}, fixed ${f.pass}/${f.n} on ${r.model}, k=${r.k}, proportionVerdict ${r.verdict.verdict}`;
    if (r.verdict.verdict !== "better") return record(id, { ...base, result: "failed", reason: counts }, now);
    const ev = writeEvidence({ record_id: id, kind, miss, at, run: { fixture_miss: built, model: r.model, k: r.k }, raw: { control: JSON.stringify(c), fixed: JSON.stringify(f) } }, now);
    return finish(deps, base, ev, counts, now);
  }

  if (kind === "regression") {
    if (!opts.test || !opts.name || !opts.preFix) return { ...base, result: "provable", reason: "regression needs the case and the tree it failed on: --test <file> --name <case> --pre-fix <commit>" };
    if (!opts.name.includes(miss)) return { ...base, result: "provable", reason: `the regression case name must carry the miss it answers: name the test with ${miss} and pass it as --name` };
    const repo = opts.repo ?? deps.repoRoot();
    const pre = deps.resolveCommit(repo, opts.preFix), fixed = deps.resolveCommit(repo, opts.fixed ?? "HEAD");
    if (!pre || !fixed) return { ...base, result: "provable", reason: `${!pre ? `--pre-fix ${opts.preFix}` : `--fixed ${opts.fixed ?? "HEAD"}`} is not a commit in ${repo}` };
    if (pre === fixed || !deps.isAncestor(repo, pre, fixed)) return { ...base, result: "provable", reason: `the pre-fix commit ${pre.slice(0, 10)} must come before the fixed commit ${fixed.slice(0, 10)}; commit the fix first, since the fixed arm runs the committed tree` };
    // Both arms take the case file from the fixed commit, never the working tree (ISC-275).
    const ctl = deps.regressionArm({ test: opts.test, name: opts.name, commit: pre, repo, caseFrom: fixed, deadline: opts.deadline });
    const cc = ctl.error ? null : parseBunTest(ctl.output, ctl.exit);
    if (!cc || cc.error) return record(id, { ...base, result: "failed", reason: `control arm on ${pre.slice(0, 10)} did not run cleanly: ${ctl.error ?? cc?.error}` }, now);
    // A control that failed because the case calls something the pre-fix tree lacks shows a missing API, not the miss (ISC-275).
    const missing = MISSING_SYMBOL.exec(ctl.output);
    if (missing) return record(id, { ...base, result: "failed", reason: `control arm on ${pre.slice(0, 10)} failed on a missing symbol (${missing[0].slice(0, 120)}), not on the miss; write the case against behavior the pre-fix tree has` }, now);
    if (!cc.ran || !cc.fail) return record(id, { ...base, result: "failed", reason: `control arm on ${pre.slice(0, 10)} ran ${cc.ran} and failed ${cc.fail}: the case does not reproduce the miss on the pre-fix tree` }, now);
    const fx = deps.regressionArm({ test: opts.test, name: opts.name, commit: fixed, repo, caseFrom: fixed, deadline: opts.deadline });
    const fc = fx.error ? null : parseBunTest(fx.output, fx.exit);
    if (!fc || fc.error || !fc.ran || fc.fail) return record(id, { ...base, result: "failed", reason: `fixed arm on ${fixed.slice(0, 10)} ${fc ? `ran ${fc.ran} and failed ${fc.fail}` : "did not run"}${fx.error ?? fc?.error ? `: ${fx.error ?? fc?.error}` : ""}` }, now);
    const counts = `control on ${pre.slice(0, 10)}: ${cc.fail} of ${cc.ran} failed; fixed on ${fixed.slice(0, 10)}: ${fc.pass} of ${fc.ran} passed`;
    const ev = writeEvidence({ record_id: id, kind, miss, at, run: { test: opts.test, name: opts.name, pre_fix_commit: pre, fixed_commit: fixed, repo, sandbox: SANDBOX_NOTE }, raw: { control: ctl.output, fixed: fx.output } }, now);
    return finish(deps, base, ev, counts, now);
  }

  if (!opts.file || !opts.caseId) return { ...base, result: "provable", reason: "escape-replay needs the watched file and the case: --file <path> --case <id>" };
  const ec = deps.escapeCase(opts.caseId);
  if (!ec) return { ...base, result: "provable", reason: `no recorded-escapes case ${opts.caseId}` };
  const source = Object.values(ec.source ?? {});
  if (!source.includes(miss)) return { ...base, result: "provable", reason: `the escape case ${opts.caseId} does not name the miss ${miss} in its source; add it there (source.errata or source.turn) first` };
  const k = opts.k ?? ESCAPE_MIN_K;
  if (!(Number.isInteger(k) && k >= ESCAPE_MIN_K)) return { ...base, result: "provable", reason: `escape-replay needs at least ${ESCAPE_MIN_K} trials per arm (--k), the fewest proportionVerdict can read as better` };
  const ctlRev = opts.preFix ?? deps.lastReleaseTag();
  if (!ctlRev) return { ...base, result: "provable", reason: "no release tag to take the unfixed control from; pass --pre-fix <commit>" };
  const fixRev = opts.fixed ?? "HEAD";
  const [ca, fa] = await Promise.all([deps.escapeArm({ file: opts.file, caseId: opts.caseId, rev: ctlRev, k }), deps.escapeArm({ file: opts.file, caseId: opts.caseId, rev: fixRev, k })]);
  const counts = `control at ${ctlRev}: pass@${k} ${ca.pass_at_k}, pass^${k} ${ca.pass_to_k}; fixed at ${fixRev}: pass^${k} ${fa.pass_to_k}`;
  if (!(ca.pass_at_k === 0 && fa.pass_to_k === 1)) return record(id, { ...base, result: "failed", reason: `the case did not flip from 0/${k} to ${k}/${k} (${counts})` }, now);
  const ev = writeEvidence({ record_id: id, kind, miss, at, run: { file: opts.file, case_id: opts.caseId, case_source: source, k, ...(fa.model ? { model: fa.model } : {}) }, raw: { control: JSON.stringify(ca), fixed: JSON.stringify(fa) } }, now);
  return finish(deps, base, ev, counts, now);
}

/** A failure that names a symbol the tree does not have: the case calls an API the fix added (ISC-275). */
export const MISSING_SYMBOL = /\S+ is not a (?:function|constructor)\b|\S+ is not defined\b|Export named ['"][^'"]+['"] not found|does not provide an export named \S+/;

function finish(deps: ProveDeps, base: { id: string; kind: ProofKindName; miss: string }, evidenceId: string, counts: string, now: Date): ProveResult {
  const res = deps.verify(base.id, evidenceId, `Review prove: ${counts}`);
  if (!res.ok) return record(base.id, { ...base, result: "failed", reason: `the Upgrades gate refused evidence ${evidenceId}: ${res.reason ?? "refused"}`, evidence: evidenceId }, now);
  return record(base.id, { ...base, result: "proved", reason: counts, evidence: evidenceId }, now);
}

// ── The daily proof step (Review ISA F23) ──────────────────────────────────

/** What the daily proof step may spend: records proved, wall minutes, Rewind reads. Model calls: none, ever (ISC-274). */
export interface ProofBudget { records: number; minutes: number; rewinds: number }
export const DEFAULT_PROOF_BUDGET: ProofBudget = { records: 3, minutes: 6, rewinds: 80 };
/** A plan that failed is rerun no sooner than this, and never more than MAX_PLAN_TRIES times unchanged. */
export const RETRY_DAYS = 7, MAX_PLAN_TRIES = 2;
/** The budget, from LIFEOS/USER/REVIEW/proof-budget.json when it holds valid numbers, else the default. */
export function readProofBudget(): ProofBudget {
  const b = readJson<Partial<ProofBudget>>(reviewPath("proof-budget.json"), {});
  const ok = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
  return { records: ok(b.records, 20) ? b.records! : DEFAULT_PROOF_BUDGET.records, minutes: ok(b.minutes, 12) ? b.minutes! : DEFAULT_PROOF_BUDGET.minutes, rewinds: ok(b.rewinds, 200) ? b.rewinds! : DEFAULT_PROOF_BUDGET.rewinds };
}

export interface DueDeps {
  /** prove()'s dependencies; the step calls prove() for regression plans only and deps.rewind for triage. */
  prove: ProveDeps;
  /** Every applied record, with its plan, no-proof reason and answers. */
  applied: () => ProvableLike[];
  /** Wall clock in ms; tests pass a fake that advances. */
  clock: () => number;
}
export interface DueResult { ts: string; cadence: "prove-due"; budget: ProofBudget; tried: number; proved: string[]; failed: string[]; owed: string[]; deferred: string[]; rewinds: number; ms: number; error?: string }

export const planHash = (p: PlanLike): string => JSON.stringify([p.miss, p.test, p.name, p.pre_fix, p.fixed]);

/** Writes one outcome into the proof log, counting runs of the same plan. */
function logOutcome(id: string, o: ProofOutcome): void {
  const log = readProofLog();
  const prev = log[id];
  log[id] = o.plan ? { ...o, attempts: prev?.plan === o.plan ? (prev.attempts ?? 1) + 1 : 1 } : o;
  writeJson(proofLogPath(), log);
}

/**
 * Whether a plan-less turn-replay record has any miss that could be replayed: each answer is rebuilt through Rewind
 * (no model call). A miss is dead when it has no session, its transcript is gone, no prompt matches it, its turn
 * recorded no system prompt or model, or the turn ran tools (TurnReplay cannot call tools, Replay ISC-336). All dead
 * means owed with the first reason; one alive means deferred, since only a person can write a turn-replay plan's fix
 * and reply check, and the daily step never runs one (ISC-273, ISC-274).
 */
export async function triage(deps: ProveDeps, u: ProvableLike, spend: () => boolean): Promise<{ result: "owed" | "deferred"; reason: string; rewinds: number }> {
  const dead: string[] = [];
  let rewinds = 0;
  for (const miss of u.answers ?? []) {
    if (!spend()) return { result: "deferred", reason: `budget: Rewind reads ran out after ${dead.length} of ${u.answers!.length} misses`, rewinds };
    rewinds++;
    let rw: Awaited<ReturnType<ProveDeps["rewind"]>>;
    try { rw = await deps.rewind(miss); } catch (e) { return { result: "deferred", reason: `Rewind could not read ${miss}: ${String((e as Error).message ?? e).slice(0, 160)}`, rewinds }; }
    if ("owed" in rw) { dead.push(rw.owed); continue; }
    const f = rw.fixture;
    if (!f.system || !f.model) { dead.push(`no recorded miss: the turn for ${miss} recorded no system prompt or model, so it cannot be replayed`); continue; }
    const ran = (f.tool_calls ?? []).filter((c) => c.outcome === "ran");
    if (ran.length) { dead.push(`tool-call miss: the turn for ${miss} ran ${ran.length} tool call${ran.length === 1 ? "" : "s"} and TurnReplay cannot call tools while Replay ISC-336 is open`); continue; }
    return { result: "deferred", reason: `replayable turn for ${miss}: needs a turn-replay plan (fix and reply check), which the daily step never runs`, rewinds };
  }
  return { result: "owed", reason: dead[0] ?? "no recorded miss", rewinds };
}

/**
 * The daily proof step (ISC-272..274): regression plans first, the oldest record first, then a Rewind triage of the
 * plan-less turn-replay records, all inside the budget. No model call is made: only prove()'s regression door and
 * deps.rewind are reached. Every outcome lands in the proof log; a record not finished stays provable with the reason.
 */
export async function proveDue(deps: DueDeps, budget: ProofBudget = readProofBudget()): Promise<DueResult> {
  const start = deps.clock(), now = deps.prove.now();
  const deadline = start + budget.minutes * 60_000;
  const out: DueResult = { ts: now.toISOString(), cadence: "prove-due", budget, tried: 0, proved: [], failed: [], owed: [], deferred: [], rewinds: 0, ms: 0 };
  const log = readProofLog();
  const applied = deps.applied().filter((u) => u.status === "applied").sort((a, b) => (a.created ?? a.id).localeCompare(b.created ?? b.id));
  const defer = (id: string, reason: string, o: Partial<ProofOutcome> = {}) => { out.deferred.push(id); logOutcome(id, { ts: now.toISOString(), result: "deferred", reason, ...o }); };

  // 1. Regression plans: no model call, the cheapest door.
  for (const u of applied.filter((x) => x.proof_plan && !x.no_proof)) {
    const plan = u.proof_plan!, h = planHash(plan), prev = log[u.id];
    if (prev?.plan === h && prev.result === "failed" && ((prev.attempts ?? 1) >= MAX_PLAN_TRIES || now.getTime() - Date.parse(prev.ts) < RETRY_DAYS * 86_400_000)) continue;
    if (out.tried >= budget.records) { defer(u.id, `budget: ${budget.records} records a day already tried`, { plan: h, kind: "regression", miss: plan.miss }); continue; }
    if (deadline - deps.clock() < 60_000) { defer(u.id, `budget: the ${budget.minutes}-minute window ran out`, { plan: h, kind: "regression", miss: plan.miss }); continue; }
    out.tried++;
    let r: ProveResult;
    try { r = await prove(deps.prove, u.id, { kind: "regression", miss: plan.miss, test: plan.test, name: plan.name, preFix: plan.pre_fix, fixed: plan.fixed, deadline }); }
    catch (e) { r = { id: u.id, result: "failed", reason: `the run threw: ${String((e as Error).message ?? e).slice(0, 200)}` }; }
    if (r.result === "proved") { out.proved.push(u.id); logOutcome(u.id, { ...readProofLog()[u.id]!, plan: h }); }
    else if (r.result === "failed") { out.failed.push(u.id); logOutcome(u.id, { ts: now.toISOString(), result: "failed", reason: r.reason, kind: "regression", miss: plan.miss, plan: h }); }
    else if (r.result === "owed") { out.owed.push(u.id); }
    else defer(u.id, r.reason, { plan: h, kind: "regression", miss: plan.miss });
  }

  // 2. Rewind triage of plan-less turn-replay records (ISC-273); a record deferred in the last RETRY_DAYS waits.
  let rewinds = 0;
  const spend = () => rewinds < budget.rewinds && deadline - deps.clock() > 5_000 && (rewinds++, true);
  for (const u of applied) {
    const s = proofState(u, log);
    if (s.state !== "provable" || s.door !== "turn-replay" || u.proof_plan) continue;
    const prev = log[u.id];
    // Only a turn waiting for a person to plan it waits out the retry window; a budget or read fault is tried next run.
    if (prev?.result === "deferred" && prev.reason.startsWith("replayable turn") && now.getTime() - Date.parse(prev.ts) < RETRY_DAYS * 86_400_000) continue;
    if (rewinds >= budget.rewinds || deadline - deps.clock() <= 5_000) break;
    const t = await triage(deps.prove, u, spend);
    if (t.result === "owed") { out.owed.push(u.id); logOutcome(u.id, { ts: now.toISOString(), result: "owed", reason: t.reason, kind: "turn-replay" }); }
    else defer(u.id, t.reason, { kind: "turn-replay" });
  }
  out.rewinds = rewinds;
  out.ms = deps.clock() - start;
  appendJsonl(reviewPath("runs.jsonl"), out);
  return out;
}

// ── Live doors ──────────────────────────────────────────────────────────────

const TEST_TIMEOUT_MS = 300_000;
/** The wait for `git archive` and for `tar` to lay down a tree. */
const TREE_TIMEOUT_MS = 600_000;

/** What the sandbox does and does not cover, written into every regression evidence record. */
export const SANDBOX_NOTE = "archived commit in a temp dir; HOME, CLAUDE_CONFIG_DIR, LIFEOS_DIR and LIFEOS_SKILLS_DIR point into it; LIFEOS/USER is an empty dir; the case file is scanned for absolute home paths; modules it imports are not scanned";

/** The environment a sandboxed arm runs with: every root the code locates itself by points into the archived tree. */
export function sandboxEnv(base: Record<string, string | undefined>, home: string, tree: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^(LIFEOS_|CLAUDE_|REVIEW_DIR$|STATVS_|ERRATA_|VIGIL_)/.test(k)) env[k] = v;
  return { ...env, HOME: home, CLAUDE_CONFIG_DIR: tree, LIFEOS_DIR: join(tree, "LIFEOS"), LIFEOS_SKILLS_DIR: join(tree, "skills"), NODE_ENV: "test" };
}

/**
 * One arm of a regression proof, on a sandboxed copy of `commit`: `git archive` into a temp dir (git itself is not
 * touched), the case file copied in from the working tree (a regression case is often new with the fix), the
 * node_modules on its path linked read-only, LIFEOS/USER replaced by an empty dir so no arm reaches the live user data,
 * and HOME and the config-root variables pointed into the sandbox so `homedir()/.claude` is the archived tree. Both arms
 * run this way, so neither writes into the real skills tree. A case file that names an absolute home path is refused,
 * since it would read the live install; modules the case imports are not scanned (SANDBOX_NOTE).
 */
export function liveRegressionArm(o: { test: string; name: string; commit: string; repo: string; caseFrom?: string; deadline?: number }): TestRun {
  const repo = resolve(o.repo);
  const src = resolve(repo, o.test);
  invariant(src.startsWith(repo + sep), `the regression case ${o.test} sits inside ${repo}`);
  // The case comes from the fixed commit when one is named (ISC-275), so an uncommitted edit never runs as the proof.
  let caseText: string;
  if (o.caseFrom) {
    if (!/^[0-9a-f]{7,40}$/.test(o.caseFrom)) return { output: "", exit: null, error: `${o.caseFrom} is not a commit id` };
    const shown = spawnSync("git", ["-C", repo, "show", `${o.caseFrom}:${o.test}`], { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    if (shown.status !== 0) return { output: "", exit: null, error: `no test file ${o.test} at ${o.caseFrom.slice(0, 10)}; commit the case with the fix` };
    caseText = shown.stdout;
  } else {
    if (!existsSync(src)) return { output: "", exit: null, error: `no test file ${o.test} in ${repo}` };
    caseText = readFileSync(src, "utf8");
  }
  // Each wait is cut to the time the run has left, so a budgeted run never overruns its window (ISC-272).
  const left = (cap: number): number => (o.deadline === undefined ? cap : Math.min(cap, o.deadline - Date.now()));
  if (left(TREE_TIMEOUT_MS) < 30_000) return { output: "", exit: null, error: "out of time: under 30 s left in the run's budget" };
  const outside = outsidePaths(caseText);
  if (outside.length) return { output: "", exit: null, error: `the case names paths outside its tree (${outside.slice(0, 3).join(", ")}), so a sandboxed arm cannot isolate it` };
  if (!/^[0-9a-f]{7,40}$/.test(o.commit)) return { output: "", exit: null, error: `${o.commit} is not a commit id` };
  const tmp = mkdtempSync(join(tmpdir(), "review-prove-"));
  try {
    const tar = join(tmp, "tree.tar"), tree = join(tmp, "tree"), home = join(tmp, "home");
    const why = (r: ReturnType<typeof spawnSync>) => (r.status === null ? `timed out after ${TREE_TIMEOUT_MS / 1000}s` : String(r.stderr ?? "").trim().slice(0, 160));
    const a = spawnSync("git", ["-C", repo, "archive", "-o", tar, o.commit], { encoding: "utf8", timeout: left(TREE_TIMEOUT_MS) });
    if (a.status !== 0) return { output: "", exit: null, error: `git archive ${o.commit}: ${why(a)}` };
    mkdirSync(tree);
    const x = spawnSync("tar", ["-xf", tar, "-C", tree], { encoding: "utf8", timeout: left(TREE_TIMEOUT_MS) });
    if (x.status !== 0) return { output: "", exit: null, error: `tar: ${why(x)}` };
    rmSync(tar, { force: true });
    const user = join(tree, "LIFEOS", "USER");
    if (existsSync(user) || lstatSafe(user)) { rmSync(user, { recursive: true, force: true }); mkdirSync(user, { recursive: true }); }
    mkdirSync(home);
    symlinkSync(tree, defaultClaudeDir(home));
    const dest = join(tree, o.test);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, caseText);
    for (let d = dirname(o.test); ; d = dirname(d)) {
      const nm = join(repo, d, "node_modules"), to = join(tree, d, "node_modules");
      if (existsSync(nm) && !existsSync(to)) { mkdirSync(dirname(to), { recursive: true }); symlinkSync(nm, to); }
      if (d === "." || d === "/" || d === "") break;
    }
    // bun -t reads its argument as a regex: escape it and anchor the end, so a name like "<miss>|other" selects only the named case.
    const exact = `${o.name.replace(/[.*+?^${}()|[\]\\]/g, (m) => "\\" + m)}$`;
    const r = spawnSync("bun", ["test", `./${o.test}`, "-t", exact], { cwd: tree, env: sandboxEnv(process.env, home, tree), encoding: "utf8", timeout: Math.max(1_000, left(TEST_TIMEOUT_MS)), maxBuffer: 32 * 1024 * 1024 });
    return { output: `${r.stdout ?? ""}\n${r.stderr ?? ""}`, exit: r.status };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function lstatSafe(p: string): boolean { try { lstatSync(p); return true; } catch { return false; } }

/** Live dependencies: the Upgrades store, Rewind, TurnReplay, Assay's runner. Loaded on use, so daily never pays for them. */
export async function liveProveDeps(root: string): Promise<ProveDeps> {
  const U = await import("../TOOLS/Upgrades");
  const git = (repo: string, args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 30_000 });
  return {
    now: () => new Date(),
    getUpgrade: (id) => U.getUpgrade(id),
    verify: (id, evidence, note) => U.setStatus(id, "verified", { evidence, note }),
    repoRoot: () => root,
    resolveCommit: (repo, rev) => { const r = git(repo, ["rev-parse", "--verify", `${rev}^{commit}`]); return r.status === 0 ? r.stdout.trim() : null; },
    isAncestor: (repo, older, newer) => git(repo, ["merge-base", "--is-ancestor", older, newer]).status === 0,
    rewind: async (miss) => {
      let session: string, args: string[];
      if (miss.startsWith("ERR-")) {
        const { ErrataStore } = await import("../ERRATA/Store");
        const e = new ErrataStore().get(miss) as { context?: { session_id?: unknown } } | null;
        if (!e) return { owed: `no recorded miss: Errata ${miss} is not in the ledger` };
        const s = e.context?.session_id;
        if (typeof s !== "string" || !s) return { owed: `no recorded miss: Errata ${miss} names no session, so no turn can be rebuilt` };
        session = s; args = [session, "--errata", miss];
      } else {
        const i = miss.lastIndexOf(":");
        session = miss.slice(0, i); args = [session, miss.slice(i + 1)];
      }
      const r = spawnSync("bun", [join(root, "LIFEOS/REPLAY/Rewind.ts"), "input", ...args, "--json"], { encoding: "utf8", timeout: 180_000 });
      if (r.status !== 0) {
        const all = `${r.stderr ?? ""}${r.stdout ?? ""}`;
        // The useful line is the error, not Bun's trailing version banner.
        const why = (all.split("\n").find((l) => /INVARIANT VIOLATION|^\s*\w*Error: |no transcript/.test(l)) ?? all.trim().split("\n").at(-1) ?? "").trim().slice(0, 200);
        if (/no transcript/i.test(all)) return { owed: `no recorded miss: the transcript of ${session} is gone` };
        // The complaint names no prompt the transcript holds, so no turn can be rebuilt for it (ISC-273).
        if (/no human prompt/i.test(all)) return { owed: `no recorded miss: no prompt in the transcript of ${session} matches ${miss}` };
        throw new Error(`Rewind.ts input failed: ${why}`);
      }
      const path = (JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { fixture: string }).fixture;
      return { path, fixture: JSON.parse(readFileSync(path, "utf8")) as FixtureLike };
    },
    turnReplay: async (o) => {
      const T = await import("../ASSAY/TurnReplay");
      const fixture = JSON.parse(readFileSync(o.fixturePath, "utf8")) as Parameters<typeof T.pairedReplay>[0]["fixture"];
      return T.pairedReplay({ fixturePath: o.fixturePath, fixture, fix: o.fix.system ? { system: readFileSync(o.fix.system, "utf8") } : { append: readFileSync(o.fix.append!, "utf8") }, check: { expect: o.expect.map((s) => new RegExp(s, "i")), refute: o.refute.map((s) => new RegExp(s, "i")) }, k: o.k, model: o.model });
    },
    regressionArm: liveRegressionArm,
    escapeCase: (caseId) => { const E = require("../TOOLS/EscapeReplay") as typeof import("../TOOLS/EscapeReplay"); return E.loadSuite().cases.find((c) => c.id === caseId) ?? null; },
    lastReleaseTag: () => (require("../TOOLS/EscapeReplay") as typeof import("../TOOLS/EscapeReplay")).lastReleaseTag(root),
    escapeArm: async (o) => {
      const E = await import("../TOOLS/EscapeReplay");
      const R = await import("../../skills/Assay/Tools/EvalRunner.ts");
      const c = E.loadSuite().cases.find((x) => x.id === o.caseId);
      invariant(c, `recorded-escapes case ${o.caseId} exists`);
      const at = git(root, ["show", `${o.rev}:${o.file}`]);
      const current = existsSync(join(root, o.file)) ? readFileSync(join(root, o.file), "utf8") : null;
      const prompt = E.armPrompt(R.buildLiveSystemPrompt(), current, at.status === 0 ? at.stdout : null);
      const run = await R.runSuite(E.SUITE_NAME, { cases: [c], system_prompt: prompt, trials: o.k } as never);
      if (run.verifier_unavailable) throw new Error(`Assay verifier unavailable: ${run.summary}`);
      const cs = run.cases.find((x) => x.id === o.caseId);
      invariant(cs, `the run reports case ${o.caseId}`);
      return { trials: o.k, pass_to_k: cs.pass_to_k, pass_at_k: cs.pass_at_k, summary: run.summary.slice(0, 500) };
    },
  };
}
