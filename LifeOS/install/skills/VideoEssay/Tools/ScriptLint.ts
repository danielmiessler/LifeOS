#!/usr/bin/env bun
/**
 * ScriptLint.ts — validates a run's Script.json.
 *
 *   bun ScriptLint.ts --run <slug|dir> [--require-classes motion,screenshot,scroll,zoom,code] [--json]
 *
 * Essay runs with a Meaning/Visuals.json (Meaning.ts) are also held to their Direction:
 * every directed insert appears on a beat inside its paragraphs, and no beat straddles one.
 *
 * Exit 0 when the script is well-formed; exit 1 with one line per problem otherwise.
 * Pure `lintScript()` is exported for tests.
 */
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { readSceneManifest } from "./SceneCheck.ts";
import { pronunciationMap } from "../../../LIFEOS/TOOLS/Pronounce.ts";
import { readJson, runPaths, type Narrator, type RunMeta, type Post } from "./Lib.ts";
import { directedVisualProblems, meaningPaths, type DirectedVisuals } from "./Meaning.ts";
import { BEAT_GAP_SECONDS, COPY_POINTER_SENTENCE, MOTION_TYPES, VISUAL_TYPES, addedNarration, argValue, estimateSeconds, hasFlag, loadScript, resolveRunDir, runPicture, sha256, visualClass, type RunPicture, type Script, type VisualClass } from "./Lib.ts";

export interface LintResult { ok: boolean; problems: string[]; estimatedSeconds: number; classes: VisualClass[] }

const MAX_BEAT_WORDS = 90;
const MIN_BEAT_WORDS = 4;
/** The longest run of one visual type a script may hold: the same bar as the video eval set's visual-variety check. */
export const SAME_TYPE_MAX = 2;

const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;

/**
 * A race: both endpoints named, 2–3 lanes, each with a label and a result (one string or non-empty pieces).
 * `gates` is an integer 2–8 (the gated dot parks at gate g-2, so fewer than two leaves it nowhere to stall).
 * `resultAt` cues each piece in beat-local seconds: one non-negative number per piece, in order.
 */
export function raceProblems(at: string, v: { from?: unknown; to?: unknown; lanes?: unknown }): string[] {
  const out: string[] = [];
  if (!nonEmpty(v.from) || !nonEmpty(v.to)) out.push(`${at}: race needs from and to`);
  if (!Array.isArray(v.lanes) || v.lanes.length < 2 || v.lanes.length > 3) return [...out, `${at}: race needs 2–3 lanes`];
  v.lanes.forEach((raw, i) => {
    const lane = (raw ?? {}) as { label?: unknown; result?: unknown; gates?: unknown; resultAt?: unknown };
    const where = `${at}: race lane ${i + 1}`;
    if (!nonEmpty(lane.label)) out.push(`${where} needs a label`);
    const pieces = typeof lane.result === "string" ? [lane.result] : Array.isArray(lane.result) ? lane.result : null;
    if (!pieces || pieces.length === 0 || !pieces.every(nonEmpty)) { out.push(`${where} needs a non-empty result (a string or non-empty pieces)`); return; }
    if (lane.gates !== undefined && !(Number.isInteger(lane.gates) && (lane.gates as number) >= 2 && (lane.gates as number) <= 8)) out.push(`${where}: gates must be an integer 2–8`);
    if (lane.resultAt === undefined) return;
    const cues = typeof lane.resultAt === "number" ? [lane.resultAt] : Array.isArray(lane.resultAt) ? lane.resultAt : null;
    if (!cues || cues.length !== pieces.length) { out.push(`${where}: resultAt needs one cue per result piece (${pieces.length})`); return; }
    if (!cues.every((c) => typeof c === "number" && Number.isFinite(c) && c >= 0)) out.push(`${where}: resultAt cues must be seconds ≥ 0`);
    else if (cues.some((c, k) => k > 0 && c < cues[k - 1])) out.push(`${where}: resultAt cues must be in order`);
  });
  return out;
}

/**
 * Where one post token may be said in pieces: inside it, only at its own case or letter-digit boundaries ("OpusXHigh" at
 * Opus|X|High, "GPT5" at GPT|5, "XMLParser" at XML|Parser). Offsets are UTF-16 positions in the token.
 */
