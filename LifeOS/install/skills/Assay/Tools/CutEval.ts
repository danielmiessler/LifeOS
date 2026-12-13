#!/usr/bin/env bun
/**
 * CutEval.ts — the cut-judgment eval: did the automated cut make the right cuts?
 *
 * VideoEval measures whether a rendered file is sound. This measures the editorial decisions before it:
 * which words the cut plan takes out, read against the video the principal actually published. A case is
 * one raw recording and its published master. Truth is recovered by aligning the published words to the
 * raw words; the candidate is today's cut plan for the raw file, at two points: automatic (approved spans)
 * and recommended (approved plus needs-review). Everything is graded by code. No model is called, except by `listen`, which asks the AudioListen
 * listener (Astra on the codex subscription) and scores its rulings; it never changes the plan.
 *
 *   bun CutEval.ts case add <name> --raw <file> --published <file>
 *   bun CutEval.ts case list
 *   bun CutEval.ts prepare <name>                  # builds both word ledgers and today's plan (long; cached)
 *   bun CutEval.ts score <name> [--json]           # scorecard against the published master
 *   bun CutEval.ts leftovers <name> [--json]       # what the plan would play, by mistake family
 *   bun CutEval.ts leftovers --plan <cutplan.json> --words <words.json> [--json]   # any plan, no case needed
 *   bun CutEval.ts ledger add --case <name> --from <s> --to <s> --expect cut|plays --quote "<words>"
 *                             --family <family> --cause transcript|finder|placement|ruling|eval
 *                             [--check replay|trials|none] [--accept recommended] [--errata <id>] [--said "<his words>"]
 *   bun CutEval.ts ledger list
 *   bun CutEval.ts ledger check [--record] [--json]   # every known moment and every case, against the last recorded run
 *   bun CutEval.ts sheet <name> [--n 12]           # a blind listening page: flagged joins mixed with unflagged controls
 *   bun CutEval.ts sheet read <labels.json>        # how often each flag family was a real mistake to his ears
 *   bun CutEval.ts listen <name> [--oracle] [--n 24] [--json] # Astra hears the whole raw recording the way the cut step does and names
 *                                                  # stumbles; each raised spot is scored against the master (hit or false alarm), with how many of
 *                                                  # the runs he cut it reached. --oracle asks cut or keep on moments picked from the master instead. Plan untouched.
 *
 * Case data (paths, known moments, the scoreboard, listening results) holds the principal's own words and lives in
 * the private USER tree; ledgers, plans and audio live in a cache. Every writer refuses a path inside a skills folder.
 * Reading the numbers: the master is this pipeline's cut plus the principal's review corrections, not an
 * independent editor's cut, so agreement on mechanical classes flatters the pipeline. The delta is the signal:
 * "left in" is what he took out that today's plan keeps, "over-cut" is what today's plan takes that he kept.
 *
 * Exit: 0 ok · 1 a known moment that passed on the last recorded run fails, or a rate rose past it · 2 usage or input error.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { CUT_CONTEXT, ListenError, STUMBLE_CONTEXT, cutAsk, listen, parseStumbles, stumbleAsk, sweepWindows, type CanaryMaker, type ListenRunner, type Stumble } from "./AudioListen";
import { randomBytes } from "node:crypto";

export class CutEvalError extends Error {}
const HERE = import.meta.dir;

// ---------------------------------------------------------------- types
export interface W { word: string; start: number; end: number }
export interface Span { start: number; end: number; status: string; cls: string; anchors: number[] }
/** The three functions the eval borrows from the cut engine, so the eval and the cutter read words the same way. */
export interface CutLib { norm(w: string): string; isFiller(w: string): boolean; alignTokens(a: string[], b: string[]): number[]; findMarkers(words: W[]): number[];
  /** The cut engine's stumble application (TightCut applyStumbles): what the cut step's listen does with a sweep. */
  applyStumbles?(heard: Array<{ offset: number; length: number; stumbles: Stumble[] }>, words: W[], spans: Span[], protect?: Array<{ start: number; end: number; label: string }>): { spans: Array<Span & { id: number }>; outcomes: Array<{ kind: string; from?: number; to?: number; quote: string }>; raised: number[]; noted: number[] } }
export type Point = "automatic" | "recommended";
export const FAMILIES = {
  shortPiece: "a kept piece under 1 s between two cuts (plays as a stutter)",
  doubledAtJoin: "the same word either side of a join",
  deadAir: "1.5 s or more with no word playing",
  edgeInWord: "a cut that takes part of a word and leaves part of it, by the ledger's timing",
  restart: "a phrase of 3 to 6 words played twice in a row",
  editMarker: "a spoken Edit marker that still plays",
} as const;
export type Family = keyof typeof FAMILIES;
export const CAUSES = ["transcript", "finder", "placement", "ruling", "eval"] as const;
export type Cause = (typeof CAUSES)[number];
const SHORT_PIECE = 1.0, DEAD_AIR = 1.5, IN_WORD = 0.08, PAUSE_DIFF = 0.5;
/** A cut edge slides only to a place the handed-over word fits within SLIDE_FIT seconds, and only when that is at
 *  least SLIDE_GAIN better than where it sits: word timings wander by a tenth of a second, a wrong take by seconds. */
const SLIDE_FIT = 0.3, SLIDE_GAIN = 0.15;

