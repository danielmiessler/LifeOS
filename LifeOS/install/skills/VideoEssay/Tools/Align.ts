#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { argValue, ensureDir, isSynthesizedNarrator, readJson, resolveRunDir, runPaths, writeJson, type Post, type RunMeta, type Word } from "./Lib.ts";
import { TAKES_FILE, prepareTake, speakablePost, type TakesRecord } from "./Ingest.ts";
import { alignmentToWords, loadPronunciations, probeDuration, type Alignment } from "./Narrate.ts";
import { transcribe } from "./Transcribe.ts";

const units = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
function numberText(n: number): string {
  if (n < 20) return units[n];
  if (n < 100) return `${tens[Math.floor(n / 10)]} ${n % 10 ? numberText(n % 10) : ""}`;
  if (n < 1000) return `${units[Math.floor(n / 100)]} hundred ${n % 100 ? numberText(n % 100) : ""}`;
  if (n < 1000000) return `${numberText(Math.floor(n / 1000))} thousand ${n % 1000 ? numberText(n % 1000) : ""}`;
  return String(n);
}
export function alignmentTokens(text: string): string[] {
  return text.toLowerCase().replace(/[’‘]/g, "'").replace(/(?<=\d),(?=\d)/g, "").replace(/\b\d+(?:\.\d+)?\b/g, n => {
    const [whole, fraction] = n.split(".");
    return numberText(Number(whole)) + (fraction ? ` point ${fraction.split("").map(d => units[Number(d)]).join(" ")}` : "");
  }).replace(/'/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
}

export interface AlignmentResult { words: Word[]; total: number; coverage: number; unmatched: { p: string; i0: number; i1: number; text: string }[] }

/** Global edit alignment, including 1:2 and 2:1 token joins. Coverage counts exact normalized matches, never substitutions. */
export function alignWords(post: Post, spoken: Word[], total: number): AlignmentResult {
  const refs = post.paragraphs.flatMap(p => p.text.split(/\s+/).filter(Boolean).map((w, i) => ({ p: p.id, i, w })));
  const r = refs.flatMap((v, owner) => alignmentTokens(v.w).map(t => ({ t, owner })));
  const h = spoken.flatMap((v, owner) => alignmentTokens(v.w).map(t => ({ t, owner })));
  const width = h.length + 1;
  invariant((r.length + 1) * width <= 30000000, "alignment exceeds 30 million cells; split the input post");
  const cost = new Float64Array((r.length + 1) * width), step = new Uint8Array(cost.length);
  for (let i = 1; i <= r.length; i++) { cost[i * width] = i; step[i * width] = 1; }
  for (let j = 1; j <= h.length; j++) { cost[j] = j; step[j] = 2; }
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) {
    const k = i * width + j;
    cost[k] = cost[k - width - 1] + (r[i - 1].t === h[j - 1].t ? 0 : 1); step[k] = 3;
    const choose = (c: number, s: number) => { if (c < cost[k]) { cost[k] = c; step[k] = s; } };
    choose(cost[k - width] + 1, 1); choose(cost[k - 1] + 1, 2);
    if (j >= 2 && r[i - 1].t === h[j - 2].t + h[j - 1].t) choose(cost[k - width - 2], 4);
    if (i >= 2 && r[i - 2].t + r[i - 1].t === h[j - 1].t) choose(cost[k - 2 * width - 1], 5);
  }
  const words = spoken.map(w => ({ ...w }));
  const matchedAtoms = new Set<number>();
  let i = r.length, j = h.length;
  while (i || j) {
    const s = step[i * width + j];
    const di = s === 2 ? 0 : s === 5 ? 2 : 1, dj = s === 1 ? 0 : s === 4 ? 2 : 1;
    if (di && dj) {
      const exact = r.slice(i - di, i).map(x => x.t).join("") === h.slice(j - dj, j).map(x => x.t).join("");
      for (let a = i - di; a < i; a++) if (exact) matchedAtoms.add(a);
      const ref = refs[r[i - di].owner];
      for (let b = j - dj; b < j; b++) Object.assign(words[h[b].owner], { p: ref.p, i: ref.i });
    }
    i -= di; j -= dj;
  }
  const matched = new Set(refs.map((_, owner) => owner).filter(owner => {
    const atoms = r.map((t, k) => t.owner === owner ? k : -1).filter(k => k >= 0);
    return atoms.length > 0 && atoms.every(k => matchedAtoms.has(k));
  }));
  const unmatched: AlignmentResult["unmatched"] = [];
  refs.forEach((ref, n) => {
    if (matched.has(n)) return;
    const last = unmatched.at(-1);
    if (last?.p === ref.p && last.i1 + 1 === ref.i) { last.i1 = ref.i; last.text += ` ${ref.w}`; }
    else unmatched.push({ p: ref.p, i0: ref.i, i1: ref.i, text: ref.w });
  });
  return { words, total, coverage: matched.size / Math.max(1, refs.length), unmatched };
}

