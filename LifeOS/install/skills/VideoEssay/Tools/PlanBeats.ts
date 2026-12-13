#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { verifyAlignment, type AlignmentResult } from "./Align.ts";
import { addedNarration, argValue, readJson, resolveRunDir, runPaths, runPicture, sentencesOf, writeJson, type Post, type RunMeta, type Script, type Timeline, type Visual, type Word } from "./Lib.ts";

export interface Plan { inserts: { paragraphs: string[]; visual: Visual; chapter?: string }[] }
/** Script.json `added`: the run's narrated sentences that are not the post's (Lib.CopyItem pointers), each with its reason; absent when there are none. */
function withAdded(post: Post): Pick<Script, "added"> {
  const added = addedNarration(post);
  return added.length ? { added } : {};
}

export function planBeats(post: Post, aligned: AlignmentResult, meta: RunMeta, plan: Plan = { inserts: [] }): { script: Script; timeline: Timeline } {
  invariant(verifyAlignment(aligned).length === 0, "alignment must pass before planning");
  const ids = post.paragraphs.map(p => p.id), words = aligned.words;
  const inserts = new Map<string, Plan["inserts"][number]>();
  for (const insert of plan.inserts) {
    invariant(insert.paragraphs.length > 0, "empty insert paragraph list");
    const indexes = insert.paragraphs.map(p => ids.indexOf(p));
    invariant(indexes.every(n => n >= 0), "insert references unknown paragraph id");
    invariant(indexes.every((n, i) => !i || n === indexes[i - 1] + 1), "insert paragraphs must be ordered and contiguous");
    for (const p of insert.paragraphs) { invariant(!inserts.has(p), `overlapping inserts at ${p}`); inserts.set(p, insert); }
  }
  const starts = ids.map(id => words.findIndex(w => w.p === id));
  invariant(starts.every((n, i) => n >= 0 && (!i || n > starts[i - 1])), "each paragraph must have ordered aligned words");
  starts[0] = 0;
  const boundary = (n: number) => n === 0 ? 0 : n >= words.length ? aligned.total : (words[n - 1].e + words[n].s) / 2;
  const groups: { a: number; b: number }[] = [];
  for (let a = 0; a < ids.length;) {
    let b = a + 1;
    while (b < ids.length) {
      if (inserts.get(ids[a]) !== inserts.get(ids[b])) break;
      // An insert is one beat for all its paragraphs: splitting it would exit and re-enter the visual mid-claim.
      if (inserts.get(ids[a])) { b++; continue; }
      if (post.paragraphs[b].heading) break;
      const current = boundary(starts[b]) - boundary(starts[a]);
      const extended = boundary(starts[b + 1] ?? words.length) - boundary(starts[a]);
      if (current >= 8 && extended > 25 || current >= 18) break;
      b++;
    }
    groups.push({ a, b }); a = b;
  }
  const timeline: Timeline = { fps: 30, gap: 0, total: aligned.total, narration: "narration.wav", beats: [] };
  const script: Script = { title: post.title, slug: meta.slug, targetMinutes: aligned.total / 60, source: { url: post.url, title: post.title, author: meta.source?.author ?? "" }, links: post.links.map(({ label, url }) => ({ label, url })), beats: [], ...withAdded(post) };
  groups.forEach(({ a, b }, n) => {
    const id = `beat-${n + 1}`, start = starts[a], end = starts[b] ?? words.length;
    const spanWords = words.slice(start, end), insert = inserts.get(ids[a]);
    const chapter = n === 0 ? post.title : insert?.chapter ?? post.paragraphs[a].heading;
    timeline.beats.push({ id, start: boundary(start), end: boundary(end), words: spanWords, chunk: "" });
    script.beats.push({ id, ...(chapter ? { chapter } : {}), narration: spanWords.map(w => w.w).join(" "), visual: insert?.visual ?? { type: "read", paragraphs: ids.slice(a, b) } });
  });
  invariant(timeline.beats[0]?.start === 0 && timeline.beats.at(-1)?.end === aligned.total, "beats must tile the whole narration");
  return { script, timeline };
}