// ---------------------------------------------------------------- the cut engine's library
/** The Tools folder of the installed skill that carries the cut engine (Tools/TightCut.ts), found by that file, not by name. */
export function videoToolsDir(): string {
  const skills = join(HERE, "../..");
  const owner = readdirSync(skills, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort()
    .find((name) => existsSync(join(skills, name, "Tools", "TightCut.ts")));
  if (owner) return join(skills, owner, "Tools");
  throw new CutEvalError("the video skill's cut engine (TightCut.ts) is not installed, so there is no cut to evaluate");
}
export async function loadLib(): Promise<CutLib> {
  const dir = videoToolsDir();
  const tc = await import(join(dir, "TightCut.ts")), fc = await import(join(dir, "FillerCut.ts"));
  return { norm: fc.norm, isFiller: fc.isFiller, alignTokens: tc.alignTokens, findMarkers: tc.findMarkers, applyStumbles: tc.applyStumbles };
}

// ---------------------------------------------------------------- truth: which raw words the published video plays
export interface Truth { keep: boolean[]; map: number[]; speed: number; moved: number; substituted: number; takesSwapped: number; pubUnmatched: number; finishedSeconds: number }
const median = (xs: number[]) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

/** Aligns the published words to the raw words (global, monotonic), then settles what text alone cannot:
 *  - a cut whose edge could sit in more than one place and leave the same words (two identical takes, a repeated
 *    word): kept material sits at one steady offset from the raw on each side of a cut, so the edge goes where
 *    the words fit their side's offset;
 *  - a raw word the alignment left unmatched: kept when the published video plays about as many words there, or
 *    when almost none of the run's speech time is missing (the recognizer heard it differently or dropped it);
 *  - a passage of eight or more words that plays elsewhere in the published video: kept, counted as moved.
 *  Everything else unmatched was cut. */
export function truthFromPublished(raw: W[], pub: W[], lib: CutLib): Truth {
  const r = raw.map((w, i) => ({ n: lib.norm(w.word), i })).filter(x => x.n);
  const p = pub.map((w, i) => ({ n: lib.norm(w.word), i })).filter(x => x.n);
  const tmap = lib.alignTokens(r.map(x => x.n), p.map(x => x.n));
  const ratios: number[] = [];
  for (let k = 1; k < r.length; k++) {
    if (tmap[k] < 0 || tmap[k - 1] < 0 || tmap[k] !== tmap[k - 1] + 1) continue;
    const dr = raw[r[k].i].start - raw[r[k - 1].i].start, dp = pub[p[tmap[k]].i].start - pub[p[tmap[k - 1]].i].start;
    if (dr >= 0.15 && dr <= 1.0 && dp > 0) ratios.push(dp / dr);
  }
  const speed = ratios.length >= 20 ? median(ratios) : 1;
  const rw = (t: number) => raw[r[t].i], pw = (j: number) => pub[p[j].i];
  // A word can match by coincidence: a "the" in a cut passage finds a "the" in an insert, or the raw's last words
  // find look-alikes far down the published video. Kept material keeps the order of time: its offset from the raw
  // only grows as cuts pile up. A short run of matches whose offset falls back behind the long runs around it is a
  // coincidence and is unmatched; long runs are left alone, since a moved passage is one.
  {
    const o0 = (t: number) => raw[r[t].i].start - pub[p[tmap[t]].i].start / speed;
    const hit = tmap.map((m, t) => m >= 0 ? t : -1).filter(t => t >= 0);
    const segs: Array<{ toks: number[]; o: number }> = [];
    for (const t of hit) { const o = o0(t), l = segs[segs.length - 1]; if (l && Math.abs(o - o0(l.toks[l.toks.length - 1])) <= 0.6) l.toks.push(t); else segs.push({ toks: [t], o }); }
    for (const sg of segs) sg.o = median(sg.toks.map(o0));
    const LONG = 5;
    segs.forEach((sg, q) => {
      if (sg.toks.length >= LONG) return;
      let prev: number | null = null, next: number | null = null;
      for (let a = q - 1; a >= 0 && prev === null; a--) if (segs[a].toks.length >= LONG) prev = segs[a].o;
      for (let a = q + 1; a < segs.length && next === null; a++) if (segs[a].toks.length >= LONG) next = segs[a].o;
      if ((prev !== null && sg.o < prev - 0.75) || (next !== null && sg.o > next + 0.75)) for (const t of sg.toks) tmap[t] = -1;
    });
  }
  // Where a cut's edge could sit at more than one place and leave the same words (two identical takes, a repeated
  // "the"), text cannot say which words he kept; time can. Kept material sits at one steady offset from the raw
  // recording on each side of a cut, so the edge slides to where the handed-over word fits its side's offset best.
  const off = (t: number, j: number) => rw(t).start - pw(j).start / speed;
  const side = (from: number, dir: 1 | -1): number | null => {
    const xs: number[] = [];
    for (let t = from; t >= 0 && t < r.length && xs.length < 6; t += dir) if (tmap[t] >= 0) xs.push(off(t, tmap[t]));
    return xs.length ? median(xs) : null;
  };
  let takesSwapped = 0;
  for (let pass = 0, changed = true; changed && pass < 50; pass++) {
    changed = false;
    for (let k = 0; k < r.length;) {
      if (tmap[k] >= 0) { k++; continue; }
      let e = k; while (e < r.length && tmap[e] < 0) e++;
      while (e < r.length && r[k].n === r[e].n) {          // slide right: the first cut word takes the partner of the first kept word after
        const before = side(k - 1, -1), after = side(e + 1, 1); if (before === null || after === null) break;
        const j = tmap[e], fit = Math.abs(off(k, j) - before); if (fit > SLIDE_FIT || fit >= Math.abs(off(e, j) - after) - SLIDE_GAIN) break;
        tmap[k] = j; tmap[e] = -1; k++; e++; while (e < r.length && tmap[e] < 0) e++; changed = true; takesSwapped++;
      }
      while (k > 0 && tmap[k - 1] >= 0 && e > k && r[e - 1].n === r[k - 1].n) {   // slide left: the last cut word takes the partner of the last kept word before
        const before = side(k - 2, -1), after = side(e, 1); if (before === null || after === null) break;
        const j = tmap[k - 1], fit = Math.abs(off(e - 1, j) - after); if (fit > SLIDE_FIT || fit >= Math.abs(off(k - 1, j) - before) - SLIDE_GAIN) break;
        tmap[e - 1] = j; tmap[k - 1] = -1; k--; e--; while (k > 0 && tmap[k - 1] < 0) k--; changed = true; takesSwapped++;
      }
      k = Math.max(e, k + 1);
    }
  }
  const keepTok = tmap.map(m => m >= 0);
  const matchedPub = new Set(tmap.filter(m => m >= 0));
  const pubFree = p.map((x, j) => matchedPub.has(j) ? null : x.n);
  const grams = new Set<string>();
  for (let j = 0; j + 4 <= pubFree.length; j++) { const g = pubFree.slice(j, j + 4); if (g.every(Boolean)) grams.add(g.join(" ")); }
  let moved = 0, substituted = 0;
  for (let k = 0; k < r.length;) {
    if (keepTok[k]) { k++; continue; }
    let e = k; while (e < r.length && !keepTok[e]) e++;
    const len = e - k, left = k - 1, right = e;
    let settled = false;
    if (left >= 0 && right < r.length && tmap[left] >= 0 && tmap[right] >= 0) {
      const between = tmap[right] - tmap[left] - 1;
      const rawSpan = rw(right).start - rw(left).end, pubSpan = (pw(tmap[right]).start - pw(tmap[left]).end) / speed;
      let speech = 0; for (let q = k; q < e; q++) speech += Math.max(0, rw(q).end - rw(q).start);
      const byText = between >= Math.ceil(len * 0.5) && pubSpan >= 0.5 * rawSpan;
      const byTime = rawSpan - pubSpan <= Math.max(0.06, 0.5 * speech);
      if (byText || byTime) { for (let q = k; q < e; q++) keepTok[q] = true; substituted += len; settled = true; }
    }
    if (!settled && len >= 8) {
      let hit = 0, all = 0;
      for (let q = k; q + 4 <= e; q++) { all++; if (grams.has(r.slice(q, q + 4).map(x => x.n).join(" "))) hit++; }
      if (all && hit / all >= 0.6) { for (let q = k; q < e; q++) keepTok[q] = true; moved += len; }
    }
    k = e;
  }
  const keep = new Array<boolean>(raw.length).fill(false), map = new Array<number>(raw.length).fill(-1);
  r.forEach((x, t) => { keep[x.i] = keepTok[t]; if (tmap[t] >= 0) map[x.i] = p[tmap[t]].i; });
  // a word with no letters (a stray mark) follows the word before it
  for (let i = 0; i < raw.length; i++) if (!lib.norm(raw[i].word)) keep[i] = i > 0 ? keep[i - 1] : true;
  const hits = map.filter(m => m >= 0);
  const finishedSeconds = hits.length ? pub[Math.max(...hits)].end - pub[Math.min(...hits)].start : 0;
  return { keep, map, speed, moved, substituted, takesSwapped, pubUnmatched: p.length - matchedPub.size, finishedSeconds };
}

// ---------------------------------------------------------------- candidate: what a plan takes out
const live = (s: Span, point: Point) => s.status === "approved" || (point === "recommended" && s.status === "needs-review");
/** For each raw word, the class of the span that cuts it at this point, or null when it plays. The words a span
 *  removes are its anchors, the cutter's own record and the one its render gate reads; a span with no anchors
 *  (a tightened silence, a noise) removes quiet, and a ledger word whose timing strays into that quiet still plays.
 *  A word nearly all of whose time sits inside live cuts is gone whatever the anchors say. */
export function planCuts(raw: W[], spans: Span[], point: Point): Array<string | null> {
  const out = new Array<string | null>(raw.length).fill(null);
  const lv = spans.filter(s => live(s, point) && s.end > s.start).sort((a, b) => a.start - b.start);
  for (const s of lv) for (const a of s.anchors) if (a >= 0 && a < raw.length) out[a] ??= s.cls;
  const merged = mergedCuts(spans, point);
  raw.forEach((w, i) => {
    if (out[i] !== null) return;
    const dur = w.end - w.start; if (dur <= 0 || overlap(w.start, w.end, merged) / dur < 0.9) return;
    let best: string | null = null, bestOv = 0;
    for (const s of lv) { if (s.start > w.end) break; const ov = Math.min(w.end, s.end) - Math.max(w.start, s.start); if (ov > bestOv) { bestOv = ov; best = s.cls; } }
    out[i] = best;
  });
  return out;
}
export function mergedCuts(spans: Span[], point: Point): Array<[number, number]> {
  const xs = spans.filter(s => live(s, point) && s.end > s.start).map(s => [s.start, s.end] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const x of xs) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]); }
  return out;
}
const overlap = (a0: number, a1: number, cuts: Array<[number, number]>) => cuts.reduce((s, [c0, c1]) => s + Math.max(0, Math.min(a1, c1) - Math.max(a0, c0)), 0);

// ---------------------------------------------------------------- the scorecard
export interface Run { from: number; to: number; start: number; end: number; seconds: number; words: string; kind: string }
export interface Score {
  point: Point; finishedMinutes: number; rawMinutes: number; speed: number;
  cutRecall: number; cutPrecision: number;
  leftIn: { runs: number; seconds: number; perTenMin: number; byKind: Record<string, number> };
  overCut: { runs: number; seconds: number; perTenMin: number; byClass: Record<string, number> };
  pauses: { compared: number; medianDiff: number; looser: number; tighter: number; looserPerTenMin: number; tighterPerTenMin: number };
  worstLeftIn: Run[]; worstOverCut: Run[];
}
const round = (n: number, d = 2) => Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n;

