#!/usr/bin/env bun
/**
 * MotionSuite — the runner for video suites (Assay ISA F-motion, ISC-467). A video case is `{id, video, reference?,
 * expect?, assert}` in a suite that says `modality: video`; it grades clips, it never makes them. Every judged assert is a
 * `vision-rubric` (or `not-vision-rubric`) read by the motion panel (MotionJudge.ts): each seat watches the moving clip,
 * as a video or as ordered timestamped frames at 8+ a real second, never a sheet. A suite may name its `seats`
 * (google, openai, anthropic); none named means OpenAI and Anthropic. The one code-tier assert is `frame-timing`
 * (FrameTiming.ts: held pictures, a wandering speed); it runs beside the judges and never stops them, so a run reports
 * every seat's score even on a clip the code tier already failed. An `expect: fail` case is caught when any code-tier
 * assert fails or every judged assert rejects it.
 *
 * Trials, thresholds, unknowns and the adversarial (`expect: fail`) rule are ImageEvalRunner's own (applyImageAsserts,
 * imageSuiteVerdict), reused rather than copied, and results land where every suite's do (Evals-Results/<suite>/).
 * ImageEvalRunner refuses a video suite (SuiteManager: an image case needs an image), so a clip is never cut into a
 * sheet and judged as a still.
 *
 *   bun LIFEOS/ASSAY/MotionSuite.ts -s <suite> [--asset-root <directory>] [--allow-identity] [--public] [--json]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { getClaudeDir } from '../TOOLS/Paths.ts';
import { invariant } from '../TOOLS/Invariant.ts';
import { defaultSuiteDirs } from '../TOOLS/lib/Calibration.ts';
import { judgeMotionRubric } from './MotionJudge.ts';
import { evaluateFrameTiming } from './FrameTiming.ts';
import type { MotionSeat } from './MotionSeats.ts';
import { applyImageAsserts, imageSuiteVerdict, resolveSuiteMedia, type ImageCase } from '../../skills/Assay/Tools/ImageEvalRunner.ts';
import { defaultJudgeLevel, provisionalReport, calibrationProvenance, scoreAssertions, EMPTY_GLANCE_STATS, type SuiteResult } from '../../skills/Assay/Tools/EvalRunner.ts';
import { isJudgedAssert, type AssertResult } from '../../skills/Assay/Tools/Assertions.ts';
import { validateSuite } from '../../skills/Assay/Tools/SuiteManager.ts';
import { captureEvidence } from '../../skills/Assay/Tools/EvalState.ts';

const RESULTS_DIR = join(getClaudeDir(), 'LIFEOS', 'MEMORY', 'STATE', 'Evals-Results');
/** Clips judged at once. Each clip already asks its seats in parallel; three clips keeps a 12-clip suite near half an hour. */
export const MOTION_CASE_CONCURRENCY = 3;

export interface VideoCase {
  id: string;
  video: string;
  reference?: string;
  expect?: 'pass' | 'fail';
  assert: ImageCase['assert'];
}
export interface VideoSuite { name: string; modality?: 'video'; type?: string; pass_threshold?: number; allow_identity?: boolean; public_material?: boolean; seats?: MotionSeat[]; cases: VideoCase[] }

export interface VideoCheckOptions {
  suite?: string;
  allowIdentity?: boolean;
  publicMaterial?: boolean;
  level: Parameters<typeof applyImageAsserts>[2]['level'];
  seats?: readonly MotionSeat[];
  /** The motion judge (tests inject one); default MotionJudge.judgeMotionRubric. */
  motion?: typeof judgeMotionRubric;
}

const VIDEO_TYPES = new Set(['vision-rubric', 'frame-timing']);

/**
 * A video case's asserts: `frame-timing` in code, then the judged ones through ImageEvalRunner's trial loop with the
 * motion judge in the rubric's place, results in the case's own order. Any other type is refused: a deterministic image
 * check or a meaning ladder would read a still, not the moving clip.
 */