// ---------- concept runs: one bespoke scene per storyboard beat ----------

/** A spoken moment a scene acts out (Meaning/Storyboard.json). */
export interface StoryboardMoment {
  /** 1–5 words spoken in THIS beat; resolved in order with Motion.cueOf (each after the previous moment's time). */
  cue: string;
  /** ≤ 160 chars: what appears or changes on that phrase. */
  show: string;
}
export interface StoryboardBeat {
  /** /^[a-z][a-z0-9-]{0,31}$/, unique; becomes the Script beat id and Scenes/<id>.scene.ts. */
  id: string;
  /** Anchors, contiguous in reading order: "p7" = all of paragraph p7; "p11.s2" = sentence 2 (1-based) of p11 per Lib.sentencesOf. */
  cover: string[];
  /** A chapter card opens this beat; absent on the first beat = the post title; "" = no card. */
  chapter?: string;
  /** MeaningMap claim/unit ids ("c3", "u2") the beat makes visible; ≥ 1 when Meaning/MeaningMap.json exists. */
  carries: string[];
  /** ≤ 280 chars: the idea acted out as a picture (not a restatement of the sentence). */
  concept: string;
  /** ≤ 120 chars: the visual device. */
  metaphor: string;
  /** 2–8, in spoken order. */
  moments: StoryboardMoment[];
  /** 0–8 strings, each ≤ 32 chars and ≤ 4 words; none holds 6+ consecutive words of the post. */
  onScreenText: string[];
  /** `from` must be the previous beat's id; `carry` names the element that persists. */
  continuity?: { from: string; carry: string };
}
export interface Storyboard {
  version: 1;
  /** Must equal run.json slug. */
  slug: string;
  /** ≤ 200 chars: what the post argues, one sentence. */
  thesis: string;
  /** ≤ 160 chars: the recurring visual family that ties the beats together. */
  motif: string;
  beats: StoryboardBeat[];
}