/** Runs of neighbouring words that share one key; a change of key starts a new run. */
function runsBy(raw: W[], key: (i: number) => string | null, kind: (from: number, to: number, key: string) => string): Run[] {
  const out: Run[] = [];
  for (let i = 0; i < raw.length;) {
    const k = key(i); if (k === null) { i++; continue; }
    let e = i; while (e + 1 < raw.length && key(e + 1) === k) e++;
    out.push({ from: i, to: e, start: raw[i].start, end: raw[e].end, seconds: Math.max(0, raw[e].end - raw[i].start), words: raw.slice(i, e + 1).map(w => w.word.trim()).join(" "), kind: kind(i, e, k) });
    i = e + 1;
  }
  return out;
}

/** Reads a plan against the truth. "Left in" is a run he took out that the plan plays; "over-cut" is a run the plan
 *  takes that he kept. Rates are per 10 finished minutes, the scale of the video he published. */
export function scoreCut(raw: W[], pub: W[], truth: Truth, spans: Span[], point: Point, finishedSeconds: number, lib: CutLib): Score {
  const cuts = planCuts(raw, spans, point);
  const n = raw.map(w => lib.norm(w.word));
  const dur = (i: number) => Math.max(0, raw[i].end - raw[i].start);
  let tCut = 0, pCut = 0, both = 0;
  raw.forEach((_, i) => { const t = !truth.keep[i], c = cuts[i] !== null; if (t) tCut += dur(i); if (c) pCut += dur(i); if (t && c) both += dur(i); });
  const leftKind = (a: number, b: number) => {
    const toks = n.slice(a, b + 1).filter(Boolean);
    if (toks.every(lib.isFiller)) return "filler";
    const content = toks.filter(t => !lib.isFiller(t));
    const ahead: string[] = []; for (let i = b + 1; i < raw.length && ahead.length < Math.max(30, content.length * 2); i++) if (truth.keep[i] && n[i]) ahead.push(n[i]);
    let j = 0, found = 0; for (const t of content) { const at = ahead.indexOf(t, j); if (at >= 0) { found++; j = at + 1; } }
    if (content.length >= 2 && found / content.length >= 0.6) return "retake";
    return content.length >= 12 ? "passage" : "fragment";
  };
  const leftIn = runsBy(raw, i => !truth.keep[i] && cuts[i] === null && n[i] ? "left" : null, leftKind);
  const overCut = runsBy(raw, i => truth.keep[i] && cuts[i] !== null && n[i] ? cuts[i] : null, (_a, _b, k) => k);
  const tenMin = Math.max(finishedSeconds, 1) / 600;
  const tally = (rs: Run[]) => rs.reduce((m, x) => { m[x.kind] = (m[x.kind] ?? 0) + 1; return m; }, {} as Record<string, number>);
  // pauses: between two words both he and the plan keep, with nothing kept by either in between, how much quiet each leaves
  const merged = mergedCuts(spans, point);
  const both2 = raw.map((_, i) => i).filter(i => cuts[i] === null && truth.map[i] >= 0);
  const diffs: number[] = []; let looser = 0, tighter = 0;
  for (let q = 0; q + 1 < both2.length; q++) {
    const a = both2[q], b = both2[q + 1];
    if (truth.map[b] !== truth.map[a] + 1) continue;
    let clean = true; for (let i = a + 1; i < b && clean; i++) if (n[i] && (cuts[i] === null || truth.keep[i])) clean = false;
    if (!clean) continue;
    const rawPause = raw[b].start - raw[a].end; if (rawPause < PAUSE_DIFF) continue;
    const his = (pub[truth.map[b]].start - pub[truth.map[a]].end) / truth.speed;
    const ours = rawPause - overlap(raw[a].end, raw[b].start, merged);
    diffs.push(Math.abs(ours - his)); if (ours - his >= PAUSE_DIFF) looser++; if (his - ours >= PAUSE_DIFF) tighter++;
  }
  const worst = (rs: Run[]) => [...rs].sort((a, b) => b.seconds - a.seconds).slice(0, 8);
  return {
    point, finishedMinutes: round(finishedSeconds / 60, 1), rawMinutes: round((raw[raw.length - 1]?.end ?? 0) / 60, 1), speed: round(truth.speed, 3),
    cutRecall: round(tCut ? both / tCut : 1, 3), cutPrecision: round(pCut ? both / pCut : 1, 3),
    leftIn: { runs: leftIn.length, seconds: round(leftIn.reduce((s, x) => s + x.seconds, 0), 1), perTenMin: round(leftIn.length / tenMin), byKind: tally(leftIn) },
    overCut: { runs: overCut.length, seconds: round(overCut.reduce((s, x) => s + x.seconds, 0), 1), perTenMin: round(overCut.length / tenMin), byClass: tally(overCut) },
    pauses: { compared: diffs.length, medianDiff: round(median(diffs)), looser, tighter, looserPerTenMin: round(looser / tenMin), tighterPerTenMin: round(tighter / tenMin) },
    worstLeftIn: worst(leftIn), worstOverCut: worst(overCut),
  };
}

// ---------------------------------------------------------------- leftovers: what the plan would play
export interface Flag { family: Family; at: number; out: number; words: string }
export interface Leftovers { point: Point; playedMinutes: number; flags: Flag[]; counts: Record<Family, number>; perTenMin: Record<Family, number> }
/** Sweeps what a plan plays for the kinds of mistake a cut makes. Every flag is a place to listen, read from the
 *  ledger's words and times; how often each family is a real mistake is what the listening sheet measures. */
export function leftovers(raw: W[], spans: Span[], point: Point, lib: CutLib): Leftovers {
  const merged = mergedCuts(spans, point), cuts = planCuts(raw, spans, point);
  const outT = (t: number) => t - merged.reduce((s, [c0, c1]) => s + Math.max(0, Math.min(t, c1) - c0), 0);
  const played = raw.map((w, i) => ({ w, i, n: lib.norm(w.word) })).filter(x => cuts[x.i] === null && x.n);
  const flags: Flag[] = [];
  const flag = (family: Family, at: number, words: string) => flags.push({ family, at: round(at), out: round(outT(at)), words });
  for (let k = 0; k + 1 < merged.length; k++) {
    const a = merged[k][1], b = merged[k + 1][0];
    if (b - a <= 0 || b - a >= SHORT_PIECE) continue;
    const inside = played.filter(x => x.w.start >= a - 0.02 && x.w.end <= b + 0.02);
    if (inside.length) flag("shortPiece", a, inside.map(x => x.w.word.trim()).join(" "));
  }
  for (let k = 0; k + 1 < played.length; k++) {
    const a = played[k], b = played[k + 1];
    // a join took words out between them: the double is the cut's doing, where words doubled as spoken are not
    if (b.i > a.i + 1 && a.n === b.n && !lib.isFiller(a.n)) flag("doubledAtJoin", a.w.end, a.w.word.trim() + " ‖ " + b.w.word.trim());
    const quiet = outT(b.w.start) - outT(a.w.end);
    if (quiet >= DEAD_AIR) flag("deadAir", a.w.end, a.w.word.trim() + " … " + b.w.word.trim() + " (" + quiet.toFixed(1) + " s)");
  }
  // an edge inside a word: the live cuts take part of it and leave part of it, whichever side of half that falls
  raw.forEach(w => {
    const d = w.end - w.start; if (d <= 2 * IN_WORD || !lib.norm(w.word) || lib.isFiller(lib.norm(w.word))) return;
    const ov = overlap(w.start, w.end, merged);
    if (ov > IN_WORD && ov < d - IN_WORD) flag("edgeInWord", w.start, w.word.trim());
  });
  const playedOut = played.map(x => ({ word: x.w.word, start: outT(x.w.start), end: outT(x.w.end) }));
  for (const m of lib.findMarkers(playedOut)) flag("editMarker", played[m].w.start, played[m].w.word.trim());
  const toks = played.map(x => x.n);
  for (let i = 0; i < toks.length;) {
    let hit = 0;
    for (let len = 6; len >= 3 && !hit; len--) {
      if (i + 2 * len > toks.length) continue;
      const a = toks.slice(i, i + len);
      if (a.every(lib.isFiller)) continue;
      if (a.every((t, q) => t === toks[i + len + q])) hit = len;
    }
    if (hit) { flag("restart", played[i].w.start, played.slice(i, i + 2 * hit).map(x => x.w.word.trim()).join(" ")); i += hit; } else i++;
  }
  const playedSeconds = outT(raw[raw.length - 1]?.end ?? 0), tenMin = Math.max(playedSeconds, 1) / 600;
  const counts = Object.fromEntries(Object.keys(FAMILIES).map(f => [f, flags.filter(x => x.family === f).length])) as Record<Family, number>;
  const perTenMin = Object.fromEntries(Object.entries(counts).map(([f, c]) => [f, round(c / tenMin)])) as Record<Family, number>;
  return { point, playedMinutes: round(playedSeconds / 60, 1), flags: flags.sort((a, b) => a.at - b.at), counts, perTenMin };
}