export async function applyVideoAsserts(clip: string, c: VideoCase, opts: VideoCheckOptions): Promise<AssertResult[]> {
  for (const a of c.assert) {
    if (!VIDEO_TYPES.has(a.type.replace(/^not-/, ''))) throw new Error(`case ${c.id}: a video case takes only vision-rubric and frame-timing asserts; ${a.type} would judge a still, not the moving clip`);
  }
  const results: AssertResult[] = new Array(c.assert.length);
  c.assert.forEach((a, i) => {
    if (isJudgedAssert(a.type)) return;
    const r = evaluateFrameTiming(clip, a);
    results[i] = { ...r, required: a.required ?? true, ...(a.derived_from ? { derived_from: a.derived_from } : {}) };
  });
  const judgedIdx = c.assert.flatMap((a, i) => (isJudgedAssert(a.type) ? [i] : []));
  if (!judgedIdx.length) return results;
  const imageShaped: ImageCase = { id: c.id, image: clip, reference: c.reference, expect: c.expect, assert: judgedIdx.map((i) => c.assert[i]!) };
  const judged = await applyImageAsserts(clip, imageShaped, {
    suite: opts.suite, allowIdentity: opts.allowIdentity, publicMaterial: opts.publicMaterial, level: opts.level,
    deterministic: async () => { throw new Error('a video case has no deterministic image asserts'); },
    rubric: async (file, rubric, anchors, o) => {
      if (typeof file !== 'string') throw new Error('a video case is one clip');
      return (opts.motion ?? judgeMotionRubric)(file, rubric, anchors, { ...o, seats: opts.seats });
    },
  });
  // Every assert on a video case must pass for the case to pass: a judge's "no" is never bought off by a passing timing
  // check in the weighted mean (2026-11-28: one dev run passed two clips both judges failed, at 75% on that mean).
  judgedIdx.forEach((ci, k) => { results[ci] = { ...judged[k]!, required: c.assert[ci]!.required ?? true }; });
  invariant(results.every(Boolean), 'every video assert has a result');
  return results;
}

function resolveSuitePath(name: string): string | null {
  for (const dir of defaultSuiteDirs()) {
    for (const ext of ['yaml', 'yml']) {
      for (const p of [join(dir, `${name}.${ext}`), join(dir, 'Regression', `${name}.${ext}`), join(dir, 'Capability', `${name}.${ext}`)]) if (existsSync(p)) return p;
    }
  }
  return null;
}

export interface VideoRunDeps { suite?: VideoSuite; suitePath?: string; assetRoot?: string; allowIdentity?: boolean; publicMaterial?: boolean; resultsDir?: string; motion?: typeof judgeMotionRubric; concurrency?: number }

type CaseResult = { id: string; mean_score: number; pass_to_k: number; pass_at_k: number; infra_errors: number; asserts: AssertResult[]; trials: { passed: boolean; unavailable?: boolean }[]; adversarial?: boolean; unavailable?: boolean };

/** One case: its asserts, then pass^k and pass@k over its trials, as ImageEvalRunner grades an image case. */
async function runCase(c: VideoCase, clip: string, name: string, suite: VideoSuite, threshold: number, motion?: typeof judgeMotionRubric): Promise<CaseResult> {
  const results = await applyVideoAsserts(clip, c, { suite: name, allowIdentity: suite.allow_identity, publicMaterial: suite.public_material, level: 'high', seats: suite.seats, motion });
  const unavailable = results.some((r) => r.unavailable);
  const judged = results.filter((r) => isJudgedAssert(r.type));
  // A code-tier fault is a real verdict on the clip: it fails the case, and it catches an `expect: fail` one.
  const codeFault = results.some((r) => !isJudgedAssert(r.type) && !r.unavailable && r.required && !r.passed);
  const trialCount = judged[0]?.requested_trials ?? 1;
  const trialVerdicts = Array.from({ length: trialCount }, (_, t) => {
    const rows = results.map((r) => r.trials ? { ...r, ...r.trials[t], unavailable: r.trials[t]?.unavailable ?? r.unavailable, unknown: r.trials[t]?.unknown ?? r.unknown } : r);
    const trialUnavailable = rows.some((r) => r.unavailable || (r.trials && !r.trials[t]));
    // An adversarial case passes a trial only when every judged assert rejects it with an actual verdict.
    const passed = c.expect === 'fail'
      ? !trialUnavailable && (codeFault || (judged.length > 0 && judged.every((r) => { const jt = r.trials?.[t]; return jt !== undefined && !jt.unavailable && !jt.unknown && !jt.passed; })))
      : !trialUnavailable && scoreAssertions(rows, threshold).passed;
    return { passed, ...(trialUnavailable ? { unavailable: true } : {}) };
  });
  const passToK = !unavailable && trialVerdicts.every((t) => t.passed) ? 1 : 0;
  const passAtK = !unavailable && trialVerdicts.some((t) => t.passed) ? 1 : 0;
  return { id: c.id, mean_score: scoreAssertions(results, threshold).score, pass_to_k: passToK, pass_at_k: passAtK, infra_errors: unavailable ? 1 : 0, asserts: results, trials: trialVerdicts, ...(c.expect === 'fail' ? { adversarial: true } : {}), ...(unavailable ? { unavailable: true } : {}) };
}