export function tokenSplits(raw: string): Set<number> {
  const out = new Set<number>();
  const c = [...raw];
  const kind = (ch: string): "u" | "l" | "n" | "o" => (/\p{Lu}/u.test(ch) ? "u" : /\p{Ll}/u.test(ch) ? "l" : /\p{N}/u.test(ch) ? "n" : "o");
  let at = 0;
  for (let k = 1; k < c.length; k++) {
    at += c[k - 1].length;
    const a = kind(c[k - 1]), b = kind(c[k]), next = k + 1 < c.length ? kind(c[k + 1]) : "o";
    const caseStep = a === "l" && b === "u";
    const digitStep = a !== "o" && b !== "o" && (a === "n") !== (b === "n");
    const acronymEnd = a === "u" && b === "u" && next === "l";
    if (caseStep || digitStep || acronymEnd) out.add(at);
  }
  return out;
}

/**
 * True when narrated words spell out the post's skipped words letter for letter and every place the narration splits a post
 * word is one of that word's own case or letter-digit boundaries (tokenSplits: "Opus X High" for "OpusXHigh"), except at
 * most one other cut per post word: a closed compound said as two words, as a transcript of the spoken post writes it
 * ("plug in" for "plugin", "in line" for "inline", "x high" for "xhigh"). A word cut twice or more anywhere else ("to get
 * her" for "together", "inter national ization") is a different reading and needs a pronunciation-lexicon entry
 * (spokenFormOf). Joining post words up is allowed. `skippedRaw` keeps the post's case.
 */
function respells(saidWords: readonly string[], skippedRaw: readonly string[]): boolean {
  const skipped = skippedRaw.join("").toLowerCase();
  if (!skipped.length || saidWords.join("") !== skipped) return false;
  // Each post token's span in the joined text and its own boundaries; a cut at a token's edge is between two post words.
  const tokens: { from: number; to: number; own: Set<number> }[] = [];
  let base = 0;
  for (const raw of skippedRaw) { const len = raw.toLowerCase().length; tokens.push({ from: base, to: base + len, own: new Set([...tokenSplits(raw)].map((s) => base + s)) }); base += len; }
  const foreign = new Map<number, number>();
  let cut = 0;
  for (const w of saidWords.slice(0, -1)) {
    cut += w.length;
    const t = tokens.findIndex((x) => cut > x.from && cut < x.to);
    if (t >= 0 && !tokens[t].own.has(cut)) foreign.set(t, (foreign.get(t) ?? 0) + 1);
  }
  return [...foreign.values()].every((n) => n <= 1);
}