// ---------------------------------------------------------------- known moments
export interface Moment {
  id: string; case: string; from: number; to: number; expect: "cut" | "plays"; accept?: "recommended";
  quote: string; family: string; cause: Cause; check: "replay" | "trials" | "none";
  reported: { date: string; said?: string; errata?: string };
  class?: { count: number; perTenMin: number; at: string };
  retired?: { date: string; reason: string };
}
/** A mistake the model's ruling made cannot be checked by replaying today's code: the replay passes only when
 *  code overrides the ruling. It is checked by model passes (trials) or carries no check. */
export function validateMoment(m: Moment): void {
  invariant(m.id && m.case, "a known moment needs an id and a case");
  invariant(Number.isFinite(m.from) && Number.isFinite(m.to) && m.to > m.from, "moment " + m.id + ": --to must come after --from (raw seconds)");
  invariant(m.expect === "cut" || m.expect === "plays", "moment " + m.id + ": --expect is cut or plays");
  invariant((CAUSES as readonly string[]).includes(m.cause), "moment " + m.id + ": --cause is one of " + CAUSES.join(", "));
  invariant(!(m.cause === "ruling" && m.check === "replay"), "moment " + m.id + ": a ruling mistake is checked by trials, never by replay");
}
export interface MomentResult { id: string; pass: boolean | null; detail: string }
export function checkMoment(m: Moment, raw: W[], spans: Span[], lib: CutLib): MomentResult {
  if (m.retired) return { id: m.id, pass: null, detail: "retired: " + m.retired.reason };
  if (m.check !== "replay") return { id: m.id, pass: null, detail: m.check === "trials" ? "needs model passes" : "no check" };
  if (m.cause === "ruling") return { id: m.id, pass: null, detail: "a ruling mistake is never checked by replay" };
  const point: Point = m.expect === "cut" && m.accept === "recommended" ? "recommended" : "automatic";
  const cuts = planCuts(raw, spans, point);
  const idx = raw.map((_, i) => i).filter(i => { const mid = (raw[i].start + raw[i].end) / 2; return mid >= m.from && mid <= m.to && lib.norm(raw[i].word); });
  if (!idx.length) return { id: m.id, pass: false, detail: "no ledger word in " + m.from + "–" + m.to + " s" };
  const played = idx.filter(i => cuts[i] === null), text = (xs: number[]) => xs.map(i => raw[i].word.trim()).join(" ");
  if (m.expect === "cut") return played.length ? { id: m.id, pass: false, detail: "still plays: " + text(played) } : { id: m.id, pass: true, detail: "cut (" + point + ")" };
  const gone = idx.filter(i => cuts[i] !== null);
  return gone.length ? { id: m.id, pass: false, detail: "taken out: " + text(gone) } : { id: m.id, pass: true, detail: "plays" };
}

// ---------------------------------------------------------------- stores
export function dataDir(): string {
  if (process.env.LIFEOS_CUTEVAL_DATA) return process.env.LIFEOS_CUTEVAL_DATA;
  return join(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS", basename(dirname(videoToolsDir())), "CutEval");
}
export function cacheDir(): string {
  return process.env.LIFEOS_CUTEVAL_CACHE ?? (process.platform === "darwin" ? join(homedir(), "Library/Caches/lifeos/cuteval") : join(homedir(), ".cache/lifeos/cuteval"));
}
/** Case data holds the principal's own words. It is never written inside a skills folder, which is what ships. */
export function assertPrivate(path: string): void {
  const full = resolve(path);
  // a symlink at the target itself would carry the write wherever it points, even to a file that does not exist yet
  let link = false; try { link = lstatSync(full).isSymbolicLink(); } catch { /* not there yet */ }
  invariant(!link, "refusing to write case data through a symlink: " + path);
  let probe = full; while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const real = join(realpathSync(probe), full.slice(probe.length)), skills = realpathSync(resolve(HERE, "../.."));
  invariant(real !== skills && !real.startsWith(skills + "/") && !real.split("/").includes("skills"), "refusing to write case data inside a skills folder: " + path);
}
function writePrivate(path: string, text: string, append = false): void {
  assertPrivate(path); mkdirSync(dirname(path), { recursive: true });
  if (append) appendFileSync(path, text); else writeFileSync(path, text);
}
export interface Case { raw: string; published: string; added: string }
const casesPath = () => join(dataDir(), "cases.json"), momentsPath = () => join(dataDir(), "moments.jsonl"), boardPath = () => join(dataDir(), "scoreboard.jsonl");
export function readCases(): Record<string, Case> { return existsSync(casesPath()) ? JSON.parse(readFileSync(casesPath(), "utf8")).cases ?? {} : {}; }
const readJsonl = <T>(p: string): T[] => existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as T) : [];
export const readMoments = () => readJsonl<Moment>(momentsPath());

function workDir(name: string, side: "raw" | "published"): string | null {
  const d = join(cacheDir(), name, side); if (!existsSync(d)) return null;
  const w = readdirSync(d).find(f => f.startsWith(".tightcut-") && existsSync(join(d, f, "words.json")));
  return w ? join(d, w) : null;
}
export interface Prepared { raw: W[]; pub: W[]; spans: Span[]; finishedSeconds: number; rawFile: string; planHash: string; protect?: Array<{ start: number; end: number; label: string }> }
export async function loadPrepared(name: string): Promise<Prepared> {
  const c = readCases()[name]; if (!c) throw new CutEvalError("no case named " + name + " (see: CutEval.ts case list)");
  const rw = workDir(name, "raw"), pw = workDir(name, "published");
  if (!rw || !pw || !existsSync(join(rw, "cutplan.json"))) throw new CutEvalError("case " + name + " is not prepared: run CutEval.ts prepare " + name);
  const pubLedger = JSON.parse(readFileSync(join(pw, "words.json"), "utf8")), plan = JSON.parse(readFileSync(join(rw, "cutplan.json"), "utf8"));
  // The cutter plans on word starts snapped to where the voice begins (the recognizer times a word after a pause
  // across the pause). The eval reads the same times, or a tightened pause would look like a clipped word.
  const dir = videoToolsDir(), tc = await import(join(dir, "TightCut.ts")), fc = await import(join(dir, "FillerCut.ts"));
  const snapped = (work: string, words: W[]): W[] => { const wav = join(work, "in", "audio16k.wav"); return existsSync(wav) ? tc.snapLedger(words, new fc.Pcm(wav)) : words; };
  return { raw: snapped(rw, JSON.parse(readFileSync(join(rw, "words.json"), "utf8")).words as W[]), pub: snapped(pw, pubLedger.words as W[]), spans: plan.spans as Span[], finishedSeconds: pubLedger.duration, rawFile: c.raw, planHash: plan.hash, protect: plan.protect ?? [] };
}
function prepare(name: string): void {
  const c = readCases()[name]; if (!c) throw new CutEvalError("no case named " + name);
  const tc = join(videoToolsDir(), "TightCut.ts");
  for (const [side, file] of [["raw", c.raw], ["published", c.published]] as const) {
    if (!existsSync(file)) throw new CutEvalError(side + " file is missing: " + file);
    const out = join(cacheDir(), name, side); mkdirSync(out, { recursive: true });
    const ext = file.slice(file.lastIndexOf("."));
    console.log("preparing " + side + " (ledger" + (side === "raw" ? " and today's plan" : "") + "): " + basename(file));
    execFileSync("bun", [tc, file, "--out", join(out, "out" + ext), "--plan-only"], { stdio: "inherit" });
  }
}