export function verifyAlignment(result: AlignmentResult): string[] {
  const problems: string[] = [];
  if (!result.words.length || !(result.total > 0)) problems.push("empty alignment");
  let last = 0;
  for (const [i, w] of result.words.entries()) {
    if (![w.s, w.e].every(Number.isFinite) || w.s < last - 0.001 || w.e < w.s || w.e > result.total + 0.001) problems.push(`word ${i}: non-monotonic or outside waveform`);
    last = w.e;
  }
  if (result.coverage < 0.95) problems.push(`coverage ${(100 * result.coverage).toFixed(2)}% below 95%`);
  return problems;
}

/**
 * A synthesized take's words on the stitched source.wav timeline: each chunk's ElevenLabs alignment shifted by where
 * the chunk starts. The take reads the spoken copy of the post (pronunciation respellings applied), so a paragraph
 * whose respelling kept its word count gets the post's own words back, timings unchanged; one whose count changed
 * ("API" → "A P I") keeps the spoken words and alignWords matches them as it would a transcript.
 */
export function takeWords(post: Post, spoken: Post, chunks: { words: Word[]; offset: number }[]): Word[] {
  const words = chunks.flatMap((c) => c.words.map((w) => ({ w: w.w, s: w.s + c.offset, e: w.e + c.offset })));
  const counts = spoken.paragraphs.map((p) => p.text.split(/\s+/).filter(Boolean).length);
  invariant(spoken.paragraphs.length === post.paragraphs.length, "the spoken post and the post have different paragraphs");
  invariant(words.length === counts.reduce((a, b) => a + b, 0), `the take aligns ${words.length} words for the spoken post's ${counts.reduce((a, b) => a + b, 0)}`);
  let k = 0;
  for (const [i, n] of counts.entries()) {
    const own = post.paragraphs[i].text.split(/\s+/).filter(Boolean);
    if (own.length === n) own.forEach((w, j) => { words[k + j].w = w; });
    k += n;
  }
  return words;
}

/** Narration duration tolerance between the take (source.wav) and the cleaned narration.wav for a synthesized run. */
export const TAKE_DURATION_TOLERANCE = 0.05;

/** What align reaches outside the run dir, injectable for tests. */
export interface AlignDeps {
  prepare?: (spoken: Post, mp3s: string[]) => Promise<{ offsets: number[] }>;
  duration?: (wav: string) => Promise<number>;
  pronunciations?: (runDir: string) => Record<string, string>;
  transcribe?: typeof transcribe;
}

/**
 * Whether Narration/words.json is current: it exists, narration.wav exists, and neither narration.wav, the takes record
 * nor the post was written after it. Align keeps a current file unless forced, so a resumed run never moves the timing.
 */
export function wordsCurrent(runDir: string): boolean {
  const paths = runPaths(runDir), words = join(paths.narration, "words.json");
  if (!existsSync(words) || !existsSync(paths.narrationWav)) return false;
  const at = statSync(words).mtimeMs;
  return [paths.narrationWav, join(paths.narration, TAKES_FILE), join(paths.source, "post.json")].every((f) => !existsSync(f) || statSync(f).mtimeMs <= at);
}