/** For each word of `a`, the index of the word of `b` it is matched to in a longest common subsequence, or -1. */
export function lcsMatch(a: readonly string[], b: readonly string[]): number[] {
  const n = a.length, m = b.length, w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
  const out = new Array<number>(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { out[i++] = j++; continue; }
    if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++; else j++;
  }
  return out;
}
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: [number, string][] = [[1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];
/** Ways to say 0–999: plain ("one hundred five") and with "and" ("one hundred and five"). */
function underThousand(n: number): string[][] {
  if (n < 20) return [[ONES[n]]];
  if (n < 100) return [[TENS[Math.floor(n / 10)], ...(n % 10 ? [ONES[n % 10]] : [])]];
  const head = [ONES[Math.floor(n / 100)], "hundred"], rest = n % 100;
  if (!rest) return [head];
  return underThousand(rest).flatMap((r) => [[...head, ...r], [...head, "and", ...r]]);
}
/** Ways to say a whole number as a cardinal ("two thousand twenty seven"). */
function cardinal(n: number): string[][] {
  if (n < 1000) return underThousand(n);
  for (const [size, name] of SCALES) {
    if (n < size) continue;
    const high = cardinal(Math.floor(n / size)).map((h) => [...h, name]), rest = n % size;
    if (!rest) return high;
    const lows = cardinal(rest);
    return high.flatMap((h) => lows.flatMap((l) => (rest < 100 ? [[...h, ...l], [...h, "and", ...l]] : [[...h, ...l]])));
  }
  return [];
}
/** A four-digit number said as a year: "twenty twenty seven", "nineteen oh five", "nineteen hundred". */
function yearForm(n: number): string[][] {
  if (n < 1100 || n > 2099 || n % 1000 < 10) return [];
  const hi = underThousand(Math.floor(n / 100))[0], lo = n % 100;
  if (lo === 0) return [[...hi, "hundred"]];
  return lo < 10 ? [[...hi, "oh", ONES[lo]]] : underThousand(lo).map((l) => [...hi, ...l]);
}
const ORDINAL_WORDS: Record<string, string> = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
const ordinalWord = (w: string): string => ORDINAL_WORDS[w] ?? (w.endsWith("y") ? `${w.slice(0, -1)}ieth` : `${w}th`);
/**
 * The spoken forms of one post token that is a number: its digits as a cardinal ("2027" as "two thousand twenty seven"),
 * as a year ("twenty twenty seven"), and an ordinal ("3rd" as "third"). Empty for a token that is not a number.
 */
export function numberForms(token: string): string[][] {
  const m = token.match(/^(\d{1,10})(st|nd|rd|th)?$/);
  if (!m) return [];
  const n = Number(m[1]);
  if (m[2]) return cardinal(n).map((c) => [...c.slice(0, -1), ordinalWord(c[c.length - 1])]);
  return [...cardinal(n), ...(m[1].length === 4 ? yearForm(n) : [])];
}
/**
 * Words for the alignment, in the text's own case: Unicode letters and numbers (any script, so a non-Latin phrase is
 * checked too), apostrophes kept. Whitespace and plain punctuation (. , ; : ! ? " “ ” ( ) - – — …) separate words; every
 * other character is a word of its own (& + = @ # $ € £, and ©, °, ×, ≈, ±, ¥, /, ~, ™, §, →, *, an emoji), so a symbol a
 * voice may read aloud that the post never wrote at that spot is refused like any other word. Invisible format characters
 * and variation selectors are dropped first.
 */
const rawTokensOf = (text: string): string[] => text.replace(/[’‘]/g, "'").replace(/[\p{Cf}\u{FE0E}\u{FE0F}]/gu, "").replace(/%/g, " percent ")
  .replace(/[^\p{L}\p{M}\p{N}\s.,;:!?'"“”()\-–—…]/gu, " $& ").replace(/[.,;:!?"“”()\-–—…]/gu, " ").split(/\s+/).filter(Boolean);
export const tokensOf = (text: string): string[] => rawTokensOf(text).map((w) => w.toLowerCase());

/**
 * Whether the said words are a spoken form derivable from the post words across from them, and nothing more: each post
 * word said as itself, a number said as words (numberForms), or a pronunciation-lexicon entry said as its respelling
 * (`lexicon`: the post's words mapped to what the narrator says, Narrate.loadPronunciations). Any other word is new.
 */
export function spokenFormOf(said: readonly string[], post: readonly string[], lexicon: Record<string, string> = {}): boolean {
  const entries = Object.entries(lexicon).map(([k, v]) => [tokensOf(k), tokensOf(v)] as const).filter(([k]) => k.length);
  const seen = new Set<string>();
  const walk = (i: number, j: number): boolean => {
    if (j === post.length) return i === said.length;
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const forms: [readonly string[], number][] = [[[post[j]], 1], ...numberForms(post[j]).map((f) => [f, 1] as [string[], number])];
    for (const [k, v] of entries) if (k.every((w, q) => post[j + q] === w)) forms.push([v, k.length]);
    return forms.some(([f, used]) => f.every((w, q) => said[i + q] === w) && walk(i + f.length, j + used));
  };
  return post.length > 0 && walk(0, 0);
}

/**
 * A voice run narrates the post's words and nothing else, except the added sentences (Lib.CopyItem pointers): every
 * paragraph Ingest added is a copy pointer sentence (Lib COPY_POINTER_SENTENCE) and is in Script.json `added` with its
 * text and a reason, and nothing else is. On a synthesized
 * read (`exact`), the beats' narration follows the post's narrated paragraphs in order: every word of each added sentence
 * is spoken, and any narrated word the post never wrote is refused by its words, however short the run ("Like and
 * subscribe."), except a respelling of the post words it stands in for (respells) or a spoken form derivable from them
 * (spokenFormOf: a number read out, a lexicon respelling from `lexicon`). A recording is the author's own speech, held
 * to the post by the speech check (WER) instead.
 */
export function narrationProblems(script: Script, post: Post, exact: boolean, lexicon: Record<string, string> = {}): string[] {
  const out: string[] = [];
  const want = addedNarration(post), have = script.added ?? [];
  // The only words a voice run may add are copy pointers: a post.json paragraph of kind "added" that is anything else is refused.
  for (const a of want) if (!COPY_POINTER_SENTENCE.test(a.text.trim())) out.push(`post.json added paragraph ${a.p} ("${a.text}") is not a copy pointer sentence: the only added words are "The full <item> is in the video description."`);
  for (const a of want) {
    const got = have.find((h) => h.p === a.p);
    if (!got) out.push(`added sentence ${a.p} ("${a.text}") is not recorded in Script.json added`);
    else if (got.text !== a.text) out.push(`Script.json added ${a.p} reads "${got.text}", but the narrated sentence is "${a.text}"`);
    else if (!got.reason?.trim()) out.push(`Script.json added ${a.p} needs its reason`);
  }
  for (const h of have) if (!want.some((a) => a.p === h.p)) out.push(`Script.json added ${h.p} ("${h.text}") is not a sentence Ingest added: a voice run narrates only the post's words and its copy-item pointers`);
  if (!exact) return out;
  // Align the narration to the post word by word (longest common subsequence). A word the narration drops, or a
  // pronunciation respelling ("LifeOS" read as "life os"), leaves a short gap; words the post never wrote leave a run of
  // unmatched narrated words with nothing (or something else) in the post across from them, and that run is refused.
  const spans: { p: string; from: number; to: number }[] = [];
  const expected: string[] = [], expectedRaw: string[] = [];
  for (const p of post.paragraphs) { const t = rawTokensOf(p.text); spans.push({ p: p.id, from: expected.length, to: expected.length + t.length }); expectedRaw.push(...t); expected.push(...t.map((w) => w.toLowerCase())); }
  const said = script.beats.flatMap((b) => tokensOf(b.narration ?? "").map((w) => ({ w, beat: b.id })));
  const match = lcsMatch(said.map((s) => s.w), expected);
  for (let i = 0; i < said.length;) {
    if (match[i] >= 0) { i++; continue; }
    let j = i;
    while (j < said.length && match[j] < 0) j++;
    const before = i > 0 ? match[i - 1] : -1, after = j < said.length ? match[j] : expected.length;
    const words = said.slice(i, j).map((s) => s.w);
    // A respelling joined up is (nearly) the words it stands in for ("opus ex high" for "OpusXHigh"); a new phrase is not.
    const across = expected.slice(before + 1, after);
    if (!spokenFormOf(words, across, lexicon) && !respells(words, expectedRaw.slice(before + 1, after))) out.push(`beat ${said[i].beat} narrates "${words.join(" ")}", which is not the post's: a voice run narrates only the post's words and the added sentences in Script.json added`);
    i = j;
  }
  // Every word of each added sentence is spoken, in order: deleting it, or saying "Link below." instead, is refused.
  const heard = new Set(match.filter((k) => k >= 0));
  for (const a of want) {
    const span = spans.find((s) => s.p === a.p);
    if (span && Array.from({ length: span.to - span.from }, (_, k) => span.from + k).some((k) => !heard.has(k))) out.push(`the added sentence ${a.p} ("${a.text}") is not spoken in the narration: the video tells the viewer where the item is, word for word`);
  }
  return out;
}

/**
 * An explainer's added sentences (Script.json `added`, written by the DA): each is a copy pointer sentence
 * (Lib COPY_POINTER_SENTENCE), has its reason, and is spoken word for word in the beats' narration, in order.
 */
export function addedSpokenProblems(script: Script): string[] {
  const out: string[] = [];
  const said = script.beats.flatMap((b) => tokensOf(b.narration ?? ""));
  let from = 0;
  for (const a of script.added ?? []) {
    if (!COPY_POINTER_SENTENCE.test(a.text.trim())) out.push(`Script.json added ${a.p} ("${a.text}") is not a copy pointer sentence: the only added words are "The full <item> is in the video description."`);
    if (!a.reason?.trim()) out.push(`Script.json added ${a.p} needs its reason`);
    const want = tokensOf(a.text);
    let at = -1;
    for (let k = from; k + want.length <= said.length && want.length; k++) if (want.every((w, q) => said[k + q] === w)) { at = k; break; }
    if (at < 0) out.push(`the added sentence ${a.p} ("${a.text}") is not spoken word for word in the narration${from ? " after the one before it" : ""}`);
    else from = at + want.length;
  }
  return out;
}

/**
 * `pace` is a speed multiplier on the runtime estimate. The narrating voice reads at the model's own pace (eleven_v4 ignores speed), so callers leave it at 1.
 * `picture` "concept" (a voice run's default) holds every beat to a bespoke scene: a read beat or any other visual is
 * refused, and a concept run needs no chapter card (its storyboard may open on none).
 */
export function lintScript(script: Script, requireClasses: VisualClass[] = [], mode: "essay" | "voice" = "essay", post?: Post, directed?: DirectedVisuals, pace = 1, picture: RunPicture = "page", narrator?: Narrator, lexicon: Record<string, string> = {}): LintResult {
  const concept = mode === "voice" && picture === "concept";
  const problems: string[] = [];
  if (!script.title?.trim()) problems.push("script.title missing");
  if (!/^[a-z0-9-]+$/.test(script.slug ?? "")) problems.push("script.slug must be kebab-case");
  if (mode !== "voice" && !(script.targetMinutes > 0)) problems.push("script.targetMinutes must be > 0");
  if (!script.source?.url) problems.push("script.source.url missing");
  if (!Array.isArray(script.beats) || script.beats.length === 0) {
    problems.push("script.beats empty");
    return { ok: false, problems, estimatedSeconds: 0, classes: [] };
  }
  const ids = new Set<string>();
  let est = 0;
  let chapters = 0;
  let sameTypeRun = 0;
  let lastType = "";
  const classes = new Set<VisualClass>();
  script.beats.forEach((b, i) => {
    const at = `beat[${i}]${b.id ? ` (${b.id})` : ""}`;
    if (!b.id || !/^[a-z0-9-]+$/.test(b.id)) problems.push(`${at}: id must be kebab-case`);
    if (ids.has(b.id)) problems.push(`${at}: duplicate id`);
    ids.add(b.id);
    const words = (b.narration ?? "").trim().split(/\s+/).filter(Boolean).length;
    if (words < (mode === "voice" ? 1 : MIN_BEAT_WORDS)) problems.push(`${at}: narration under ${MIN_BEAT_WORDS} words`);
    if (mode !== "voice" && words > MAX_BEAT_WORDS) problems.push(`${at}: narration over ${MAX_BEAT_WORDS} words (${words}) — split the beat`);
    est += estimateSeconds(b.narration ?? "") / pace + BEAT_GAP_SECONDS;
    if (b.chapter) chapters++;
    const v = b.visual as any;
    if (concept && v?.type !== "scene") { problems.push(`concept run: beat ${b.id} is ${v?.type}; concept runs draw bespoke scenes`); return; }
    if (!v || !VISUAL_TYPES.has(v.type) || (mode !== "voice" && v.type === "read")) {
      problems.push(`${at}: visual.type unknown (${v?.type})`);
      return;
    }
    classes.add(visualClass(v));
    if (v.type === lastType) sameTypeRun++; else sameTypeRun = 1;
    // Three in a row is one more than the video eval set allows (VideoEval visual-variety, MOTION.sameTypeMax = 2): lint
    // refuses it here, before narration and capture spend anything on a script the render would fail.
    // Scene after scene is variety: each one is its own picture.
    if (sameTypeRun === SAME_TYPE_MAX + 1 && !(mode === "voice" && v.type === "read") && v.type !== "scene") problems.push(`${at}: three consecutive '${v.type}' visuals — vary the class (at most ${SAME_TYPE_MAX} in a row)`);
    lastType = v.type;
    switch (v.type) {
      case "read": if (!Array.isArray(v.paragraphs) || !v.paragraphs.length || v.paragraphs.some((id: unknown) => typeof id !== "string" || (post && !post.paragraphs.some(p => p.id === id)))) problems.push(`${at}: read needs known paragraph ids`); break;
      case "title": if (!v.title) problems.push(`${at}: title.title missing`); break;
      case "points": if (!Array.isArray(v.points) || v.points.length < 2 || v.points.length > 5) problems.push(`${at}: points needs 2–5 items`); break;
      case "compare": if (!v.left?.text || !v.right?.text) problems.push(`${at}: compare needs left.text and right.text`); break;
      case "stat": if (!v.value || !v.label) problems.push(`${at}: stat needs value and label`); break;
      case "quote": if (!v.text || !v.attribution) problems.push(`${at}: quote needs text and attribution`); break;
      case "diagram": {
        const nodeIds = new Set((v.nodes ?? []).map((n: any) => n.id));
        if (nodeIds.size < 2) problems.push(`${at}: diagram needs ≥2 nodes`);
        for (const e of v.edges ?? []) if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) problems.push(`${at}: diagram edge references unknown node`);
        break;
      }
      case "race": problems.push(...raceProblems(at, v)); break;
      case "screenshot": case "scroll": if (!/^https?:\/\//.test(v.url ?? "")) problems.push(`${at}: ${v.type} needs an http(s) url`); break;
      case "zoom": if (!/^https?:\/\//.test(v.url ?? "")) problems.push(`${at}: zoom needs an http(s) url`); if (!v.selector) problems.push(`${at}: zoom needs a selector`); break;
      case "code": if (!v.code?.trim() || !v.lang) problems.push(`${at}: code needs code and lang`); break;
      case "tree": if (!Array.isArray(v.items) || v.items.length < 2 || v.items.length > 8 || v.items.some((it: any) => !it?.name || typeof it.depth !== "number")) problems.push(`${at}: tree needs 2–8 items, each with a name and a depth`); break;
      case "editor": if (!v.file || !Array.isArray(v.lines) || v.lines.length < 1) problems.push(`${at}: editor needs a file and lines`); else if (v.lines.some((l: string) => l.length > 54)) problems.push(`${at}: editor lines stay within 54 columns (the panel never shrinks its type)`); break;
      case "terminal": if (!v.title || !Array.isArray(v.turns) || !v.turns.length || v.turns.some((tu: any) => !Array.isArray(tu?.lines) || !tu.lines.length)) problems.push(`${at}: terminal needs a title and turns with lines`); else if (v.skills && !(v.skills.lit >= 0 && v.skills.lit < v.skills.names?.length)) problems.push(`${at}: terminal skills.lit must index skills.names`); break;
      case "stack": if (!Array.isArray(v.skills) || v.skills.length < 3 || v.skills.length > 9 || !(v.lit >= 0 && v.lit < v.skills.length) || !Array.isArray(v.stages) || v.stages.length < 2 || v.stages.length > 3 || !v.tag) problems.push(`${at}: stack needs 3–9 skills, lit indexing one, a tag and 2–3 stages`); break;
      case "sort": { const n = v.note?.items?.length ?? 0; if (!n || !v.summary?.sections?.length || v.summary.sections.some((sec: any) => !sec.items?.length || sec.items.some((it: any) => !(it.from >= 0 && it.from < n) || !it.text))) problems.push(`${at}: sort needs note items and summary sections whose items name a note item (from) and a text`); break; }
      case "fanout": if (!v.banner || !v.center || !Array.isArray(v.targets) || v.targets.length < 2 || v.targets.length > 4) problems.push(`${at}: fanout needs a banner, a center and 2–4 targets`); break;
      case "grow": if (!v.file || !v.lines?.length || !v.adds?.length || !v.models?.length) problems.push(`${at}: grow needs a file, lines, adds and models`); break;
      case "scene":
        if (v.module !== `Scenes/${b.id}.scene.ts`) problems.push(`${at}: scene module must be Scenes/${b.id}.scene.ts`);
        if (!nonEmpty(v.concept)) problems.push(`${at}: scene needs a concept`);
        if (!Array.isArray(v.moments) || v.moments.some((m: any) => !nonEmpty(m?.cue) || typeof m?.show !== "string")) problems.push(`${at}: scene moments need a cue and a show each`);
        if (!Array.isArray(v.onScreenText) || v.onScreenText.some((s: unknown) => typeof s !== "string")) problems.push(`${at}: scene onScreenText must be strings`);
        break;
    }
    if ("url" in (v as object) && /^https?:\/\/([a-z0-9-]+\.)*(x\.com|twitter\.com)\//.test(v.url ?? "")) problems.push(`${at}: X/Twitter URLs are never captured`);
  });
  if (!concept && chapters === 0) problems.push("no chapters: set `chapter` on at least the opening beat");
  if (!concept && !script.beats[0]?.chapter) problems.push("first beat must open a chapter");
  const target = script.targetMinutes * 60;
  if (mode !== "voice" && (est < target * 0.75 || est > target * 1.25)) problems.push(`estimated runtime ${Math.round(est)}s is outside ±25% of target ${target}s`);
  for (const c of requireClasses) if (!classes.has(c)) problems.push(`required visual class missing: ${c}`);
  if (directed && mode === "essay") problems.push(...directedVisualProblems(script, directed));
  // `narrator` unset (a caller that does not know it) checks the added record only; a synthesized read is held word for word.
  if (mode === "voice" && post) problems.push(...narrationProblems(script, post, narrator === "clone" || narrator === "da", lexicon));
  // An explainer (or any essay-mode script) that adds a pointer sentence is held to saying it, word for word.
  if (mode === "essay" && script.added?.length) problems.push(...addedSpokenProblems(script));
  return { ok: problems.length === 0, problems, estimatedSeconds: est, classes: [...classes] };
}

/**
 * A concept run's scene files, as Build will stage them: every scene beat's module exists at Scenes/<id>.scene.ts and is
 * the bytes SceneCheck last linted clean (Scenes/manifest.json, same sha256).
 */
export function sceneFileProblems(script: Script, runDir: string): string[] {
  const out: string[] = [];
  const manifest = readSceneManifest(runDir);
  for (const b of script.beats) {
    if (b.visual.type !== "scene") continue;
    const file = join(runDir, b.visual.module);
    if (!existsSync(file)) { out.push(`${b.id}: ${b.visual.module} missing`); continue; }
    const rec = manifest?.scenes[b.id];
    if (!rec) out.push(`${b.id}: never linted (no Scenes/manifest.json entry) — run SceneCheck.ts lint`);
    else if (!rec.lint.ok) out.push(`${b.id}: its last lint failed (${rec.lint.report})`);
    else if (rec.sha256 !== sha256(readFileSync(file))) out.push(`${b.id}: ${b.visual.module} changed since it was linted`);
  }
  return out;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const run = argValue(argv, "--run");
  if (!run) { console.error("usage: ScriptLint.ts --run <slug|dir> [--require-classes a,b,c] [--json]"); process.exit(2); }
  const dir = resolveRunDir(run);
  const req = (argValue(argv, "--require-classes") ?? "").split(",").filter(Boolean) as VisualClass[];
  const metaPath = runPaths(dir).meta;
  const runMeta = existsSync(metaPath) ? readJson<RunMeta>(metaPath) : undefined;
  const mode = runMeta?.mode ?? "essay";
  const post = mode === "voice" ? readJson<Post>(join(runPaths(dir).source, "post.json")) : undefined;
  const visualsPath = meaningPaths(dir).visuals;
  const directed = mode === "essay" && existsSync(visualsPath) ? readJson<DirectedVisuals>(visualsPath) : undefined;
  const picture = mode === "voice" ? runPicture(dir) : "page";
  const script = loadScript(dir);
  const lexicon = mode === "voice" ? pronunciationMap(runPaths(dir).pronunciations) : {};
  const result = lintScript(script, req, mode, post, directed, 1, picture, runMeta?.narrator, lexicon);
  if (picture === "concept") { const files = sceneFileProblems(script, dir); result.problems.push(...files); result.ok = result.ok && files.length === 0; }
  if (hasFlag(argv, "--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`estimated ${Math.round(result.estimatedSeconds)}s · classes: ${result.classes.join(", ")}`);
    for (const p of result.problems) console.log(`✗ ${p}`);
    if (result.ok) console.log("✓ script ok");
  }
  process.exit(result.ok ? 0 : 1);
}