// ---------------------------------------------------------------- the scoreboard
export interface BoardRow { at: string; commit: string | null; cases: Record<string, { planHash: string; automatic: Score; recommended: Score; leftovers: Record<Family, number>; moments: { pass: number; fail: number; failed: string[]; results?: Record<string, boolean> } }> }
const slim = (s: Score): Score => ({ ...s, worstLeftIn: [], worstOverCut: [] });
function commitOf(): string | null { try { return execFileSync("git", ["-C", HERE, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } }
/** A known moment that fails without ever having passed on the record is an open mistake: work to do, shown on
 *  every run, never a regression. */
export function openMoments(prev: BoardRow | undefined, now: BoardRow): string[] {
  return Object.entries(now.cases).flatMap(([name, c]) => c.moments.failed.filter(id => prev?.cases[name]?.moments.results?.[id] !== true).map(id => name + ": " + id));
}
/** What got worse since the last recorded run: a known moment that passed then and fails now, or a rate that rose
 *  by more than the floor a transcript's noise can move it. */
export function regressions(prev: BoardRow | undefined, now: BoardRow, floor = 0.1): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(now.cases)) {
    for (const id of c.moments.failed) if (prev?.cases[name]?.moments.results?.[id] === true) out.push(name + ": known moment " + id + " passed on the last recorded run and fails now");
    const p = prev?.cases[name]; if (!p) continue;
    const pairs: Array<[string, number, number]> = [
      ["over-cut per 10 min", p.automatic.overCut.perTenMin, c.automatic.overCut.perTenMin],
      ["left in per 10 min", p.recommended.leftIn.perTenMin, c.recommended.leftIn.perTenMin],
      ...(Object.keys(FAMILIES) as Family[]).map(f => [f + " per 10 min", p.leftovers[f] ?? 0, c.leftovers[f] ?? 0] as [string, number, number]),
    ];
    for (const [label, was, is] of pairs) if (is > was + Math.max(floor, was * 0.1)) out.push(name + ": " + label + " rose " + was + " → " + is);
  }
  return out;
}

// ---------------------------------------------------------------- the listening sheet
const sha8 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
/** Today's date where the principal is, never UTC's. */
const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
/** A small deterministic generator, so a sheet's choice of controls and its order are reproducible from its id. */
export function seeded(seed: string): () => number { let h = parseInt(sha8(seed), 16) || 1; return () => { h ^= h << 13; h >>>= 0; h ^= h >> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; }; }
const CONTROL_CLEAR = 4;
export interface SheetItem { clip: string; family: Family | "control"; at: number; words: string }
/** Picks flagged joins and as many unflagged joins as controls, in one shuffled order with neutral clip names. */
export function pickSheet(flags: Flag[], controlAts: number[], n: number, seed: string): SheetItem[] {
  const rnd = seeded(seed), shuffle = <T>(xs: T[]) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const fams = [...new Set(flags.map(f => f.family))], per = Math.max(1, Math.floor(n / Math.max(1, fams.length)));
  const picked = fams.flatMap(f => shuffle(flags.filter(x => x.family === f)).slice(0, per)).slice(0, n);
  const near = (t: number) => flags.some(f => Math.abs(f.at - t) < CONTROL_CLEAR);
  const controls = shuffle(controlAts.filter(t => !near(t))).slice(0, picked.length);
  const all = shuffle<Omit<SheetItem, "clip">>([...picked.map(f => ({ family: f.family as SheetItem["family"], at: f.at, words: f.words })), ...controls.map(t => ({ family: "control" as const, at: t, words: "" }))]);
  return all.map((x, i) => ({ clip: "clip-" + String(i + 1).padStart(2, "0"), ...x }));
}
/** How often each flag family was a real mistake to the listener; the controls say how often an unflagged join is one. */
export function sheetPrecision(items: SheetItem[], labels: Record<string, string>): Record<string, { mistake: number; fine: number; unsure: number; precision: number | null }> {
  const out: Record<string, { mistake: number; fine: number; unsure: number; precision: number | null }> = {};
  for (const it of items) {
    const v = labels[it.clip]; if (!v) continue;
    const o = (out[it.family] ??= { mistake: 0, fine: 0, unsure: 0, precision: null });
    if (v === "mistake") o.mistake++; else if (v === "fine") o.fine++; else o.unsure++;
  }
  for (const o of Object.values(out)) o.precision = o.mistake + o.fine ? round(o.mistake / (o.mistake + o.fine), 2) : null;
  return out;
}
/** The raw stretches that play in the pad seconds either side of a spot, with the live cuts taken out: what the
 *  listener would hear around it. A spot inside a cut is heard from the cut's two edges. */
