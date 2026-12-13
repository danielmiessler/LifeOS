#!/usr/bin/env bun
/**
 * Run.ts — the production orchestrator. Everything after the essay and the script is
 * deterministic, so this runs it, resuming from any stage. When the build stage passes, the finished Out/essay.mp4 gets
 * its Replay render row (pipeline VideoEssay, the run's intent: Compose.recordEssayRender), the provenance VideoEval and
 * the release gates require before they admit it under any VideoEssay intent. Each stage starts as soon as the
 * stages it depends on have passed (DEPS), so independent stages run side by side:
 *
 *   lint ─┬─ narrate ── score ─┐
 *         └─ capture ──────────┴─ build ─┬─ verify ── eval ── describe
 *                                        └─ thumbnail
 *
 *   bun Run.ts --run <slug|dir> [--picture page|concept] [--quality looks|delivery] [--from <stage>] [--to <stage>] [--force] [--captions] [--music ambient|pulse] [--accept-review-shortfall] [--polish] [--upload-pii] [--budget <stage>=<s>,…]
 *   bun Run.ts eval (--run <slug|dir> | --video <file.mp4> --intent <intent.md>) [--intent <intent.md>] [--type <catalog type id>] [--narration <file>] [--composition <hyperframes project>] [--judges auto|always|never] [--upload-pii] [--fresh]
 *
 * `eval` runs the Assay video eval set (VIDEO_EVAL_SET, skills/Assay/Tools/VideoEval.ts) on a finished render, minus the
 * checks the intent switches off with a reason under its `## Evals` section (each one written to the receipt's
 * opt_outs); a code failure, an earned judged no, or a code check that could not be measured fails it (exit 1); a judged
 * check not measured (a vendor down, or --judges never) leaves it unmeasured (exit 2), never passed. A video inside a run
 * is held to that run's own intent: --intent naming another is refused (exit 2), and so are bytes wearing the DA essay
 * badge under any intent but VideoEssay Full or Explainer, and a switch-off the intent's pipeline may not declare. It is this pipeline's `eval` stage, after verify (both write
 * Out/rendered-audio.wav and Out/whisper/, so they never run at once), and the HyperFrames seam (`render --eval`), the
 * StoryFilm verify stage and the Video intents call the same function on their own renders.
 *
 * Voice runs draw one of two pictures (run.json `picture`, Lib.runPicture; `--picture page|concept` sets it first):
 *
 * Concept (the voice default): the house engine (LIFEOS/TOOLS/HyperFrames/House) draws boards of marks and type, with
 * real things (a page passage, a prompt's text, a screenshot) shown as themselves on the words that discuss them.
 *
 *   clean ── align ── plan ── direct ── build ── verify ── eval ── describe
 *
 *   `plan` (PlanBeats.ts) writes Script.json and Narration/timeline.json from the post and its aligned words; `direct`
 *   (Director.ts) writes <run>/House/Board.json, House/Sources.json and House/sources/*.png from the script and
 *   Narration/words.json; `build` compiles the board with House/Compile.ts into House/comp (adding --sources only when
 *   Sources.json names any, so a run with none compiles as a board-only house run) and renders it with House/Render.ts at
 *   the run's --quality (delivery by default, the 4K upload master) into Out/essay.mp4. The bespoke scene path
 *   (Meaning.ts map/storyboard, AuthorScenes.ts, Build.ts scenes) is not routed.
 *
 * Page: clean → align → plan → meaning → lint → capture → build → verify → eval → describe, one
 * after another. `meaning` (Meaning.ts) directs the inserts from the post's meaning and compiles
 * Plan.json; a failed plan review stops the run unless --accept-review-shortfall; --polish adds one
 * polish round after a pass. Capture's --verify follow-up runs after capture.
 *
 * Each stage's seconds go to Out/timings.json (Timings.recordStage; a run continues Ingest's attempt only right after it,
 * Timings.continuesIngest, and otherwise begins a resumed one), and the summary prints at the end.
 *
 * Every stage runs under a wall-clock budget (STAGE_BUDGET_S; build adds the render's own limit for the video's length;
 * `--budget stage=seconds,…` overrides) as the leader of its own process group: a heartbeat line every 30 s while it
 * runs, and past its budget the stage and everything it started are stopped and the stage fails with 124.
 *
 * Every stage is idempotent and content-cached by its own tool; `--force` passes
 * through to narrate/score/capture. `score` is a no-op unless the run has a Score.json
 * or `--music <preset>` generates one. A --from/--to window treats stages outside it as done.
 * After a stage fails no new stage starts; stages already running finish (their output stays
 * cached for the resume), every failure and every stage not run is reported, and the exit code
 * is the first failing stage's. Output lines carry their stage name, since stages interleave.
 */