function caseLines(c: VideoCase, r: CaseResult): string[] {
  const head = `  ${c.id}: ${r.pass_to_k ? '✅' : '❌'} ${(r.mean_score * 100).toFixed(0)}%${c.expect === 'fail' ? (r.unavailable ? ' (adversarial: ⚠️ verifier unavailable — no verdict)' : r.pass_to_k ? ' (adversarial: 🪤 caught)' : ' (adversarial: ❌ MISSED)') : ''}`;
  const seatLines = r.asserts.flatMap((a) => (a.trials ?? []).map((t, i) => {
    const panel = (t.judge?.panel ?? []).map((p) => `${p.provider} ${p.raw_score ?? '?'}/5${p.passed ? '' : '✗'}`).join(', ');
    return `     · trial ${i + 1}: ${t.unavailable ? `unavailable: ${t.reason}` : panel || t.reason}`;
  }));
  return [head, ...seatLines];
}

export async function runVideoSuite(name: string, deps: VideoRunDeps = {}): Promise<SuiteResult> {
  const fail = (summary: string, type = 'unknown', infra = 0): SuiteResult => ({ ...EMPTY_GLANCE_STATS, suite: name, type, passed: false, score: 0, pass_to_k: 0, pass_at_k: 0, summary, run_id: 'error', infra_errors: infra, verifier_unavailable: infra > 0, cases: [] });
  const evidence = Object.keys(deps).length === 0 ? captureEvidence(name) : undefined;
  const path = deps.suitePath ?? resolveSuitePath(name);
  if (!deps.suite && !path) return fail(`Suite not found: ${name}`);
  const suite = deps.suite ?? parseYaml(readFileSync(path!, 'utf-8')) as VideoSuite;
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) return fail(`Suite '${name}' has no cases`);
  const validation = validateSuite(suite as never, 'video');
  if (!validation.ok) return fail(`Invalid suite: ${validation.errors.join('; ')}`, suite.type ?? 'unknown', 1);
  const trialShape = suite.cases.flatMap((c) => { const n = new Set(c.assert.filter((a) => isJudgedAssert(a.type)).map((a) => a.trials ?? 2)); return n.size > 1 ? [`case ${c.id}: judged assertions must share one trials count`] : []; });
  if (trialShape.length) return fail(`Invalid suite: ${trialShape.join('; ')}`, suite.type ?? 'unknown', 1);
  const threshold = suite.pass_threshold ?? 0.75;
  const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const started = Date.now();
  const calibrationSuiteDirs = defaultSuiteDirs();
  const calibration = defaultJudgeLevel(name, undefined, calibrationSuiteDirs);
  const overridden = Object.keys(deps).length > 0;
  const judgeCalibrated = !overridden && calibration.calibrated;
  const base = dirname(path ?? join(process.cwd(), `${name}.yaml`));
  const assets = suite.cases.map((c) => deps.suite ? resolve(base, c.video.replace(/^~\//, `${homedir()}/`)) : resolveSuiteMedia(c.video, path!, deps.assetRoot));
  if (assets.some((p) => !p)) return fail('Suite assets must be files inside the suite directory or the operator-approved asset root.', suite.type, 1);
  const authorizedSuite = { ...suite, allow_identity: suite.allow_identity === true && (deps.suite !== undefined || deps.allowIdentity === true), public_material: suite.public_material === true && (deps.suite !== undefined || deps.publicMaterial === true) };

  const caseResults: CaseResult[] = new Array(suite.cases.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < suite.cases.length; i = next++) {
      const c = suite.cases[i]!;
      caseResults[i] = await runCase(c, assets[i]!, name, authorizedSuite, threshold, deps.motion);
      console.log(caseLines(c, caseResults[i]!).join('\n'));
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(deps.concurrency ?? MOTION_CASE_CONCURRENCY, suite.cases.length)) }, worker));

  const suiteType = suite.type ?? 'capability';
  const { meanScore, passToK, passAtK, stats, adversarial, passed: passedByScore } = imageSuiteVerdict(caseResults, threshold, suiteType);
  const infraErrors = caseResults.reduce((s, c) => s + c.infra_errors, 0);
  const verifierUnavailable = infraErrors > 0;
  const judgedCount = suite.cases.flatMap((c) => c.assert).filter((a) => isJudgedAssert(a.type)).length;
  const experiment = Object.keys(deps).length > 0;
  const provisional = provisionalReport(name, judgedCount, { resultsDir: deps.resultsDir ?? RESULTS_DIR, suiteDirs: calibrationSuiteDirs });
  if (judgedCount && !judgeCalibrated && !provisional.provisional) { provisional.provisional = true; provisional.reason = 'runtime suite or judge override is not covered by calibration'; }
  const result: SuiteResult = {
    // A video suite has no judgment layer in front of its judges, so its glance split is the empty one.
    ...EMPTY_GLANCE_STATS,
    ...(evidence ? { evidence } : {}),
    suite: name, type: suiteType, passed: !verifierUnavailable && passedByScore, score: meanScore, pass_to_k: passToK, pass_at_k: passAtK,
    summary: verifierUnavailable
      ? `verifier unavailable — ${infraErrors} video case${infraErrors === 1 ? '' : 's'} had no evaluator verdict; no verdict`
      : `video suite: pass ${(passToK * 100).toFixed(0)}%, mean ${(meanScore * 100).toFixed(1)}% ±${(stats.sem * 100).toFixed(1)}${adversarial.cases ? `, adversarial ${adversarial.caught}/${adversarial.cases} caught` : ''}`,
    run_id: runId, infra_errors: infraErrors, verifier_unavailable: verifierUnavailable,
    cases: caseResults.map((c) => ({ id: c.id, mean_score: c.mean_score, pass_to_k: c.pass_to_k, pass_at_k: c.pass_at_k, infra_errors: c.infra_errors })),
    stats, adversarial, judged_residue: undefined, agent_level: undefined, judge_level: 'vision', judge_calibrated: judgeCalibrated,
    provisional: provisional.provisional, provisional_age_days: provisional.age_days, provisional_reason: provisional.reason,
    ...calibrationProvenance(name, judgedCount > 0 && judgeCalibrated, calibrationSuiteDirs),
    duration_ms: Date.now() - started, ts: new Date().toISOString(),
  };
  invariant(result.cases.length === suite.cases.length, 'a video suite result holds one row per case before it is written');
  invariant(!(result.passed && result.verifier_unavailable), 'a video suite with no verdict on a case never reads as passed');
  const dir = join(deps.resultsDir ?? (experiment ? join(RESULTS_DIR, 'experiments') : RESULTS_DIR), name);
  mkdirSync(join(dir, runId), { recursive: true });
  writeFileSync(join(dir, runId, 'run.json'), JSON.stringify({ ...result, modality: 'video', seats: suite.seats ?? null, detail: caseResults }, null, 2));
  if (!verifierUnavailable) writeFileSync(join(dir, 'latest.json'), JSON.stringify(result, null, 2));
  if (!experiment) {
    try { const { updateSkillStates } = await import('../../skills/Assay/Tools/EvalState.ts'); updateSkillStates(name); }
    catch (e) { console.error(`  (EvalState update skipped: ${(e as Error).message})`); }
  }
  return result;
}

if (import.meta.main) {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { suite: { type: 'string', short: 's' }, 'asset-root': { type: 'string' }, 'allow-identity': { type: 'boolean' }, public: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help || !values.suite) {
    console.log('MotionSuite — video suite runner (judges watch the moving clip)\n\n  bun LIFEOS/ASSAY/MotionSuite.ts -s <suite> [--asset-root <directory>] [--allow-identity] [--public] [--json]');
    process.exit(values.help ? 0 : 1);
  }
  console.log(`\nRunning video suite: ${values.suite}\n`);
  const controls = { ...(values['asset-root'] ? { assetRoot: values['asset-root'] } : {}), ...(values['allow-identity'] ? { allowIdentity: true } : {}), ...(values.public ? { publicMaterial: true } : {}) };
  const r = await runVideoSuite(values.suite, controls);
  if (values.json) console.log(JSON.stringify(r, null, 2));
  else console.log(`\n📊 ${r.verifier_unavailable ? '⚠️ NO VERDICT' : r.passed ? '✅ PASSED' : '❌ BELOW THRESHOLD'}: ${r.suite} — ${r.summary}`);
  process.exit(r.verifier_unavailable ? 2 : r.passed ? 0 : 1);
}