export const STORYBOARD_BEAT_ID = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The aligned words a cover anchor names, as [start, end) indexes into `words`: "p7" is every word aligned to p7, "p7.s2"
 * the words of its second sentence (Lib.sentencesOf over the paragraph's whitespace word index `i`). Throws on an anchor
 * that names nothing.
 */
export function coverWordRange(post: Post, words: readonly Word[], anchor: string): { start: number; end: number } {
  const m = /^(p[\w-]*?)(?:\.s(\d+))?$/.exec(anchor);
  if (!m) throw new Error(`cover anchor ${JSON.stringify(anchor)} is neither "p<id>" nor "p<id>.s<n>"`);
  const para = post.paragraphs.find((p) => p.id === m[1]);
  if (!para) throw new Error(`cover anchor ${anchor}: no paragraph ${m[1]} in the post`);
  let i0 = -Infinity, i1 = Infinity;
  if (m[2] !== undefined) {
    const n = Number(m[2]), sentences = sentencesOf(para.text);
    if (!(n >= 1 && n <= sentences.length)) throw new Error(`cover anchor ${anchor}: ${para.id} has ${sentences.length} sentence(s)`);
    ({ i0, i1 } = sentences[n - 1]);
  }
  let start = -1, end = -1;
  words.forEach((w, k) => { if (w.p === para.id && w.i !== undefined && w.i >= i0 && w.i <= i1) { if (start < 0) start = k; end = k + 1; } });
  if (start < 0) throw new Error(`cover anchor ${anchor}: no aligned words`);
  return { start, end };
}

/**
 * A concept run's Script and timeline from its storyboard: one beat per storyboard beat, cut at the same word midpoints
 * as planBeats (gap 0, tiling [0, total]). A beat runs from its first covered word to the next beat's first; words the
 * aligner left unmatched between them ride with the beat before. Its visual is the bespoke scene
 * `Scenes/<id>.scene.ts` with the storyboard's concept, moments and on-screen text. Chapter: absent on the first beat
 * means the post title, "" means no card, and absent elsewhere means no card.
 */
export function planConcept(post: Post, aligned: AlignmentResult, meta: RunMeta, sb: Storyboard): { script: Script; timeline: Timeline } {
  invariant(verifyAlignment(aligned).length === 0, "alignment must pass before planning");
  invariant(sb.version === 1, `Meaning/Storyboard.json is version ${String(sb.version)}; planConcept reads version 1 (Storyboard.ts normalizes a director's board)`);
  invariant(sb.beats.length > 0, "the storyboard has no beats");
  invariant(sb.slug === meta.slug, `storyboard slug ${sb.slug} ≠ run slug ${meta.slug}`);
  const words = aligned.words;
  const ids = new Set<string>();
  const ranges = sb.beats.map((b) => {
    invariant(STORYBOARD_BEAT_ID.test(b.id) && !ids.has(b.id), `storyboard beat id ${JSON.stringify(b.id)} must match ${STORYBOARD_BEAT_ID} and be unique`);
    ids.add(b.id);
    invariant(b.cover.length > 0, `${b.id}: empty cover`);
    const rs = b.cover.map((a) => coverWordRange(post, words, a));
    return { start: Math.min(...rs.map((r) => r.start)), end: Math.max(...rs.map((r) => r.end)) };
  });
  const starts = ranges.map((r, k) => (k === 0 ? 0 : r.start));
  invariant(starts.every((s, k) => !k || s > starts[k - 1]), "storyboard covers must be in reading order, each beat after the one before");
  invariant(ranges.every((r, k) => k + 1 >= ranges.length || r.end <= ranges[k + 1].start), "storyboard covers overlap");
  const boundary = (n: number) => n === 0 ? 0 : n >= words.length ? aligned.total : (words[n - 1].e + words[n].s) / 2;
  const timeline: Timeline = { fps: 30, gap: 0, total: aligned.total, narration: "narration.wav", beats: [] };
  const script: Script = { title: post.title, slug: meta.slug, targetMinutes: aligned.total / 60, source: { url: post.url, title: post.title, author: meta.source?.author ?? "" }, links: post.links.map(({ label, url }) => ({ label, url })), beats: [], ...withAdded(post) };
  sb.beats.forEach((b, k) => {
    const start = starts[k], end = starts[k + 1] ?? words.length;
    const spanWords = words.slice(start, end);
    const chapter = k === 0 ? (b.chapter === undefined ? post.title : b.chapter) : b.chapter;
    timeline.beats.push({ id: b.id, start: boundary(start), end: boundary(end), words: spanWords, chunk: "" });
    script.beats.push({ id: b.id, ...(chapter ? { chapter } : {}), narration: spanWords.map((w) => w.w).join(" "), visual: { type: "scene", module: `Scenes/${b.id}.scene.ts`, concept: b.concept, moments: b.moments.map(({ cue, show }) => ({ cue, show })), onScreenText: [...b.onScreenText] } });
  });
  invariant(timeline.beats[0]?.start === 0 && timeline.beats.at(-1)?.end === aligned.total, "beats must tile the whole narration");
  return { script, timeline };
}

if (import.meta.main) {
  const run = argValue(process.argv.slice(2), "--run");
  invariant(run, "usage: PlanBeats.ts --run <slug>");
  const dir = resolveRunDir(run), paths = runPaths(dir), planPath = join(dir, "Plan.json"), boardPath = join(dir, "Meaning", "Storyboard.json");
  const post = readJson<Post>(join(paths.source, "post.json")), aligned = readJson<AlignmentResult>(join(paths.narration, "words.json")), meta = readJson<RunMeta>(paths.meta);
  // A concept run with a storyboard plans one bespoke scene per storyboard beat; every other run plans as before.
  const concept = runPicture(dir) === "concept" && existsSync(boardPath);
  const result = concept ? planConcept(post, aligned, meta, readJson<Storyboard>(boardPath)) : planBeats(post, aligned, meta, existsSync(planPath) ? readJson<Plan>(planPath) : undefined);
  writeJson(paths.script, result.script); writeJson(paths.timeline, result.timeline);
  console.log(`✓ ${result.script.beats.length} ${concept ? "scene " : ""}beats tile [0, ${result.timeline.total.toFixed(3)}] with gap 0`);
}