import { basename, join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { argValue, hasFlag, resolveRunDir, readJson, runPaths, runPicture, writeJson, type RunMeta, type RunPicture } from "./Lib.ts";
import { beginAttempt, continuesIngest, readTimings, recordStage, timingsSummary } from "./Timings.ts";
import { CHECKS, EvalRefusal, VIDEO_EVAL_SET, houseRender, inferRunDir, impliedDisables, intentEvalDisables, intentNamesEvalSet, runIntent, runVideoEval, videoTypeOf, type EvalDisable } from "../../Assay/Tools/VideoEval.ts";
import { typeSuite } from "../../../LIFEOS/TOOLS/Conveyor/Catalog.ts";
import { recordEssayRender } from "./Compose.ts";
import { recordRenderOf, type RecordRenderResult } from "../../../LIFEOS/TOOLS/lib/RenderProvenance.ts";
import { speakersFlagRefusal } from "../../../LIFEOS/TOOLS/lib/VideoRecheck.ts";

/**
 * After a stage settles: a passing build stage leaves a final Out/essay.mp4, which gets its render row now (VideoEssay,
 * the run's intent). A concept run's row also names the house composition it was rendered from (House/comp), as
 * House/Render.ts's own row does, so the newest row for the bytes still ties them to it (VideoEval.houseRender). Null for
 * every other stage or a failed build. A row that cannot be written is logged by the writer and never fails the run; the
 * eval and the gates then refuse the bytes, naming this command to re-run.
 */
export function recordBuildRender(stage: Stage, runDir: string, code: number): RecordRenderResult | null {
  if (stage !== "build" || code !== 0) return null;
  const video = runPaths(runDir).video;
  if (!existsSync(video)) return null;
  if (pipelineMode(runDir) === "concept") return recordRenderOf(video, { pipeline: "VideoEssay", intent: runIntent(runDir), composition: housePaths(runDir).comp });
  return recordEssayRender(video, runIntent(runDir));
}

/** The house engine's tools (Compile.ts, Render.ts), beside the HyperFrames seam. */
export const HOUSE_ENGINE = resolve(import.meta.dir, "../../../LIFEOS/TOOLS/HyperFrames/House");
/** The house render qualities a run may ask for: `delivery` is the 4K upload master Verify and the eval hold a render to; `looks` a quicker 1080p proof. */
export const HOUSE_QUALITIES = ["looks", "delivery"] as const;
export type HouseQuality = (typeof HOUSE_QUALITIES)[number];

/** Where a concept run's house picture lives: the director writes Board.json, Sources.json and sources/; the build compiles into comp/. */
export function housePaths(runDir: string) {
  const dir = join(runDir, "House");
  return { dir, board: join(dir, "Board.json"), sources: join(dir, "Sources.json"), comp: join(dir, "comp"), words: join(runPaths(runDir).narration, "words.json") };
}

/**
 * Whether the director's Sources.json names any source. Absent, or `{ "sources": [] }`, names none, and the build compiles
 * a board-only house run; anything else (sources, or a file that does not parse to that shape) goes to Compile, which
 * validates it and refuses a bad one by name, so a broken file is never dropped silently.
 */
export function namesSources(path: string): boolean {
  if (!existsSync(path)) return false;
  let j: unknown;
  try { j = JSON.parse(readFileSync(path, "utf8")); } catch { return true; }
  const sources = (j as { sources?: unknown } | null)?.sources;
  return !(Array.isArray(sources) && sources.length === 0);
}

export const STAGES = ["lint", "narrate", "score", "capture", "build", "verify", "eval", "thumbnail", "describe"] as const;
export const VOICE_STAGES = ["clean", "align", "plan", "meaning", "lint", "capture", "build", "verify", "eval", "describe"] as const;
export const CONCEPT_STAGES = ["clean", "align", "plan", "direct", "build", "verify", "eval", "describe"] as const;
export type Stage = (typeof STAGES)[number] | (typeof VOICE_STAGES)[number] | (typeof CONCEPT_STAGES)[number];
/** "voice" is a page-picture voice run; "concept" a concept-picture voice run, drawn by the house engine. */
export type PipelineMode = "essay" | "voice" | "concept";

/** The pipeline a run takes: essay runs are essay; a voice run takes its picture's (Lib.runPicture, concept by default). */
export function pipelineMode(runDir: string): PipelineMode {
  const metaPath = runPaths(runDir).meta;
  const mode = existsSync(metaPath) ? readJson<RunMeta>(metaPath).mode ?? "essay" : "essay";
  if (mode !== "voice") return "essay";
  return runPicture(runDir) === "concept" ? "concept" : "voice";
}

/** `--picture page|concept`: set a voice run's picture in run.json before its pipeline starts. */
export function setRunPicture(runDir: string, picture: string): RunPicture {
  invariant(picture === "page" || picture === "concept", `--picture must be page or concept, got ${JSON.stringify(picture)}`);
  const metaPath = runPaths(runDir).meta;
  invariant(existsSync(metaPath), `${metaPath} missing: ingest the run before choosing its picture`);
  const meta = readJson<RunMeta>(metaPath);
  invariant(meta.mode === "voice", `--picture applies to voice runs; ${runDir} is a ${meta.mode ?? "essay"} run`);
  if (meta.picture !== picture) writeJson(metaPath, { ...meta, picture });
  invariant(runPicture(runDir) === picture, `run.json picture did not read back as ${picture}`);
  return picture;
}

/**
 * What each stage must wait for. Essay stages wait only for the stages whose files they read;
 * voice stages each rewrite what the next one reads (Script.json, timeline.json), so they stay a chain.
 */
export const DEPS: Record<PipelineMode, Readonly<Partial<Record<Stage, readonly Stage[]>>>> = {
  essay: {
    lint: [],
    narrate: ["lint"],                      // Script.json, once lint has passed it
    score: ["narrate"],                     // timeline.json and narration.wav
    capture: ["lint"],                      // Script.json visuals only; never the narration
    build: ["narrate", "score", "capture"], // narration.wav, timeline.json, bed.wav, Assets/
    verify: ["build"],                      // the render
    // Reads Script.json, but renders inside public/runs/<slug>/thumbnail/, which Build clears when it stages. Safe beside
    // verify: verify reads Out/essay.mp4 and writes Out/{frames,review,whisper}/, rendered-audio.wav and
    // verify.json; thumbnail writes Out/thumbnail{,-320}.png. No shared file, browser or port.
    thumbnail: ["build"],
    // The Assay video eval set on the render. After verify, never beside it: it takes Verify's format, encode, detail,
    // speech and any explicitly requested PII results from Out/verify.json when they cover the same bytes.
    // Otherwise, its WER check can re-run Verify's speech check and write Out/rendered-audio.wav and Out/whisper/.
    // Eval writes Out/eval/ and its receipt.
    eval: ["verify"],
    // Reads only Script.json and timeline.json, but Out/description.md is a deliverable: a failed verify or eval must not
    // leave a fresh one. It takes under a second and the run ends with the eval anyway, so the wait costs nothing.
    describe: ["eval"],
  },
  voice: {
    clean: [], align: ["clean"], plan: ["align"], meaning: ["plan"], lint: ["meaning"],
    capture: ["lint"], build: ["capture"], verify: ["build"], eval: ["verify"], describe: ["eval"],
  },
  // A chain: plan reads the aligned words, the director reads the plan's Script.json and the words, the build its board.
  concept: {
    clean: [], align: ["clean"], plan: ["align"], direct: ["plan"], build: ["direct"], verify: ["build"], eval: ["verify"], describe: ["eval"],
  },
};

/** Stages to execute for a --from/--to window, in pipeline order. */
export function stagesFrom(from?: string, to?: string, mode: PipelineMode = "essay"): Stage[] {
  const stages: readonly Stage[] = mode === "voice" ? VOICE_STAGES : mode === "concept" ? CONCEPT_STAGES : STAGES;
  const start = from ? stages.indexOf(from as Stage) : 0;
  const end = to ? stages.indexOf(to as Stage) : stages.length - 1;
  invariant(start >= 0, `unknown stage: ${from}`);
  invariant(end >= 0, `unknown stage: ${to}`);
  invariant(start <= end, `--from ${from} is after --to ${to}`);
  return stages.slice(start, end + 1);
}

export interface StageOpts { force?: boolean; captions?: boolean; music?: string; acceptReviewShortfall?: boolean; polish?: boolean; uploadPii?: boolean; quality?: HouseQuality }
export function stageCommand(stage: Stage, runDir: string, opts: StageOpts): string[] {
  const tool = (name: string) => join(import.meta.dir, name);
  const force = opts.force ? ["--force"] : [];
  switch (stage) {
    case "clean": return ["bun", tool("Clean.ts"), "--run", runDir];
    case "align": return ["bun", tool("Align.ts"), "--run", runDir, "--verify"];
    case "plan": return ["bun", tool("PlanBeats.ts"), "--run", runDir];
    case "meaning": return ["bun", tool("Meaning.ts"), "--run", runDir, ...force, ...(opts.acceptReviewShortfall ? ["--accept-review-shortfall"] : []), ...(opts.polish ? ["--polish"] : [])];
    case "direct": {
      const paths = runPaths(runDir), post = join(paths.source, "post.json");
      const url = existsSync(post) ? readJson<{ url?: unknown }>(post).url : undefined;
      return ["bun", tool("Director.ts"), "--script", paths.script, "--words", housePaths(runDir).words, "--out", housePaths(runDir).dir, ...(typeof url === "string" && url ? ["--post-url", url] : [])];
    }
    case "lint": return ["bun", tool("ScriptLint.ts"), "--run", runDir];
    case "narrate": return ["bun", tool("Narrate.ts"), "--run", runDir, ...force];
    case "score": return ["bun", tool("Score.ts"), "--run", runDir, ...force, ...(opts.music ? ["--preset", opts.music] : [])];
    case "capture": return ["bun", tool("Capture.ts"), "--run", runDir, ...force];
    case "build": return ["bun", tool("Build.ts"), "--run", runDir, ...(opts.captions ? ["--captions"] : [])];
    case "verify": return ["bun", tool("Verify.ts"), "--run", runDir];
    case "eval": return ["bun", tool("Run.ts"), "eval", "--run", runDir, ...(opts.uploadPii ? ["--upload-pii"] : [])];
    case "thumbnail": return ["bun", tool("Thumbnail.ts"), "--run", runDir];
    case "describe": return ["bun", tool("Describe.ts"), "--run", runDir];
  }
}

/** A concept run's build: compile the director's board (and its sources, when it names any) into House/comp, then render it with its narration into Out/essay.mp4. */
export function houseBuildCommands(runDir: string, opts: StageOpts): string[][] {
  const h = housePaths(runDir), paths = runPaths(runDir);
  const quality = opts.quality ?? "delivery";
  invariant(HOUSE_QUALITIES.includes(quality), `--quality must be one of ${HOUSE_QUALITIES.join(", ")}, got ${JSON.stringify(quality)}`);
  return [
    ["bun", join(HOUSE_ENGINE, "Compile.ts"), "--board", h.board, "--words", h.words, "--out", h.comp, "--audio", paths.narrationWav, ...(namesSources(h.sources) ? ["--sources", h.sources] : [])],
    ["bun", join(HOUSE_ENGINE, "Render.ts"), "--comp", h.comp, "--audio", paths.narrationWav, "--out", paths.video, "--quality", quality],
  ];
}

/** The commands a stage runs, one after another: a concept run's build is the house compile then its render; every other stage is its one stageCommand. */
export function stageCommands(stage: Stage, runDir: string, opts: StageOpts, mode: PipelineMode): string[][] {
  return mode === "concept" && stage === "build" ? houseBuildCommands(runDir, opts) : [stageCommand(stage, runDir, opts)];
}

/**
 * Run a stage's commands in order under one shared budget: each gets what is left of it, the first non-zero exit is the
 * stage's code and nothing after it runs, and a stage whose budget is spent before a command starts fails with
 * STAGE_TIMEOUT_CODE.
 */
export async function runStageCommands(stage: Stage, cmds: readonly string[][], budgetS: number, spawn: typeof spawnStage = spawnStage): Promise<number> {
  invariant(cmds.length > 0, `stage ${stage} has no command to run`);
  const t0 = Date.now();
  for (const cmd of cmds) {
    const left = budgetS - (Date.now() - t0) / 1000;
    if (!(left > 0)) return STAGE_TIMEOUT_CODE;
    const code = await spawn(stage, cmd, { budgetS: left });
    if (code !== 0) return code;
  }
  return 0;
}

export interface StageFailure { stage: Stage; code: number }
export interface PipelineResult { code: number; failed: StageFailure[]; notRun: Stage[] }

/**
 * Run a window of stages, each as soon as its in-window dependencies have passed. `runStage`
 * resolves to the stage's exit code; a thrown error counts as exit 1. After the first failure no
 * new stage starts, and the running ones are awaited rather than killed.
 */
export async function runPipeline(stages: readonly Stage[], mode: PipelineMode, runStage: (stage: Stage) => Promise<number>, onFail: (f: StageFailure, error?: unknown) => void = () => {}): Promise<PipelineResult> {
  const window = new Set(stages);
  invariant(window.size === stages.length, `duplicate stage in window: ${stages.join(", ")}`);
  const deps = new Map<Stage, Stage[]>();
  for (const [i, s] of stages.entries()) {
    const declared = DEPS[mode][s];
    invariant(declared, `stage ${s} has no dependencies declared for ${mode} runs`);
    const inWindow = declared.filter((d) => window.has(d));
    for (const d of inWindow) invariant(stages.indexOf(d) < i, `${s} waits on ${d}, which comes after it in pipeline order`);
    deps.set(s, inWindow);
  }
  const pending: Stage[] = [...stages];
  const passed = new Set<Stage>();
  const failed: StageFailure[] = [];
  // Every stage pushes its result here the moment it settles. The loop drains ALL of them before it schedules, so a
  // failure that settled beside a success is seen before that success's dependents could start.
  const settled: { stage: Stage; code: number; error?: unknown }[] = [];
  let running = 0;
  let wake: () => void = () => {};
  for (;;) {
    if (!failed.length) {
      for (const s of pending.filter((p) => deps.get(p)!.every((d) => passed.has(d)))) {
        pending.splice(pending.indexOf(s), 1);
        running++;
        Promise.resolve().then(() => runStage(s)).then((code) => ({ stage: s, code }), (error: unknown) => ({ stage: s, code: 1, error }))
          .then((r) => { settled.push(r); wake(); });
      }
    }
    if (!running) break;
    if (!settled.length) await new Promise<void>((r) => { wake = r; });
    // One macrotask more, so stages that exited in the same instant (child exits arrive as separate events) are drained together.
    await new Promise<void>((r) => setImmediate(r));
    for (const { stage, code, error } of settled.splice(0)) {
      running--;
      if (code === 0) passed.add(stage);
      else { const f = { stage, code }; failed.push(f); onFail(f, error); }
    }
  }
  invariant(failed.length > 0 || pending.length === 0, `pipeline stalled with ${pending.join(", ")} unstarted and nothing failed`);
  return { code: failed[0]?.code ?? 0, failed, notRun: pending };
}

/**
 * Copy a child's output to ours line by line, each line prefixed with its stage name. A line ends at \n, \r\n or a
 * bare \r, so a progress line redrawn with \r comes through as it happens instead of waiting for the next newline;
 * each redraw becomes its own line, since an in-place redraw would overwrite whatever another stage printed meanwhile.
 */
export async function relay(stream: ReadableStream<Uint8Array>, prefix: string, write: (s: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  const emit = (final: boolean) => {
    const end = /\r\n|\r|\n/g;
    let from = 0;
    for (let m = end.exec(buf); m; m = end.exec(buf)) {
      // A \r as the last character may be the first half of a \r\n split across chunks: the next chunk decides.
      if (!final && m[0] === "\r" && m.index === buf.length - 1) break;
      const line = buf.slice(from, m.index);
      // An empty segment before a \r is a cursor reset, not a line; an empty one before a newline is a real blank line.
      if (line || m[0] !== "\r") write(`${prefix}${line}\n`);
      from = m.index + m[0].length;
    }
    buf = buf.slice(from);
  };
  const reader = stream.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    buf += decoder.decode(r.value, { stream: true });
    emit(false);
  }
  buf += decoder.decode();
  emit(true);
  if (buf) write(`${prefix}${buf}\n`);
}

// ---------- the Assay video eval set ----------

/**
 * The intent declaration (an intent's `## Evals` section, the set it names, the checks it switches off) is parsed in
 * skills/Assay/Tools/VideoEval.ts, which also writes every switch-off to the receipt; re-exported here for this skill's
 * callers and tests.
 */
export { VIDEO_EVAL_SET, evalsSection, intentEvalDisables, intentNamesEvalSet, type EvalDisable } from "../../Assay/Tools/VideoEval.ts";

export interface EvalSetResult { code: 0 | 1 | 2; verdict: string; report: string; receipt: string | null; disabled: EvalDisable[]; failing: string[]; unmeasured: string[]; judgedUnmeasured: string[]; ms: number }

/**
 * Run the video eval set on a finished render as `intent` declares it: every check but the ones it switches off (each
 * logged with its reason, recorded in the report and in the receipt's opt_outs), code tier first, judges only on a clean
 * code tier, memoized by the bytes each check reads. Code 1: a failed check (code, or an earned judged no) or a code
 * check that could not be measured. Code 2: nothing blocks, but a judged check was not measured (a vendor down, or
 * judges off), so the receipt reads unavailable and the video has no passing verdict. Throws when the intent does not
 * name the set or switches off a check id the set does not have; throws an EvalRefusal (IntentMismatch,
 * IntentOriginMismatch, SwitchOffRefused, ProvenanceRefused) when the video belongs to a run made for another intent,
 * wears the DA essay badge under an intent that is not VideoEssay Full or Explainer, the intent switches off a protected
 * check, or no render row says the intent's pipeline made these bytes (or ties --composition to them).
 */
export async function runEvalSet(o: { video?: string; run?: string; intent: string; judges?: "auto" | "always" | "never"; narration?: string; composition?: string; type?: string; fresh?: boolean; uploadPii?: boolean; log?: (s: string) => void }): Promise<EvalSetResult> {
  const log = o.log ?? ((s: string) => console.log(s));
  const intent = resolve(o.intent);
  if (!existsSync(intent)) throw new Error(`no intent at ${intent}`);
  const text = readFileSync(intent, "utf8");
  if (!intentNamesEvalSet(text)) throw new Error(`${intent} does not name the Assay video eval set (${VIDEO_EVAL_SET}) under "## Evals"`);
  const disabled = intentEvalDisables(text);
  const known = new Set(CHECKS.map((c) => c.id));
  const unknown = disabled.filter((d) => !known.has(d.id)).map((d) => d.id);
  if (unknown.length) throw new Error(`${basename(intent)} disables check id(s) the eval set does not have: ${unknown.join(", ")} (bun skills/Assay/Tools/VideoEval.ts list)`);
  const off = new Set(disabled.map((d) => d.id));
  // A type whose must-haves bind the PII check needs it measured, and measuring it uploads the video: say so up front.
  const typed = videoTypeOf(o.type ?? null, intent);
  if (!o.uploadPii && typed.row && typeSuite(typed.row).includes("pii")) throw new EvalRefusal(`${typed.row.id} binds the PII check, which uploads the video to the PII gate; run it again with --upload-pii`);
  const checks = o.uploadPii ? CHECKS : CHECKS.map((check) => check.id === "pii" ? {
    ...check,
    run: async () => ({ status: "unavailable" as const, detail: "PII review uploads the video. Pass --upload-pii to authorize it." }),
  } : check);
  const r = await runVideoEval({ checks, video: o.video, run: o.run, intent, narration: o.narration, composition: o.composition, type: o.type, fresh: o.fresh, judges: o.judges ?? "auto", disables: disabled, log });
  invariant(r.checks.every((c) => !off.has(c.id)), "a check the intent disabled ran anyway");
  // The receipt carries the intent's declared switch-offs plus the ones the video itself implies (VideoEval.impliedDisables), and nothing else.
  const seconds = Number(Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", r.video]).stdout.toString().trim());
  const expected = new Set([...off, ...impliedDisables(intent, seconds, o.run ? resolveRunDir(o.run) : o.video ? inferRunDir(resolve(o.video)) : null, houseRender(r.sha256, `${resolve(r.video)}.eval`) !== null).map((d) => d.id)]);
  const receipted = r.optOuts.filter((x) => x.kind === "intent-switch-off").map((x) => x.selector);
  invariant(receipted.length === expected.size && receipted.every((id) => expected.has(id)), "every switch-off is on the receipt");
  const report = JSON.parse(readFileSync(r.report, "utf8")) as { sha256?: string };
  invariant(report.sha256 === r.sha256, `the eval report at ${r.report} is not this run's`);
  const tmp = `${r.report}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...report, evalSet: VIDEO_EVAL_SET }, null, 2));
  renameSync(tmp, r.report);
  const failing = r.checks.filter((c) => c.status === "fail" || c.findings?.some((f) => f.severity === "fail")).map((c) => c.id);
  const unmeasured = r.checks.filter((c) => c.status === "unavailable" && c.tier === "code").map((c) => c.id);
  const judgedUnmeasured = r.checks.filter((c) => c.status === "unavailable" && c.tier !== "code").map((c) => c.id);
  const code = failing.length || unmeasured.length ? 1 : judgedUnmeasured.length ? 2 : 0;
  const t = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  log(`${code ? "✗" : "✓"} video eval set ${r.verdict} · code tier ${t(r.ms.code)} · judged ${t(r.ms.judged)} · total ${t(r.ms.total)}${failing.length ? ` · failing: ${failing.join(", ")}` : ""}${unmeasured.length ? ` · code checks not measured: ${unmeasured.join(", ")} (fix the input, or disable the check in the intent with its reason)` : ""}${judgedUnmeasured.length ? ` · judges not measured: ${judgedUnmeasured.join(", ")}` : ""}`);
  log(`  report: ${r.report}${r.receipt ? `\n  receipt: ${r.receipt}` : ""}`);
  return { code, verdict: r.verdict, report: r.report, receipt: r.receipt, disabled, failing, unmeasured, judgedUnmeasured, ms: r.ms.total };
}

/** `Run.ts eval …`: the eval set on a run's render or on any rendered file. Exit 0 clean, 1 blocking, 2 unmeasured, usage, or a refusal (another intent than the run's, a badge-bearing video under a non-essay intent, a disallowed switch-off). */
export async function evalMain(argv: string[]): Promise<number> {
  const retired = speakersFlagRefusal(argv);
  if (retired) { console.error(`Run.ts eval: ${retired}`); return 2; }
  const run = argValue(argv, "--run"), video = argValue(argv, "--video");
  const judges = (argValue(argv, "--judges") ?? "auto") as "auto" | "always" | "never";
  if ((!run && !video) || !["auto", "always", "never"].includes(judges)) {
    console.error("usage: Run.ts eval (--run <slug|dir> | --video <file.mp4> --intent <intent.md>) [--intent <intent.md>] [--type <catalog type id>] [--narration <file>] [--composition <hyperframes project>] [--judges auto|always|never] [--upload-pii] [--fresh]");
    return 2;
  }
  const runDir = run ? resolveRunDir(run) : video ? inferRunDir(resolve(video)) : null;
  const intent = argValue(argv, "--intent") ?? (runDir ? runIntent(runDir) ?? undefined : undefined);
  if (!intent) { console.error("Run.ts eval: name the intent the video was made for (--intent <intent.md>)"); return 2; }
  try {
    return (await runEvalSet({ run: run ? runDir! : undefined, video, intent, judges, narration: argValue(argv, "--narration"), composition: argValue(argv, "--composition"), type: argValue(argv, "--type"), fresh: hasFlag(argv, "--fresh"), uploadPii: hasFlag(argv, "--upload-pii") })).code;
  } catch (e) {
    console.error(`✗ video eval set: ${(e as Error).message}`);
    return e instanceof EvalRefusal ? 2 : 1;
  }
}

// ---------- stage budgets ----------

/**
 * Each stage's wall-clock budget, in seconds (the build stage also gets the seam's render limit, stageBudget). A stage
 * past its budget is stopped and fails with STAGE_TIMEOUT_CODE, so a hung stage costs its budget and a line naming it,
 * never a silent stall. The concept chain (clean → align → plan → direct → build → verify → eval) is sized to the
 * 600 s ingest-to-verified-mp4 bar on the reference Mac with room for load; `--budget stage=s,…` overrides any of
 * them for one run.
 */
export const STAGE_BUDGET_S: Readonly<Record<Stage, number>> = {
  clean: 180, align: 120, plan: 60, direct: 480, meaning: 900, lint: 60,
  narrate: 1200, score: 300, capture: 600, build: 240, verify: 300, eval: 600, thumbnail: 180, describe: 60,
};
/** The exit code a stage stopped for its budget records (timeout(1)'s). */
export const STAGE_TIMEOUT_CODE = 124;
/** A running stage prints a heartbeat line this often. */
export const HEARTBEAT_S = 30;
/** Seconds between SIGTERM and SIGKILL when a stage is stopped. */
const KILL_GRACE_S = 5;

/** One stage's budget for a run: STAGE_BUDGET_S (or an override), and for build plus the render's own limit (120 s + 3 s per second of video). */
export function stageBudget(stage: Stage, runDir: string, overrides: Partial<Record<Stage, number>> = {}): number {
  if (overrides[stage] !== undefined) return overrides[stage]!;
  if (stage !== "build") return STAGE_BUDGET_S[stage];
  const tl = runPaths(runDir).timeline;
  const total = existsSync(tl) ? Number(readJson<{ total?: unknown }>(tl).total) : NaN;
  return STAGE_BUDGET_S.build + 120 + 3 * Math.ceil(Number.isFinite(total) ? total : 600);
}

/** `--budget direct=600,build=900`: per-stage budget overrides in seconds. Throws on an unknown stage or a bad number. */
export function parseBudgets(arg: string | undefined): Partial<Record<Stage, number>> {
  const out: Partial<Record<Stage, number>> = {};
  for (const part of (arg ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [k, v] = part.split("=");
    invariant(k in STAGE_BUDGET_S, `--budget: unknown stage ${JSON.stringify(k)} (stages: ${Object.keys(STAGE_BUDGET_S).join(", ")})`);
    const s = Number(v);
    invariant(Number.isFinite(s) && s > 0, `--budget ${k}: seconds must be a positive number, got ${JSON.stringify(v)}`);
    out[k as Stage] = s;
  }
  return out;
}

/** Process groups of the stages running now, so an interrupted Run.ts stops them too (each stage leads its own group). */
const liveGroups = new Set<number>();
function signalGroup(pgid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pgid, sig); } catch { /* the group is gone */ }
}
/** Stop every running stage's process group (SIGTERM, then SIGKILL after the grace): Run.ts calls it when it is interrupted. */
export function stopLiveStages(): void {
  for (const g of liveGroups) signalGroup(g, "SIGTERM");
  const left = [...liveGroups];
  if (left.length) Bun.sleepSync(KILL_GRACE_S * 1000);
  for (const g of left) signalGroup(g, "SIGKILL");
}

/**
 * Run one stage's command as the leader of its own process group, its output relayed line by line under its name. A
 * heartbeat line goes out every `heartbeatS`; past `budgetS` the whole group (the stage and anything it started:
 * Chrome, a render) gets SIGTERM, then SIGKILL after a grace, the stop is logged, and the stage resolves to
 * STAGE_TIMEOUT_CODE.
 */
export async function spawnStage(stage: Stage, cmd: string[], o: { budgetS: number; heartbeatS?: number; out?: (s: string) => void; err?: (s: string) => void }): Promise<number> {
  invariant(Number.isFinite(o.budgetS) && o.budgetS > 0, `stage ${stage}: a budget is a positive number of seconds`);
  const prefix = `[${stage}] `;
  const out = o.out ?? ((s: string) => process.stdout.write(s)), err = o.err ?? ((s: string) => process.stderr.write(s));
  const t0 = Date.now();
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", detached: true });
  liveGroups.add(p.pid);
  let stopped = false;
  const heartbeat = setInterval(() => out(`${prefix}· still running: ${Math.round((Date.now() - t0) / 1000)} s of its ${o.budgetS} s budget\n`), (o.heartbeatS ?? HEARTBEAT_S) * 1000);
  let kill: ReturnType<typeof setTimeout> | undefined;
  const budget = setTimeout(() => {
    stopped = true;
    err(`✗ stage ${stage} over its ${o.budgetS} s budget: stopping it and everything it started\n`);
    signalGroup(p.pid, "SIGTERM");
    kill = setTimeout(() => signalGroup(p.pid, "SIGKILL"), KILL_GRACE_S * 1000);
  }, o.budgetS * 1000);
  try {
    const [code] = await Promise.all([p.exited, relay(p.stdout, prefix, out), relay(p.stderr, prefix, err)]);
    return stopped ? STAGE_TIMEOUT_CODE : code;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(budget);
    if (kill) clearTimeout(kill);
    // Anything the stage left in its group (a stray grandchild) goes with it.
    signalGroup(p.pid, "SIGKILL");
    liveGroups.delete(p.pid);
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "eval") process.exit(await evalMain(argv.slice(1)));
  const runArg = argValue(argv, "--run");
  const usage = "usage: Run.ts --run <slug|dir> [--picture page|concept] [--quality looks|delivery] [--from <stage>] [--to <stage>] [--force] [--captions] [--music ambient|pulse] [--accept-review-shortfall] [--polish] [--upload-pii] [--budget <stage>=<seconds>,…]";
  const picture = argValue(argv, "--picture");
  const quality = argValue(argv, "--quality") ?? "delivery";
  if (!runArg || (hasFlag(argv, "--picture") && picture !== "page" && picture !== "concept") || !(HOUSE_QUALITIES as readonly string[]).includes(quality)) { console.error(usage); process.exit(2); }
  const dir = resolveRunDir(runArg);
  const opts: StageOpts = { force: hasFlag(argv, "--force"), captions: hasFlag(argv, "--captions"), music: argValue(argv, "--music"), acceptReviewShortfall: hasFlag(argv, "--accept-review-shortfall"), polish: hasFlag(argv, "--polish"), uploadPii: hasFlag(argv, "--upload-pii"), quality: quality as HouseQuality };
  const budgets = parseBudgets(argValue(argv, "--budget"));
  // An interrupted run stops the stages it started (each leads its own process group, so the terminal's signal misses them).
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { console.error(`\n✗ ${sig}: stopping the running stages`); stopLiveStages(); process.exit(130); });
  const t0 = Date.now();
  if (picture) console.log(`run.json picture: ${setRunPicture(dir, picture)}`);
  const mode = pipelineMode(dir);
  const from = argValue(argv, "--from");
  const window = stagesFrom(from, argValue(argv, "--to"), mode);
  // A run continues the attempt Ingest began only when that attempt is fresh and holds nothing but the ingest row;
  // anything else (a --from window, a second whole run, an ingest hours ago) is its own resumed attempt.
  if (existsSync(runPaths(dir).meta) && !continuesIngest(readTimings(dir), t0, !!from)) beginAttempt(dir, { resumed: true, now: t0 });
  const timed = (stage: Stage, startedAt: number, code: number) => {
    if (existsSync(runPaths(dir).meta)) recordStage(dir, stage, { startedAt, endedAt: Date.now(), code });
  };
  const result = await runPipeline(window, mode, async (stage) => {
    console.log(`\n━━ ${stage} ━━`);
    const startedAt = Date.now();
    // House/Render.ts stages its work dir inside Out/, so a concept build needs it before the render starts.
    if (stage === "build" && mode === "concept") mkdirSync(runPaths(dir).out, { recursive: true });
    let code = await runStageCommands(stage, stageCommands(stage, dir, opts, mode), stageBudget(stage, dir, budgets));
    const row = recordBuildRender(stage, dir, code);
    if (row) console.log(row.ok ? `[build] render row written: VideoEssay ${row.sha256.slice(0, 12)}…` : `[build] no render row: ${row.why}`);
    if (code === 0 && stage === "capture" && mode === "voice") code = await spawnStage(stage, ["bun", join(import.meta.dir, "Capture.ts"), "--run", dir, "--verify"], { budgetS: stageBudget(stage, dir, budgets) });
    timed(stage, startedAt, code);
    return code;
  }, ({ stage, code }, error) => console.error(`✗ stage ${stage} failed (${code === STAGE_TIMEOUT_CODE ? `${code}: over its ${stageBudget(stage, dir, budgets)} s budget` : code})${error ? `: ${error instanceof Error ? error.message : String(error)}` : ""}`));
  console.log(`\n${timingsSummary(dir)}`);
  if (result.failed.length) {
    if (result.notRun.length) console.error(`· not run: ${result.notRun.join(", ")}`);
    console.error(`✗ run failed at ${result.failed.map((f) => f.stage).join(", ")}: nothing in ${dir}/Out is deliverable until a run passes`);
    process.exit(result.code);
  }
  console.log(`\n✓ ${mode} pipeline done in ${Math.round((Date.now() - t0) / 1000)}s → ${dir}/Out`);
}