export function playedWindow(at: number, merged: Array<[number, number]>, pad: number, duration: number): Array<[number, number]> {
  const inCut = merged.find(([c0, c1]) => at > c0 && at < c1);
  const back: Array<[number, number]> = []; let need = pad, t = inCut ? inCut[0] : at;
  for (let k = merged.length - 1; k >= -1 && need > 1e-9; k--) {
    const edge = k >= 0 ? merged[k][1] : 0; if (k >= 0 && merged[k][0] >= t) continue;
    const from = Math.max(Math.min(edge, t), t - need); if (t > from) { back.unshift([from, t]); need -= t - from; }
    if (k >= 0) t = Math.min(t, merged[k][0]);
  }
  const fwd: Array<[number, number]> = []; need = pad; t = inCut ? inCut[1] : at;
  for (let k = 0; k <= merged.length && need > 1e-9; k++) {
    const edge = k < merged.length ? merged[k][0] : duration; if (k < merged.length && merged[k][1] <= t) continue;
    const to = Math.min(Math.max(edge, t), t + need); if (to > t) { fwd.push([t, to]); need -= to - t; }
    if (k < merged.length) t = Math.max(t, merged[k][1]);
  }
  const all = [...back, ...fwd].filter(([a, b]) => b - a > 0.01), out: Array<[number, number]> = [];
  for (const s of all) { const l = out[out.length - 1]; if (l && Math.abs(l[1] - s[0]) < 1e-6) l[1] = s[1]; else out.push([s[0], s[1]]); }
  return out;
}
function clipAudio(rawFile: string, at: number, merged: Array<[number, number]>, duration: number, pad = 3): string | null {
  const keeps = playedWindow(at, merged, pad, duration); if (!keeps.length) return null;
  const t0 = Math.max(0, keeps[0][0] - 0.5), rel = (x: number) => (x - t0).toFixed(3);
  const filter = keeps.map(([a, b], i) => "[0:a]atrim=" + rel(a) + ":" + rel(b) + ",asetpts=PTS-STARTPTS[a" + i + "]").join(";") + ";" + keeps.map((_, i) => "[a" + i + "]").join("") + "concat=n=" + keeps.length + ":v=0:a=1[o]";
  return execFileSync("ffmpeg", ["-v", "error", "-ss", String(t0), "-to", String(keeps[keeps.length - 1][1] + 0.5), "-i", rawFile, "-filter_complex", filter, "-map", "[o]", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", "-f", "mp3", "-"], { maxBuffer: 64 * 1024 * 1024 }).toString("base64");
}
export function sheetHtml(id: string, clips: Array<{ clip: string; b64: string }>): string {
  const rows = clips.map(c => '<section data-clip="' + c.clip + '"><h2>' + c.clip.replace("clip-", "Clip ") + '</h2><audio controls preload="none" src="data:audio/mpeg;base64,' + c.b64 + '"></audio><div class="b"><button data-v="mistake">Mistake</button><button data-v="fine">Fine</button><button data-v="unsure">Unsure</button></div></section>').join("\n");
  return '<!doctype html><meta charset="utf-8"><title>Listening sheet ' + id + '</title><style>body{font:16px/1.5 system-ui;max-width:720px;margin:40px auto;padding:0 20px;background:#111;color:#eee}section{border:1px solid #333;border-radius:10px;padding:14px 18px;margin:14px 0}h1{font-size:22px}h2{font-size:15px;margin:0 0 8px}audio{width:100%}.b{margin-top:10px;display:flex;gap:8px}button{font:inherit;padding:6px 14px;border-radius:8px;border:1px solid #555;background:#222;color:#eee;cursor:pointer}button.on{background:#3b82f6;border-color:#3b82f6}#save{margin:20px 0;padding:10px 18px}</style>'
    + '<h1>Listening sheet</h1><p>Each clip plays a few seconds around one cut, as the cut would sound. Mark it a mistake if you hear one: a clipped word, a stutter, a doubled word, dead air, a retake left in. Some clips are ordinary cuts.</p>' + rows
    + '<button id="save">Download labels</button><script>const L={};document.querySelectorAll("section").forEach(s=>s.querySelectorAll("button").forEach(b=>b.onclick=()=>{L[s.dataset.clip]=b.dataset.v;s.querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));}));document.getElementById("save").onclick=()=>{const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([JSON.stringify({sheet:"' + id + '",labels:L},null,1)],{type:"application/json"}));a.download="' + id + '.labels.json";a.click();};</script>';
}

// ---------------------------------------------------------------- listen: an independent pair of ears (Assay ISA F-listen)
export interface ListenItem { id: string; source: "left-in" | "review" | "control"; from: number; to: number; start: number; end: number; words: string; truth: "cut" | "keep" }
/** What the cut step's listen did on a case, scored against the master: the stumbles it named, the review spots it
 *  raised, how many sit on words he cut (hits) or only on words he kept (false alarms), and how many of the runs he cut
 *  that the plan plays it raised a spot on. */
export interface SweepScore { named: number; raised: number; hits: number; falseAlarms: number; noted: number; cutAlready: number; unplaced: number; leftInRuns: number; leftInHit: number;
  spots: Array<{ from: number; to: number; start: number; words: string; quote: string; hit: boolean }> }
export interface ListenTally { cutItems: number; caught: number; keepItems: number; falseAlarms: number; catchRate: number | null; falseAlarmRate: number | null }

/** Blind items for a listener, labelled from the published master: runs he cut that the automatic plan plays (cut),
 *  needs-review word spans (cut when he cut at least half the words the clip plays between its first and last anchor),
 *  and short runs both keep (keep). n is the total: half marked items at most, the rest controls. */
export function listenItems(raw: W[], truth: Truth, spans: Span[], lib: CutLib, n = 24, seed = "listen"): ListenItem[] {
  const cuts = planCuts(raw, spans, "automatic"), norm = raw.map(w => lib.norm(w.word));
  const mk = (source: ListenItem["source"], from: number, to: number, t: ListenItem["truth"]): ListenItem =>
    ({ id: "", source, from, to, start: raw[from].start, end: raw[to].end, words: raw.slice(from, to + 1).map(w => w.word.trim()).join(" "), truth: t });
  const review = spans.filter(s => s.status === "needs-review" && s.anchors.length && s.anchors.every(a => a >= 0 && a < raw.length)).map(s => {
    const a = Math.min(...s.anchors), b = Math.max(...s.anchors), said = Array.from({ length: b - a + 1 }, (_, k) => a + k).filter(i => norm[i]);
    const cutN = said.filter(i => !truth.keep[i]).length;
    return mk("review", a, b, said.length && cutN * 2 >= said.length ? "cut" : "keep");
  });
  const left = runsBy(raw, i => !truth.keep[i] && cuts[i] === null && norm[i] ? "left" : null, () => "left")
    .filter(r => !review.some(v => v.from <= r.from && r.to <= v.to)).map(r => mk("left-in", r.from, r.to, "cut"));
  const shuffle = <T,>(xs: T[], tag: string) => { const r = seeded(seed + "|" + tag), a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const marked = shuffle([...review, ...left], "marked").slice(0, Math.ceil(n / 2)), want = Math.min(marked.length, n - marked.length);
  const near = new Set([...review, ...left].flatMap(x => Array.from({ length: x.to - x.from + 5 }, (_, k) => x.from - 2 + k)));
  const ok = (i: number) => i >= 0 && i < raw.length && truth.keep[i] && cuts[i] === null && !!norm[i] && !near.has(i);
  const controls: ListenItem[] = [], used = new Set<number>(), r = seeded(seed + "|controls");
  for (let tries = 0; controls.length < want && tries < 50 * Math.max(1, want); tries++) {
    const a = Math.floor(r() * raw.length), len = 1 + Math.floor(r() * 4), b = a + len - 1;
    let fine = true; for (let i = a - 1; i <= b + 1 && fine; i++) if (i >= a && i <= b ? !ok(i) : used.has(i)) fine = false;
    if (!fine) continue;
    for (let i = a; i <= b; i++) used.add(i);
    controls.push(mk("control", a, b, "keep"));
  }
  return shuffle([...marked, ...controls], "order").map((x, k) => ({ ...x, id: "i" + String(k + 1).padStart(2, "0") }));
}

/** Scores a sweep the way the cut step runs it (TightCut plan --listen): the cut engine's own applyStumbles, in order,
 *  against the plan, and each span it raises labelled from the master. Pure. */
export function scoreSweep(raw: W[], truth: Truth, spans: Span[], lib: CutLib, heard: Array<{ offset: number; length: number; stumbles: Stumble[] }>, protect: Array<{ start: number; end: number; label: string }> = []): SweepScore {
  if (!lib.applyStumbles) throw new CutEvalError("the installed cut engine has no stumble application (TightCut applyStumbles), so the cut step's listen cannot be measured");
  const norm = raw.map(w => lib.norm(w.word)), cuts = planCuts(raw, spans, "automatic");
  const withIds = spans.map((s, i) => ({ id: i + 1, ...s, words: [], prev: "", next: "", reason: "" })) as never;
  const r = lib.applyStumbles(heard, raw, withIds, protect);
  const s: SweepScore = { named: r.outcomes.length, raised: 0, hits: 0, falseAlarms: 0, noted: r.outcomes.filter(o => o.kind === "note").length, cutAlready: r.outcomes.filter(o => o.kind === "cut-already").length, unplaced: r.outcomes.filter(o => o.kind === "unplaced" || o.kind === "protected").length, leftInRuns: 0, leftInHit: 0, spots: [] };
  for (const o of r.outcomes) {
    if (o.kind !== "raise" || o.from === undefined || o.to === undefined) continue;
    const hit = Array.from({ length: o.to - o.from + 1 }, (_, k) => o.from! + k).some(i => norm[i] && !truth.keep[i]);
    s.raised++; if (hit) s.hits++; else s.falseAlarms++;
    s.spots.push({ from: o.from, to: o.to, start: raw[o.from].start, words: raw.slice(o.from, o.to + 1).map(w => w.word.trim()).join(" "), quote: o.quote, hit });
  }
  const left = runsBy(raw, i => !truth.keep[i] && cuts[i] === null && norm[i] ? "left" : null, () => "left");
  s.leftInRuns = left.length; s.leftInHit = left.filter(x => s.spots.some(y => y.from <= x.to && x.from <= y.to)).length;
  return s;
}

export function listenScore(items: ListenItem[], verdicts: Array<{ id: string; verdict: string }>): { all: ListenTally; bySource: Record<string, ListenTally> } {
  const said = new Map(verdicts.map(v => [v.id, v.verdict]));
  const tally = (xs: ListenItem[]): ListenTally => {
    const cut = xs.filter(x => x.truth === "cut"), keep = xs.filter(x => x.truth === "keep");
    const caught = cut.filter(x => said.get(x.id) === "cut").length, falseAlarms = keep.filter(x => said.get(x.id) === "cut").length;
    return { cutItems: cut.length, caught, keepItems: keep.length, falseAlarms, catchRate: cut.length ? round(caught / cut.length, 3) : null, falseAlarmRate: keep.length ? round(falseAlarms / keep.length, 3) : null };
  };
  const bySource: Record<string, ListenTally> = {};
  for (const s of ["left-in", "review", "control"]) { const xs = items.filter(x => x.source === s); if (xs.length) bySource[s] = tally(xs); }
  return { all: tally(items), bySource };
}

/** Cuts a few seconds of raw audio around an item into its own file. */
function listenClip(rawFile: string, start: number, end: number, out: string, pad = 3): number {
  const t0 = Math.max(0, start - pad);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(t0), "-to", String(end + pad), "-i", rawFile, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", out]);
  return t0;
}

/** The cut step's listen, measured: the listener hears the raw recording the way TightCut plan --listen does (whole, in
 *  stretches of at most 10 minutes) and its stumbles are scored (scoreSweep). Reads the plan, never changes it. */
export async function runSweep(p: Prepared, lib: CutLib, o: { seconds?: number; runner?: ListenRunner; canary?: CanaryMaker; clip?: (rawFile: string, start: number, end: number, out: string) => void } = {}) {
  // the cut step sweeps the input's own duration (TightCut plan.duration), so the measurement does too
  const seconds = o.seconds ?? Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p.rawFile]).toString().trim());
  const truth = truthFromPublished(p.raw, p.pub, lib), windows = sweepWindows(seconds);
  if (!windows.length) throw new CutEvalError("nothing to listen to: the raw recording has no words");
  const tmp = mkdtempSync(join(tmpdir(), "cuteval-listen-"));
  try {
    const clips = windows.map(([a, b], k) => {
      const out = join(tmp, "w" + (k + 1) + ".mp3");
      (o.clip ?? ((f: string, s: number, e: number, t: string) => { execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(s), "-to", String(e), "-i", f, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", t]); }))(p.rawFile, a, b, out);
      return { id: "w" + (k + 1), file: out, ask: stumbleAsk(a, b - a) };
    });
    const heard = await listen(clips, ["clean", "stumble"], { runner: o.runner, canary: o.canary, slug: "cuteval-listen", context: STUMBLE_CONTEXT });
    const named = windows.map(([a, b], k) => { const v = heard.verdicts.find(x => x.id === "w" + (k + 1))!; return { offset: a, length: b - a, stumbles: v.verdict === "stumble" ? parseStumbles(v.note) : [] }; });
    return { source: "production" as const, canary: heard.canary, notes: heard.verdicts, sweep: scoreSweep(p.raw, truth, p.spans, lib, named, p.protect ?? []) };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

/** The ear alone (--oracle): moments picked from the published master, each asked cut or keep, and scored. Reads the
 *  plan, never changes it. */
export async function runListen(p: Prepared, lib: CutLib, o: { n?: number; runner?: ListenRunner; canary?: CanaryMaker; clip?: (rawFile: string, start: number, end: number, out: string) => number } = {}) {
  const truth = truthFromPublished(p.raw, p.pub, lib), items = listenItems(p.raw, truth, p.spans, lib, o.n ?? 24, p.planHash);
  if (!items.length) throw new CutEvalError("nothing to listen to: the plan plays nothing he cut and has no review spans");
  const tmp = mkdtempSync(join(tmpdir(), "cuteval-listen-"));
  try {
    const clips = items.map(x => {
      const out = join(tmp, x.id + ".mp3"), t0 = (o.clip ?? listenClip)(p.rawFile, x.start, x.end, out);
      return { id: x.id, file: out, ask: cutAsk(x.words, x.start - t0, x.end - t0) };
    });
    const heard = await listen(clips, ["cut", "keep"], { runner: o.runner, canary: o.canary, slug: "cuteval-listen", context: CUT_CONTEXT });
    return { source: "oracle" as const, items, verdicts: heard.verdicts, canary: heard.canary, score: listenScore(items, heard.verdicts) };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- report text
export function renderScore(name: string, s: Score): string {
  const kinds = (m: Record<string, number>) => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + " " + v).join(", ") || "none";
  return [
    name + " · " + s.point + " · raw " + s.rawMinutes + " min → published " + s.finishedMinutes + " min" + (Math.abs(s.speed - 1) > 0.02 ? " · published plays at " + s.speed + "x" : ""),
    "  Of what he cut, the plan cuts " + (100 * s.cutRecall).toFixed(1) + "% · of what the plan cuts, he cut " + (100 * s.cutPrecision).toFixed(1) + "%",
    "  Left in: " + s.leftIn.runs + " runs, " + s.leftIn.seconds + " s (" + s.leftIn.perTenMin + " per 10 min) · " + kinds(s.leftIn.byKind),
    "  Over-cut: " + s.overCut.runs + " runs, " + s.overCut.seconds + " s (" + s.overCut.perTenMin + " per 10 min) · by class: " + kinds(s.overCut.byClass),
    "  Pauses: " + s.pauses.compared + " compared · median gap from his " + s.pauses.medianDiff + " s · looser than his " + s.pauses.looser + " (" + s.pauses.looserPerTenMin + " per 10 min) · tighter " + s.pauses.tighter + " (" + s.pauses.tighterPerTenMin + " per 10 min)",
  ].join("\n");
}
const clock = (t: number) => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0");

// ---------------------------------------------------------------- CLI
const argv = process.argv.slice(2);
const arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const has = (k: string) => argv.includes(k);

async function evaluate(name: string, lib: CutLib) {
  const p = await loadPrepared(name), truth = truthFromPublished(p.raw, p.pub, lib);
  const finished = truth.finishedSeconds || p.finishedSeconds;
  const automatic = scoreCut(p.raw, p.pub, truth, p.spans, "automatic", finished, lib), recommended = scoreCut(p.raw, p.pub, truth, p.spans, "recommended", finished, lib);
  const left = leftovers(p.raw, p.spans, "automatic", lib);
  const moments = readMoments().filter(m => m.case === name).map(m => ({ m, r: checkMoment(m, p.raw, p.spans, lib) }));
  return { p, truth, automatic, recommended, left, moments };
}

async function main(): Promise<number> {
  const [cmd, sub] = argv;
  if (cmd === "case" && sub === "add") {
    const name = argv[2], raw = arg("--raw"), published = arg("--published");
    if (!name || name.startsWith("--") || !raw || !published) throw new CutEvalError("usage: CutEval.ts case add <name> --raw <file> --published <file>");
    for (const f of [raw, published]) if (!existsSync(f)) throw new CutEvalError("file not found: " + f);
    const cases = readCases(); cases[name] = { raw: resolve(raw), published: resolve(published), added: today() };
    writePrivate(casesPath(), JSON.stringify({ cases }, null, 2) + "\n"); console.log("case " + name + " added · next: CutEval.ts prepare " + name); return 0;
  }
  if (cmd === "case" && sub === "list") { for (const [n, c] of Object.entries(readCases())) console.log(n + " · " + (workDir(n, "raw") && workDir(n, "published") ? "prepared" : "not prepared") + " · " + basename(c.raw) + " → " + basename(c.published)); return 0; }
  if (cmd === "prepare" && sub) { prepare(sub); return 0; }
  const lib = await loadLib();
  if (cmd === "score" && sub) {
    const e = await evaluate(sub, lib);
    if (has("--json")) { console.log(JSON.stringify({ automatic: e.automatic, recommended: e.recommended }, null, 1)); return 0; }
    console.log(renderScore(sub, e.automatic)); console.log(renderScore(sub, e.recommended));
    console.log("  Alignment: " + e.truth.substituted + " raw words heard differently and kept · " + e.truth.moved + " moved · " + e.truth.takesSwapped + " cut edges settled by timing · " + e.truth.pubUnmatched + " published words not in the raw (bumper, inserts, recognizer)");
    for (const [title, rs] of [["Longest left in (the reference omits it, the recommended plan plays it)", e.recommended.worstLeftIn], ["Longest over-cut (the automatic plan cuts it, the reference keeps it)", e.automatic.worstOverCut]] as const) {
      console.log("  " + title + ":"); for (const r of rs) console.log("    " + clock(r.start) + " · " + r.seconds.toFixed(1) + " s · " + r.kind + " · " + (r.words.length > 90 ? r.words.slice(0, 90) + "…" : r.words));
    }
    console.log("  The deltas show where the automatic and recommended cuts differ from the reference."); return 0;
  }
  if (cmd === "leftovers") {
    let raw: W[], spans: Span[];
    if (arg("--plan")) { const words = arg("--words"); if (!words) throw new CutEvalError("usage: CutEval.ts leftovers --plan <cutplan.json> --words <words.json>"); spans = JSON.parse(readFileSync(arg("--plan")!, "utf8")).spans; raw = JSON.parse(readFileSync(words, "utf8")).words; }
    else if (sub && !sub.startsWith("--")) { const p = await loadPrepared(sub); raw = p.raw; spans = p.spans; }
    else throw new CutEvalError("usage: CutEval.ts leftovers <case> | --plan <cutplan.json> --words <words.json>");
    const l = leftovers(raw, spans, has("--recommended") ? "recommended" : "automatic", lib);
    if (has("--json")) { console.log(JSON.stringify(l, null, 1)); return 0; }
    console.log("Plays " + l.playedMinutes + " min · " + l.point);
    for (const f of Object.keys(FAMILIES) as Family[]) console.log("  " + f + ": " + l.counts[f] + " (" + l.perTenMin[f] + " per 10 min) · " + FAMILIES[f]);
    for (const f of l.flags.slice(0, has("--all") ? 1e9 : 30)) console.log("    " + clock(f.out) + " (raw " + clock(f.at) + ") " + f.family + " · " + f.words);
    return 0;
  }
  if (cmd === "ledger" && sub === "add") {
    const m: Moment = {
      id: arg("--id") ?? "km-" + sha8([arg("--case"), arg("--from"), arg("--to"), arg("--expect")].join("|")), case: arg("--case") ?? "", from: Number(arg("--from")), to: Number(arg("--to")),
      expect: arg("--expect") as Moment["expect"], ...(arg("--accept") === "recommended" ? { accept: "recommended" as const } : {}), quote: arg("--quote") ?? "", family: arg("--family") ?? "none",
      cause: arg("--cause") as Cause, check: (arg("--check") ?? (arg("--cause") === "ruling" ? "trials" : "replay")) as Moment["check"],
      reported: { date: today(), ...(arg("--said") ? { said: arg("--said") } : {}), ...(arg("--errata") ? { errata: arg("--errata") } : {}) },
    };
    validateMoment(m);
    if (!readCases()[m.case]) throw new CutEvalError("no case named " + m.case);
    if (readMoments().some(x => x.id === m.id)) throw new CutEvalError("moment " + m.id + " already exists");
    // count the class, not only the spot: how many of this family the plan plays now
    if (m.family in FAMILIES && workDir(m.case, "raw")) { const p = await loadPrepared(m.case), l = leftovers(p.raw, p.spans, "automatic", lib); m.class = { count: l.counts[m.family as Family], perTenMin: l.perTenMin[m.family as Family], at: m.reported.date }; }
    writePrivate(momentsPath(), JSON.stringify(m) + "\n", true); console.log("added " + m.id + (m.class ? " · " + m.family + " now " + m.class.count + " (" + m.class.perTenMin + " per 10 min)" : "")); return 0;
  }
  if (cmd === "ledger" && sub === "list") { for (const m of readMoments()) console.log(m.id + " · " + m.case + " · " + clock(m.from) + "–" + clock(m.to) + " · expect " + m.expect + " · " + m.family + " · " + m.cause + " · " + m.check + (m.retired ? " · retired" : "") + " · " + m.quote.slice(0, 60)); return 0; }
  if (cmd === "ledger" && sub === "check") {
    const row: BoardRow = { at: new Date().toISOString(), commit: commitOf(), cases: {} };
    const names = Object.keys(readCases()).filter(n => workDir(n, "raw") && workDir(n, "published"));
    if (!names.length) throw new CutEvalError("no prepared case: add one and run prepare");
    for (const n of names) {
      const e = await evaluate(n, lib), checked = e.moments.filter(x => x.r.pass !== null);
      row.cases[n] = { planHash: e.p.planHash, automatic: slim(e.automatic), recommended: slim(e.recommended), leftovers: e.left.perTenMin, moments: { pass: checked.filter(x => x.r.pass).length, fail: checked.filter(x => !x.r.pass).length, failed: checked.filter(x => !x.r.pass).map(x => x.m.id), results: Object.fromEntries(checked.map(x => [x.m.id, x.r.pass === true])) } };
      if (!has("--json")) {
        console.log(renderScore(n, e.automatic)); console.log(renderScore(n, e.recommended));
        console.log("  Leftovers per 10 min: " + (Object.keys(FAMILIES) as Family[]).map(f => f + " " + e.left.perTenMin[f]).join(" · "));
        for (const x of e.moments) console.log("  " + (x.r.pass === null ? "–" : x.r.pass ? "✓" : "✗") + " " + x.m.id + " · " + x.r.detail);
      }
    }
    const board = readJsonl<BoardRow>(boardPath()), prev = board[board.length - 1], rose = regressions(prev, row), open = openMoments(prev, row);
    if (has("--json")) console.log(JSON.stringify({ row, regressions: rose, open, comparedWith: prev?.at ?? null }, null, 1));
    else {
      for (const o of open) console.log("  ○ open, never passed: " + o);
      console.log(prev ? "Compared with the run recorded " + new Date(prev.at).toLocaleString("sv").slice(0, 16) + (prev.commit ? " (" + prev.commit + ")" : "") + ":" : "No recorded run to compare with.");
      for (const r of rose) console.log("  ✗ " + r); if (prev && !rose.length) console.log("  nothing got worse");
    }
    if (has("--record")) { writePrivate(boardPath(), JSON.stringify(row) + "\n", true); if (!has("--json")) console.log("recorded"); }
    return rose.length ? 1 : 0;
  }
  if (cmd === "listen" && sub && !sub.startsWith("--")) {
    const p = await loadPrepared(sub), oracle = has("--oracle");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + "-" + randomBytes(2).toString("hex");
    const out = join(dataDir(), "listening", "listen-" + sub + "-" + stamp + ".json");
    if (!oracle) {
      const r = await runSweep(p, lib);
      writePrivate(out, JSON.stringify({ case: sub, at: new Date().toISOString(), planHash: p.planHash, source: r.source, listener: "astra (codex subscription)", canary: r.canary, sweep: r.sweep, notes: r.notes }, null, 1) + "\n");
      if (has("--json")) { console.log(JSON.stringify(r.sweep, null, 1)); return 0; }
      const s = r.sweep;
      console.log("Astra heard all of " + sub + " the way the cut step does (the plan is unchanged; canary " + r.canary + ")");
      console.log("  named " + s.named + " stumble(s) · raised " + s.raised + " review spot(s): " + s.hits + " on words he cut, " + s.falseAlarms + " on words he kept");
      console.log("  of the " + s.leftInRuns + " runs he cut that the plan plays, it raised a spot on " + s.leftInHit + " · " + s.noted + " fell on review spans · " + s.cutAlready + " already cut · " + s.unplaced + " not placed");
      console.log("recorded " + out); return 0;
    }
    const r = await runListen(p, lib, { n: Number(arg("--n") ?? 24) });
    writePrivate(out, JSON.stringify({ case: sub, at: new Date().toISOString(), planHash: p.planHash, source: r.source, listener: "astra (codex subscription)", canary: r.canary, score: r.score, items: r.items.map(x => ({ ...x, verdict: r.verdicts.find(v => v.id === x.id)?.verdict, note: r.verdicts.find(v => v.id === x.id)?.note })) }, null, 1) + "\n");
    if (has("--json")) { console.log(JSON.stringify(r.score, null, 1)); return 0; }
    const line = (k: string, t: ListenTally) => "  " + k + ": caught " + t.caught + " of " + t.cutItems + " he cut · flagged " + t.falseAlarms + " of " + t.keepItems + " he kept";
    console.log("Listened to " + r.items.length + " oracle moments in " + sub + " (picked from the published master; the plan is unchanged; canary " + r.canary + ")"); console.log(line("all", r.score.all));
    for (const [k, t] of Object.entries(r.score.bySource)) console.log(line(k, t));
    console.log("recorded " + out); return 0;
  }
  if (cmd === "sheet" && sub === "read") {
    const file = argv[2]; if (!file || !existsSync(file)) throw new CutEvalError("usage: CutEval.ts sheet read <labels.json>");
    const got = JSON.parse(readFileSync(file, "utf8")) as { sheet: string; labels: Record<string, string> };
    const keyPath = join(dataDir(), "listening", got.sheet + ".key.json"); if (!existsSync(keyPath)) throw new CutEvalError("no key for sheet " + got.sheet);
    const key = JSON.parse(readFileSync(keyPath, "utf8")) as { case: string; items: SheetItem[] }, res = sheetPrecision(key.items, got.labels);
    writePrivate(join(dataDir(), "listening", got.sheet + ".result.json"), JSON.stringify({ sheet: got.sheet, case: key.case, read: new Date().toISOString(), labels: got.labels, precision: res }, null, 2) + "\n");
    for (const [f, o] of Object.entries(res)) console.log(f + ": " + o.mistake + " mistake · " + o.fine + " fine · " + o.unsure + " unsure" + (o.precision === null ? "" : " · " + (f === "control" ? "mistake rate " : "precision ") + o.precision));
    return 0;
  }
  if (cmd === "sheet" && sub) {
    const p = await loadPrepared(sub), l = leftovers(p.raw, p.spans, "automatic", lib), merged = mergedCuts(p.spans, "automatic");
    const id = sub + "-" + today() + "-" + sha8(p.planHash), items = pickSheet(l.flags, merged.map(([c0]) => c0), parseInt(arg("--n") ?? "12"), id);
    if (!items.length) throw new CutEvalError("nothing flagged in " + sub + ": no sheet to make");
    const rawEnd = p.raw[p.raw.length - 1]?.end ?? 0;
    const clips = items.map(it => ({ clip: it.clip, b64: clipAudio(p.rawFile, it.at, merged, rawEnd) })).filter((c): c is { clip: string; b64: string } => c.b64 !== null);
    const out = arg("--out") ?? join(cacheDir(), sub, id + ".html");
    writePrivate(join(dataDir(), "listening", id + ".key.json"), JSON.stringify({ case: sub, planHash: p.planHash, items }, null, 2) + "\n");
    assertPrivate(out); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, sheetHtml(id, clips));
    console.log("sheet " + id + " · " + items.filter(i => i.family !== "control").length + " flagged + " + items.filter(i => i.family === "control").length + " controls · " + out); return 0;
  }
  throw new CutEvalError("usage: CutEval.ts case add|list · prepare <case> · score <case> · leftovers <case> · ledger add|list|check · sheet <case> | sheet read <labels.json>");
}

if (import.meta.main) {
  try { process.exit(await main()); }
  catch (e) { if ((e as Error)?.name === "ListenError" || e instanceof ListenError) { console.error((e as Error).message); process.exit(3); } if (e instanceof CutEvalError || (e as Error)?.name === "InvariantViolation") { console.error((e as Error).message); process.exit(2); } throw e; }
}