/**
 * Narration/words.json. When the file is current (wordsCurrent) and `o.force` is not set it is kept as it is and read
 * back, and the log says so. A synthesized narrator (clone, da) already has word timings from its take, and Clean keeps a
 * synthesized take's timing, so the chosen take's alignment is the answer and no speech recognition runs; the
 * narration must still be the take's length. A recording is transcribed (Transcribe.ts).
 */
export async function align(runDir: string, model?: string, deps: AlignDeps = {}, o: { force?: boolean; log?: (s: string) => void } = {}): Promise<AlignmentResult> {
  const paths = runPaths(runDir), post = readJson<Post>(join(paths.source, "post.json"));
  if (!o.force && wordsCurrent(runDir)) {
    (o.log ?? console.log)("align: Narration/words.json is newer than narration.wav, the takes record and the post, so it is kept (pass --force to rebuild it)");
    return readJson<AlignmentResult>(join(paths.narration, "words.json"));
  }
  invariant(post.paragraphs.length > 0, "cannot align an empty post");
  const duration = deps.duration ?? probeDuration;
  const total = await duration(paths.narrationWav);
  invariant(total > 0, "narration duration unavailable");
  const meta = readJson<RunMeta>(paths.meta);
  let words: Word[];
  if (isSynthesizedNarrator(meta.narrator)) {
    const takes = readJson<TakesRecord>(join(paths.narration, TAKES_FILE));
    invariant(takes.chosen?.files.length, `${TAKES_FILE} records no chosen take; re-ingest the ${meta.narrator} take`);
    const mp3s = takes.chosen.files.map((f) => join(paths.narration, f));
    const source = await duration(join(paths.narration, "source.wav"));
    invariant(Math.abs(source - total) <= TAKE_DURATION_TOLERANCE, `narration.wav (${total.toFixed(3)} s) and the take's source.wav (${source.toFixed(3)} s) differ by more than ${TAKE_DURATION_TOLERANCE} s: the take's timings no longer fit the narration`);
    const spoken = speakablePost(post, (deps.pronunciations ?? loadPronunciations)(runDir));
    const { offsets } = await (deps.prepare ?? prepareTake)(spoken, mp3s);
    invariant(offsets.length === mp3s.length, "one offset per take chunk");
    // ElevenLabs' character times can run a little past the decoded audio's end (a 131.84 s take whose last character
    // "ends" at 132.0 s), so a word is clamped to the waveform.
    words = takeWords(post, spoken, mp3s.map((mp3, k) => ({ words: alignmentToWords(readJson<Alignment>(mp3.replace(/\.mp3$/, ".align.json"))), offset: offsets[k] })))
      .map((w) => ({ ...w, s: Math.min(w.s, total), e: Math.min(w.e, total) }));
  } else {
    const t = await (deps.transcribe ?? transcribe)(paths.narrationWav, { outDir: ensureDir(join(paths.narration, "whisper")), words: true, ...(model ? { cpuModel: model } : {}) });
    console.log(`transcribed with ${t.engine} ${t.model} in ${t.seconds}s${t.cached ? " (cached)" : ""}`);
    words = t.words;
  }
  const result = alignWords(post, words, total);
  writeJson(join(paths.narration, "words.json"), result);
  return result;
}

if (import.meta.main) {
  const args = process.argv.slice(2), run = argValue(args, "--run");
  invariant(run, "usage: Align.ts --run <slug> [--verify] [--force] [--model small.en]   (--model: the CPU whisper fallback's model, recordings only; --force rebuilds a current words.json)");
  const result = await align(resolveRunDir(run), argValue(args, "--model"), {}, { force: args.includes("--force") });
  console.log(`Align coverage: ${(result.coverage * 100).toFixed(2)}%`);
  for (const s of result.unmatched) console.log(`unmatched ${s.p}[${s.i0}–${s.i1}]: ${s.text}`);
  if (args.includes("--verify")) { const problems = verifyAlignment(result); problems.forEach(p => console.error(p)); process.exit(problems.length ? 1 : 0); }
}