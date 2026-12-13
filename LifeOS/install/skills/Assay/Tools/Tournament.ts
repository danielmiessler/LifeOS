/**
 * Tournament — a bracket in code over an injected pairwise judge.
 *
 * eval re-evaluation ISA, ISC-15/45/46: the bracket, the order
 * flip, the tie rule, the shuffled rerun, and the model bookkeeping are all
 * deterministic code here; the only model call is the pairwise judge handed
 * in. Every pair is judged TWICE with the order flipped: a winner that flips
 * with the order is position bias, not preference, and counts as a tie. The
 * whole bracket then runs a second time with shuffled seeding; a different
 * winner means the result is unstable and says so.
 *
 * A pair (champion, candidate) first asks Assay's judgment layer one choice question, both orders, under caller
 * `assay-pairwise` (eval-compile ISA F10); see "First tier" below. The bracket stays the escalation and,
 * while that caller is shadow, the verdict of record.
 *
 * Usage (tool contract; the real judge is VisionJudge pairwise for images or
 * the text pairwise in Judge.ts):
 *   bun Tournament.ts --candidates a.png,b.png,c.png --question "which better recovers the argument?" [--generator <model-id>] [--json]
 *   bun Tournament.ts --candidates v1.md,v2.md --question "..." --judges neon,opus [--sources a.txt,b.md] --generator <model-id> --out round.json
 *     (a named cross-lab panel over file candidates; the round record feeds Proof's climbed check, Assay ISA ISC-1480/1481)
 * Exit 0 stable winner · 1 unstable (or every pair tied) · 2 verifier unavailable.
 */
import { parseArgs } from 'node:util';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getLifeosDir } from '../../../LIFEOS/TOOLS/Paths.ts';
import { parseClaudeId } from '../../../LIFEOS/TOOLS/models.ts';
import { invariant } from '../../../LIFEOS/TOOLS/Invariant.ts';
import type { PairwiseCalibrationStatus } from './PairwiseCalibrate.ts';
import { guardVisionRequest } from './OpenAIVision.ts';

export type Winner = 'A' | 'B' | 'tie';
export interface PairVerdict { winner: Winner; reason: string; executed_model?: string }
/** One pairwise call: A first, B second. The tool never sees what A and B are. */
export type PairwiseJudge = (a: string, b: string, question: string) => Promise<PairVerdict>;

export interface PairLog {
  a: string;
  b: string;
  /** verdict with (a, b) in that order */
  forward: PairVerdict;
  /** verdict with the order flipped, mapped back to a/b */
  flipped: PairVerdict;
  /** the pair's result after the flip rule: a flipped winner is a tie */
  result: Winner;
  position_bias: boolean;
}

export interface TournamentResult {
  winner: string | null;
  /** the bracket order the winner was found on */
  seeding: string[];
  log: PairLog[];
  /** ISC-45: the shuffled rerun's winner, and whether it agreed */
  rerun: { seeding: string[]; winner: string | null; log: PairLog[] } | null;
  stable: boolean;
  /** ISC-46 */
  models: { generator: string | null; judge: string; same_family: boolean };
  exit: 0 | 1 | 2;
  summary: string;
  provisional: boolean;
  provisional_reason: string;
  model_provenance: string;
  label_basis: 'principal' | 'assistant' | 'mixed' | 'unspecified';
  human_validated: boolean;
  /** F10 ISC-50..52: the judgment-layer first tier on a two-candidate pair; null when none was configured */
  first_tier: FirstTierRecord | null;
}

export const EXIT_STABLE = 0;
export const EXIT_UNSTABLE = 1;
export const EXIT_UNAVAILABLE = 2;
export const DEFAULT_CONCURRENCY = 8;

type JudgeExecutor = <T>(task: () => Promise<T>) => Promise<T>;

function concurrencyLimiter(concurrency: number): JudgeExecutor {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('concurrency must be a positive integer');
  }
  let active = 0;
  const queued: Array<() => void> = [];
  const release = () => {
    active--;
    queued.shift()?.();
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= concurrency) await new Promise<void>((resolve) => queued.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

/** Judge one pair both ways. Forward and flipped must agree on a winner or the pair is a tie. */
export async function judgePair(judge: PairwiseJudge, a: string, b: string, question: string, execute: JudgeExecutor = (task) => task()): Promise<PairLog> {
  const [forward, raw] = await Promise.all([
    execute(() => judge(a, b, question)),
    execute(() => judge(b, a, question)),
  ]);
  for (const verdict of [forward, raw]) {
    if (!verdict || !['A', 'B', 'tie'].includes(verdict.winner) || typeof verdict.reason !== 'string') {
      throw new Error('pairwise judge returned a malformed verdict');
    }
  }
  // map the flipped verdict back into a/b terms
  const flipped: PairVerdict = { ...raw, winner: raw.winner === 'A' ? 'B' : raw.winner === 'B' ? 'A' : 'tie', reason: raw.reason };
  const agree = forward.winner === flipped.winner;
  const result: Winner = agree ? forward.winner : 'tie';
  const position_bias = !agree && forward.winner !== 'tie' && flipped.winner !== 'tie';
  return { a, b, forward, flipped, result, position_bias };
}

/**
 * Single-elimination over the seeding order. A tie keeps the earlier seed
 * (the incumbent) so the bracket always resolves; the tie is visible in the
 * log, and the shuffled rerun catches a winner that only won on seeding.
 */
export async function runBracket(candidates: string[], judge: PairwiseJudge, question: string, concurrency = DEFAULT_CONCURRENCY, execute = concurrencyLimiter(concurrency)): Promise<{ winner: string | null; log: PairLog[] }> {
  const log: PairLog[] = [];
  let round = [...candidates];
  while (round.length > 1) {
    const matches = [] as Array<{ a: string; b?: string }>;
    for (let i = 0; i < round.length; i += 2) {
      const a = round[i]!;
      const b = round[i + 1];
      matches.push({ a, b });
    }
    const results = await Promise.all(matches.map(async ({ a, b }) => {
      if (b === undefined) return { winner: a, log: null }; // bye
      const pair = await judgePair(judge, a, b, question, execute);
      return { winner: pair.result === 'B' ? b : a, log: pair };
    }));
    const next: string[] = [];
    for (const result of results) {
      if (result.log) log.push(result.log);
      next.push(result.winner);
    }
    round = next;
  }
  return { winner: round[0] ?? null, log };
}

/** Deterministic shuffle (mulberry32) so a rerun is reproducible from its seed. */
export function shuffled<T>(items: T[], seed: number): T[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Model family for the same-family flag: Claude ids parse to their family, everything else is its vendor prefix (`gpt-…` → gpt, `gemini-…` → gemini). */
export function familyOf(id: string | null | undefined): string | null {
  if (!id) return null;
  const c = parseClaudeId(id);
  if (c) return `claude-${c.family}`;
  const m = id.toLowerCase().match(/^([a-z]+)/);
  return m ? m[1]! : id.toLowerCase();
}

export function sameFamily(generator: string | null | undefined, judge: string): boolean {
  const g = familyOf(generator);
  return g !== null && g === familyOf(judge);
}

// ── A cross-lab panel and the climb record (Assay ISA ISC-1480, ISC-1481) ─────────────────────────────────

/** Several judges as one: each reads the same ordering; a side wins only when every judge picks it, else a tie. */
export function panelJudge(seats: { name: string; judge: PairwiseJudge }[]): PairwiseJudge {
  invariant(seats.length >= 2, 'a panel needs at least two judges');
  return async (a, b, question) => {
    const vs = await Promise.all(seats.map((s) => s.judge(a, b, question)));
    const first = vs[0]!.winner;
    const agreed = first !== 'tie' && vs.every((v) => v.winner === first);
    return {
      winner: agreed ? first : 'tie',
      reason: seats.map((s, i) => `${s.name}: ${vs[i]!.winner} (${vs[i]!.reason.replace(/\s+/g, ' ').slice(0, 240)})`).join(' | '),
      executed_model: vs.map((v) => v.executed_model ?? 'unknown').join('+'),
    };
  };
}

/** A judge over file candidates: the bracket keeps the paths, the judge reads each file's text. */
export function fileTextJudge(judge: PairwiseJudge, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): PairwiseJudge {
  return (a, b, question) => judge(read(a), read(b), question);
}

/** The sha256 of a text's body: a leading YAML frontmatter block removed, then trimmed, so a status flip never unbinds it. Pure. */
export function bodySha256(text: string): string {
  return createHash('sha256').update(text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()).digest('hex');
}

export const ROUND_SCHEMA = 'tournament-round/4';
/** A challenger must change at least this share of the holder's words, so a tie means something (r 2026-12-10: Fable 10%, Neon 5%; unmeasured, tune on labels). */
export const MIN_CHALLENGER_CHANGE = 0.05;
/** An artifact still counts as the climb's holder after a change this small (a typo fix), measured the same way. */
export const MAX_POST_CLIMB_EDIT = 0.01;

/** The share of words that differ between two texts' bodies: 1 - LCS / longer length, over whitespace tokens. Pure. */
export function wordChange(a: string, b: string): number {
  const strip = (t: string) => t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').split(/\s+/).filter(Boolean);
  const x = strip(a), y = strip(b);
  const n = Math.max(x.length, y.length);
  if (n === 0) return 0;
  let prev = new Uint32Array(y.length + 1), cur = new Uint32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    [prev, cur] = [cur, prev];
    cur.fill(0);
  }
  return 1 - prev[y.length]! / n;
}
export interface RoundCandidate { path: string; sha256: string; body_sha256: string }
export interface RoundRecord {
  schema: typeof ROUND_SCHEMA;
  ran_at: string;
  /** the id of the round this one continues, or null for a climb's first round: rounds chain by digest */
  previous: string | null;
  question: string;
  generator: string | null;
  /** the generator's lab (vendor), resolved when the round ran */
  generator_lab: string | null;
  judges: { name: string; model: string; lab: string }[];
  sources: { path: string; sha256: string }[];
  candidates: RoundCandidate[];
  winner: RoundCandidate | null;
  stable: boolean;
  /** whether the shuffled rerun ran; a round without it proves no stability and never counts */
  rerun: boolean;
  /** each pair's reading per ordering, so a lab split can be audited later */
  readings: { a: string; b: string; result: Winner; forward: string; flipped: string }[];
  /** the change between this round's first candidate (the incumbent) and each challenger, as wordChange */
  challenger_change: number[];
  /** Tournament's exit: 0 a stable winner, 1 unstable or every pair tied (no challenger beat the field), 2 the verifier failed */
  exit: 0 | 1 | 2;
  same_family: boolean;
  summary: string;
  /** HMAC-SHA256 of the record without this field, under the Keychain key; set by storeRound, checked by loadRound */
  sig?: string;
}

/** The macOS login Keychain item whose key signs every stored round. */
export const ROUND_KEY_SERVICE = 'lifeos-tournament-rounds';

/**
 * The round-signing key, read from the Keychain; `create` makes it on the first store. There is no environment
 * override: a key a caller could set for one command would let it sign its own rounds (the SendGate rule).
 */
export function roundKey(create = false): string | null {
  const read = (): string | null => {
    try { const k = execFileSync('security', ['find-generic-password', '-s', ROUND_KEY_SERVICE, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); return k.length >= 16 ? k : null; } catch { return null; }
  };
  const have = read();
  if (have || !create) return have;
  try { execFileSync('security', ['add-generic-password', '-a', 'lifeos', '-s', ROUND_KEY_SERVICE, '-w', randomBytes(32).toString('hex')], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 5000 }); } catch { /* raced or denied: the read below decides */ }
  return read();
}

/** The signature over a record with its sig field left out. Pure. */
export function signRound(rec: RoundRecord, key: string): string {
  const { sig: _sig, ...rest } = rec;
  return createHmac('sha256', key).update(JSON.stringify(rest)).digest('hex');
}

/**
 * Where Tournament keeps its round records: content-addressed (the file name is the sha256 of its bytes), written only by
 * Tournament's CLI, read by Proof's climbed check by id. NODE_ENV=test may point it elsewhere. (Assay ISA ISC-1481.)
 */
export function roundsDir(): string {
  const o = process.env.LIFEOS_TOURNAMENT_ROUNDS;
  return o && process.env.NODE_ENV === 'test' ? o : join(getLifeosDir(), 'MEMORY', 'STATE', 'Tournament', 'rounds');
}

/** The record one round leaves for Proof's climbed check. Reads the candidate and source files. */
export function roundRecord(r: TournamentResult, o: { candidates: string[]; question: string; generator: string | null; generatorLab: string | null; judges: { name: string; model: string; lab: string }[]; sources: string[]; previous: string | null; ranAt?: string }): RoundRecord {
  const cand = (p: string): RoundCandidate => {
    const bytes = readFileSync(p);
    return { path: resolve(p), sha256: createHash('sha256').update(bytes).digest('hex'), body_sha256: bodySha256(bytes.toString('utf8')) };
  };
  const candidates = o.candidates.map(cand);
  return {
    schema: ROUND_SCHEMA, ran_at: o.ranAt ?? new Date().toISOString(), previous: o.previous, question: o.question,
    generator: o.generator, generator_lab: o.generatorLab, judges: o.judges,
    sources: o.sources.map((p) => ({ path: resolve(p), sha256: createHash('sha256').update(readFileSync(p)).digest('hex') })),
    candidates, winner: r.winner ? candidates[o.candidates.indexOf(r.winner)] ?? null : null,
    stable: r.stable, rerun: r.rerun !== null, exit: r.exit, same_family: r.models.same_family, summary: r.summary,
    readings: [...r.log, ...(r.rerun?.log ?? [])].map((p) => ({ a: resolve(p.a), b: resolve(p.b), result: p.result, forward: p.forward.reason.slice(0, 600), flipped: p.flipped.reason.slice(0, 600) })),
    challenger_change: o.candidates.slice(1).map((c) => wordChange(readFileSync(o.candidates[0]!, 'utf8'), readFileSync(c, 'utf8'))),
  };
}

/** Writes a round into the store and returns its id, the sha256 of the bytes written. */
export function storeRound(rec: RoundRecord, dir: string = roundsDir(), key: string | null = roundKey(true)): string {
  invariant(key !== null && key.length >= 16, `no round-signing key: the Keychain item ${ROUND_KEY_SERVICE} could not be read or made`);
  invariant(rec.schema === ROUND_SCHEMA, `a stored round is ${ROUND_SCHEMA}`);
  invariant(rec.candidates.length >= 2 && rec.judges.length >= 1, 'a stored round names its candidates and judges');
  invariant(rec.winner === null || rec.candidates.some((c) => c.sha256 === rec.winner!.sha256), "a stored round's winner is one of its candidates");
  const text = JSON.stringify({ ...rec, sig: signRound(rec, key) }, null, 2) + '\n';
  const id = createHash('sha256').update(text).digest('hex');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return id;
}

/**
 * A stored round by id: the file's bytes must hash to the id and carry a signature under the Keychain key, or it is
 * refused. A file written by hand, even one named by its own hash, has no valid signature (Sol audit 3, 2026-12-10).
 */
export function loadRound(id: string, dir: string = roundsDir(), key: string | null = roundKey()): RoundRecord {
  invariant(/^[0-9a-f]{64}$/.test(id), `a round id is a sha256: ${id}`);
  const text = readFileSync(join(dir, `${id}.json`), 'utf8');
  invariant(createHash('sha256').update(text).digest('hex') === id, `round ${id.slice(0, 12)} does not hash to its id`);
  const rec = JSON.parse(text) as RoundRecord;
  invariant(key !== null, `round ${id.slice(0, 12)} cannot be checked: no round-signing key in the Keychain`);
  const want = Buffer.from(signRound(rec, key), 'hex'), got = Buffer.from(typeof rec.sig === 'string' && /^[0-9a-f]{64}$/.test(rec.sig) ? rec.sig : '', 'hex');
  invariant(want.length === got.length && timingSafeEqual(want, got), `round ${id.slice(0, 12)} is not signed by Tournament`);
  return rec;
}

/**
 * Why these rounds, given in climb order with their ids, do not show a climb that ended on `artifactText`, or null.
 * A climb is two or more rounds chained by digest, read by judges from two or more labs with at least one lab other than
 * the generator's, the same question, judges and sources in every round, and the shuffled rerun in every round. The
 * first round has a stable winner among its own candidates. Every challenger changes at least MIN_CHALLENGER_CHANGE of
 * the incumbent's words. Each later round carries the previous
 * holder and a challenger no earlier round saw, and is held by whoever won it, or by the previous holder when no
 * challenger beat the field (Tournament exit 1: tied or unstable, the rule HillClimb keeps the incumbent on). A round
 * whose verifier failed (exit 2) holds nothing. The last two rounds are held by the same body, and that body is the
 * artifact's, or differs from it by at most MAX_POST_CLIMB_EDIT (a typo fix). Reads the holder's file only for that
 * last case. (Assay ISA ISC-1481.)
 */
export function climbProblem(rounds: { id: string; record: RoundRecord }[], artifactText: string): string | null {
  if (rounds.length < 2) return `a climb needs at least two recorded rounds; ${rounds.length} given`;
  if (new Set(rounds.map((r) => r.id)).size !== rounds.length) return 'the same round is listed twice';
  const seen = new Set<string>();
  const holders: string[] = [];
  for (const [i, { record: r }] of rounds.entries()) {
    const n = i + 1;
    if (r.schema !== ROUND_SCHEMA) return `round ${n} is not a ${ROUND_SCHEMA} record`;
    if (i > 0 && r.previous !== rounds[i - 1]!.id) return `round ${n} does not continue round ${i} (its previous is ${String(r.previous).slice(0, 12)})`;
    const labs = new Set(r.judges.map((j) => j.lab));
    if (r.judges.length < 2 || labs.size < 2) return `round ${n} was read from ${labs.size} lab; a climb needs judges from two labs`;
    if (!r.rerun) return `round ${n} skipped the shuffled rerun, so it proves no stability`;
    if (i > 0) {
      const f = rounds[0]!.record, key = (x: RoundRecord) => JSON.stringify([x.question, x.judges.map((j) => j.model).sort(), x.sources.map((s) => s.sha256).sort()]);
      if (key(r) !== key(f)) return `round ${n} changed the question, the judges or the sources from round 1`;
    }
    if (r.exit === 2) return `round ${n}'s verifier failed (${r.summary}); it holds nothing`;
    let holder: string;
    if (r.exit === 0 && r.stable && r.winner) {
      if (!r.candidates.some((c) => c.sha256 === r.winner!.sha256 && c.body_sha256 === r.winner!.body_sha256)) return `round ${n}'s winner is not one of its candidates`;
      holder = r.winner.body_sha256;
    } else if (i > 0 && r.exit === 1) holder = holders[i - 1]!;
    else return `round ${n} had no stable winner (${r.summary})`;
    // Every round's challengers are measured against its first candidate; from round 2 on that is the previous holder.
    if (r.challenger_change.length === 0 || r.challenger_change.some((x) => x < MIN_CHALLENGER_CHANGE)) return `round ${n}'s challenger changes ${Math.round(Math.min(...r.challenger_change, 0) * 1000) / 10}% of the words; a challenger must change at least ${MIN_CHALLENGER_CHANGE * 100}%, or a tie means nothing`;
    if (i > 0) {
      if (r.candidates[0]?.body_sha256 !== holders[i - 1]) return `round ${n} did not seed round ${i}'s holder first as its incumbent`;
      if (!r.candidates.some((c) => !seen.has(c.body_sha256))) return `round ${n} brought no new challenger`;
      if (r.challenger_change.length === 0 || r.challenger_change.some((x) => x < MIN_CHALLENGER_CHANGE)) return `round ${n}'s challenger changes ${Math.round(Math.min(...r.challenger_change, 0) * 1000) / 10}% of the words; a challenger must change at least ${MIN_CHALLENGER_CHANGE * 100}%, or a tie means nothing`;
    }
    for (const c of r.candidates) seen.add(c.body_sha256);
    holders.push(holder);
  }
  const last = holders[holders.length - 1]!, prev = holders[holders.length - 2]!;
  if (last !== prev) return 'the last two rounds were held by different bodies: the climb had not stopped improving';
  if (last !== bodySha256(artifactText)) {
    // A typo fix after the climb keeps it: the holder's text is on disk at its recorded path, and the change is tiny.
    const final = rounds[rounds.length - 1]!.record.candidates.find((c) => c.body_sha256 === last);
    let holderText: string | null = null;
    try { holderText = final ? readFileSync(final.path, 'utf8') : null; } catch { holderText = null; }
    if (!holderText || bodySha256(holderText) !== last) return "the climb's holder is not this artifact's body, and its recorded text is gone, so a later edit cannot be measured";
    const change = wordChange(holderText, artifactText);
    if (change > MAX_POST_CLIMB_EDIT + 1e-9) return `the artifact changes ${Math.round(change * 1000) / 10}% of the climb holder's words; past ${MAX_POST_CLIMB_EDIT * 100}% it needs its own climb`;
  }
  return null;
}

// ── First tier: one judgment-layer choice question before any judge model ─────────────────────────────────
//
// eval-compile ISA F10 (ISC-50..53). A side-by-side of two candidates (champion first, candidate second,
// the order Compile emits) first asks Assay's judgment layer ONE choice question, candidate / champion / same, twice
// with the order flipped, so position bias cancels the way judgePair cancels it. The engine call is injected
// (PairAsk), so nothing here imports an engine; only the CLI binds it to Assay's judge(). Whether an answer may act is
// decide()'s call, carried back in each answer's verdict: this file never reads a threshold. While the caller is shadow
// the bracket still runs and decides, and the result records both verdicts and whether they agreed (ISC-51). Once it
// enforces, two orderings that agree on candidate or champion, each cleared by decide() in enforce mode, are the
// verdict and the pairwise judge never runs (ISC-52); a split, a `same`, or an answer below threshold escalates to the
// bracket. A bracket of three or more keeps today's path. Image pairs ride as attached images (ISC-53); a pair with one
// image and one text candidate, or a format the engine does not take, has nothing the engine can compare, so the
// bracket decides.

export const PAIRWISE_CALLER = 'assay-pairwise';
export const PAIRWISE_QUESTION = 'pairwise';
export const PAIR_OPTIONS = ['candidate', 'champion', 'same'] as const;
export type PairOption = (typeof PAIR_OPTIONS)[number];
/** The engine takes at most this many images in one question (Clef-omni's limit, Assay ISA M6). */
export const MAX_PAIR_MEDIA = 4;
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
/** The image formats the engine accepts as attachments (Engine.ts MEDIA_LIMITS); GIF reaches the bracket only. */
const ENGINE_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const CONTENT_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

/** An image attached to the question: bytes as base64 plus a content type. Never a path. */
export interface PairMedia { data: string; contentType: string }
export interface PairChoiceQuestion { type: 'choice'; instructions: string; criteria: Record<PairOption, string> }
/** One question's answer plus decide()'s verdict on it, the shape Assay's judge() returns per question id. */
export interface PairJudgment {
  answer: { type: string; choice?: string; confidence?: number; probabilities?: Record<string, number> };
  verdict: { act: boolean; wouldAct?: boolean | null; mode: string; effectiveMode?: string; reason: string };
  model?: string;
}
/** The injected judgment-layer call: one state, one question map, optional attached images. */
export type PairAsk = (state: string, questions: Record<string, PairChoiceQuestion>, media?: PairMedia[]) => Promise<Record<string, PairJudgment>>;

export interface FirstTierOptions {
  /** The engine call; absent with `unavailable` set when this runtime cannot ask (caller unregistered, Assay not loadable). */
  ask?: PairAsk;
  /** Why the first tier cannot run here. The bracket decides, and the JSON says so. */
  unavailable?: string;
  /** --allow-identity: image pairs pass the same identity guard every pixel egress path uses (OpenAIVision.ts). */
  allowIdentity?: boolean;
  /** Explicit permission to attach public images to the first-tier remote request. */
  publicMaterial?: boolean;
}

export interface FirstTierOrdering {
  /** which candidate the question showed first */
  first: 'champion' | 'candidate';
  choice: PairOption;
  confidence: number;
  act: boolean;
  would_act: boolean | null;
  mode: string;
  /** decide()'s effective mode for this question (caller mode narrowed by a shadow question row), when it reported one */
  effective_mode: string | null;
  reason: string;
  model: string | null;
}

export interface FirstTierRecord {
  caller: typeof PAIRWISE_CALLER;
  question: typeof PAIRWISE_QUESTION;
  /** decided: the verdict stands, no judge ran · escalated: enforcing, but split, same or below threshold · shadow:
   * observed while the bracket decides · unavailable: not asked or no usable answer · not-applicable: three or more candidates */
  status: 'decided' | 'escalated' | 'shadow' | 'unavailable' | 'not-applicable';
  /** both orderings' shared answer, `split` when they differ, null when nothing was answered */
  verdict: PairOption | 'split' | null;
  orderings: FirstTierOrdering[];
  reason: string;
  /** what the bracket decided on the same pair, when it ran: `none` is no stable winner */
  bracket_verdict: 'candidate' | 'champion' | 'none' | null;
  /** first tier and bracket agree (candidate↔candidate, champion↔champion, same or split↔none); null when either is missing */
  agreed: boolean | null;
}

export const isImageCandidate = (c: string): boolean => IMAGE_RE.test(c);

/** The one choice question both orderings ask. Pure. */
/**
 * The image pairwise judge, bound to its material policy. Gemini is the image judge and receives only public material,
 * so a bracket over private images is refused unless the caller passes `--public` (publicMaterial), exactly as
 * VisionJudge.ts pairwise does; nothing here widens that policy.
 */
export function imagePairwiseJudge(
  opts: { allowIdentity?: boolean; publicMaterial?: boolean },
  judgeImagePairwise: (a: string, b: string, question: string, allowIdentity?: boolean, publicMaterial?: boolean) => ReturnType<PairwiseJudge>,
): PairwiseJudge {
  return (a, b, q) => judgeImagePairwise(a, b, q, opts.allowIdentity ?? false, opts.publicMaterial ?? false);
}

export function pairQuestion(question: string): PairChoiceQuestion {
  return {
    type: 'choice',
    instructions: question,
    criteria: {
      candidate: `The CANDIDATE (the new version) better satisfies: ${question}`,
      champion: `The CHAMPION (the last accepted version) better satisfies: ${question}`,
      same: 'Neither is meaningfully better: too close to call',
    },
  };
}

/**
 * The state and attached images for one ordering. Image candidates travel as media in the order shown and the state
 * names them only by position (ISC-53). Text candidates go through as literal text.
 */
export function pairStateOf(champion: string, candidate: string, question: string, first: 'champion' | 'candidate'): { state: string; media: PairMedia[] } {
  const order = first === 'champion' ? [['CHAMPION', champion], ['CANDIDATE', candidate]] as const : [['CANDIDATE', candidate], ['CHAMPION', champion]] as const;
  // An image is never read as text: a mixed pair or an image the engine cannot take is refused before any bytes move.
  const problem = pairMediaProblem(champion, candidate);
  if (problem) throw new Error(problem);
  const images = isImageCandidate(champion);
  const media: PairMedia[] = images ? order.map(([, c]) => ({ data: readFileSync(c).toString('base64'), contentType: CONTENT_TYPES[c.slice(c.lastIndexOf('.') + 1).toLowerCase()]! })) : [];
  if (media.length > MAX_PAIR_MEDIA) throw new Error(`a pairwise question carries at most ${MAX_PAIR_MEDIA} images`);
  const body = order.map(([label, c], i) => `## ${label}\n${images ? `Attached image ${i + 1}.` : c}`).join('\n\n');
  const state = `## QUESTION\n${question}\n\nCompare the CANDIDATE (the new version) with the CHAMPION (the last accepted version). Answer candidate, champion, or same.\n\n${body}`;
  return { state, media };
}

/** Why this pair cannot reach the engine as one comparable question, or null when it can. Pure. */
export function pairMediaProblem(champion: string, candidate: string): string | null {
  const a = isImageCandidate(champion), b = isImageCandidate(candidate);
  if (a !== b) return 'one candidate is an image and the other is not, so there is nothing the engine can compare';
  if (a && !(ENGINE_IMAGE_RE.test(champion) && ENGINE_IMAGE_RE.test(candidate))) return 'the engine takes PNG, JPEG or WebP attachments, not GIF';
  return null;
}

function orderingOf(first: 'champion' | 'candidate', judged: Record<string, PairJudgment>): FirstTierOrdering {
  const j = judged?.[PAIRWISE_QUESTION];
  const a = j?.answer;
  if (!j || a?.type !== 'choice' || !PAIR_OPTIONS.includes(a.choice as PairOption) || typeof a.confidence !== 'number' || !Number.isFinite(a.confidence)
    || typeof j.verdict?.act !== 'boolean' || typeof j.verdict.mode !== 'string') {
    throw new Error('judgment layer returned a malformed pairwise answer');
  }
  return { first, choice: a.choice as PairOption, confidence: a.confidence, act: j.verdict.act, would_act: j.verdict.wouldAct ?? null, mode: j.verdict.mode, effective_mode: typeof j.verdict.effectiveMode === 'string' ? j.verdict.effectiveMode : null, reason: String(j.verdict.reason ?? ''), model: j.model ?? null };
}

/** An ordering that may decide: decide() cleared it AND it says it ran in enforce mode. An `act` from a shadow verdict is
 * a malformed answer, never a licence (defence in depth: Assay's decide() never returns that pair). */
function enforcedClear(o: FirstTierOrdering): boolean {
  return o.act && o.mode === 'enforce' && (o.effective_mode === null || o.effective_mode === 'enforce');
}

/** Ask the one choice question both ways and read the pair. Never throws: an engine failure is `unavailable`. */
export async function askFirstTier(champion: string, candidate: string, question: string, tier: FirstTierOptions): Promise<FirstTierRecord> {
  const record = (status: FirstTierRecord['status'], verdict: FirstTierRecord['verdict'], orderings: FirstTierOrdering[], reason: string): FirstTierRecord =>
    ({ caller: PAIRWISE_CALLER, question: PAIRWISE_QUESTION, status, verdict, orderings, reason, bracket_verdict: null, agreed: null });
  if (!tier.ask) return record('unavailable', null, [], tier.unavailable ?? 'no judgment-layer call supplied');
  const problem = pairMediaProblem(champion, candidate);
  if (problem) return record('unavailable', null, [], `${problem}: the bracket decides`);
  // Image bytes leave the machine here, so the vision identity guard runs before any read, exactly as VisionJudge does.
  if (isImageCandidate(champion)) {
    if (!tier.publicMaterial) return record('unavailable', null, [], 'public material approval is required for image attachments');
    try {
      for (const c of [champion, candidate]) guardVisionRequest(c, tier.allowIdentity ?? false);
    } catch (e) {
      return record('unavailable', null, [], `${(e as Error).message}: the bracket decides`);
    }
  }
  const ask = tier.ask;
  const questions = { [PAIRWISE_QUESTION]: pairQuestion(question) };
  let orderings: FirstTierOrdering[];
  try {
    orderings = await Promise.all((['champion', 'candidate'] as const).map(async (first) => {
      const { state, media } = pairStateOf(champion, candidate, question, first);
      return orderingOf(first, await ask(state, questions, media.length ? media : undefined));
    }));
  } catch (e) {
    return record('unavailable', null, [], `judgment layer unavailable: ${(e as Error).message}`);
  }
  const [x, y] = orderings as [FirstTierOrdering, FirstTierOrdering];
  const verdict: PairOption | 'split' = x.choice === y.choice ? x.choice : 'split';
  if (x.mode !== 'enforce' || y.mode !== 'enforce') {
    return record('shadow', verdict, orderings, `${PAIRWISE_CALLER} is ${x.mode !== 'enforce' ? x.mode : y.mode}: observed, the bracket decides`);
  }
  if ((verdict === 'candidate' || verdict === 'champion') && enforcedClear(x) && enforcedClear(y)) {
    return record('decided', verdict, orderings, `both orderings answered ${verdict} and decide() cleared each in enforce mode`);
  }
  const why = verdict === 'split' ? `the orderings disagree (${x.choice} / ${y.choice}): position bias`
    : verdict === 'same' ? 'both orderings answered same'
    : `below threshold (${[x, y].filter((o) => !o.act).map((o) => o.reason).join('; ')})`;
  return record('escalated', verdict, orderings, `${why}: escalated to the bracket`);
}

/** The bracket's verdict on a two-candidate pair, in first-tier terms. */
function bracketVerdictOf(champion: string, candidate: string, winner: string | null): 'candidate' | 'champion' | 'none' {
  return winner === candidate ? 'candidate' : winner === champion ? 'champion' : 'none';
}

function agreementOf(tier: FirstTierRecord, bracket: 'candidate' | 'champion' | 'none'): boolean | null {
  if (tier.verdict === null) return null;
  return tier.verdict === 'candidate' || tier.verdict === 'champion' ? tier.verdict === bracket : bracket === 'none';
}

/** The media shape Assay's ask() carries to the engine (Engine.ts EngineMedia, images only here). */
export interface AssayMedia { images: { content_type: string; base64: string }[] }
/** Assay's own test seams, passed through untouched; the CLI never sets them. */
export interface AssaySeams { fetchImpl?: typeof fetch; apiKey?: string; logPath?: string; env?: NodeJS.ProcessEnv }
/**
 * The CLI's engine call: Assay's judge() under caller `assay-pairwise`, which writes the judgment-layer ledger line
 * and returns decide()'s verdict per question. Image candidates go as `media.images` in the same call, in the order
 * the state names them (ISC-53); ask() sends them to the engine and keeps them out of the ledger.
 */
export type AssayJudge = (state: string, questions: Record<string, PairChoiceQuestion>, opts: { caller: string; callersPath?: string; media?: AssayMedia } & AssaySeams) => Promise<Record<string, PairJudgment>>;
export function judgmentLayerAsk(judge: AssayJudge, opts: { callersPath?: string } & AssaySeams = {}): PairAsk {
  const { callersPath, ...seams } = opts;
  return async (state, questions, media) => {
    const attached = media?.length ? { media: { images: media.map((m) => ({ content_type: m.contentType, base64: m.data })) } } : {};
    return judge(state, questions, { caller: PAIRWISE_CALLER, callersPath, ...seams, ...attached });
  };
}

/** The `assay-pairwise` row as it is first registered: shadow, fail open, no enforce evidence. */
export function pairwiseCallerRow(): Record<string, unknown> {
  return {
    mode: 'shadow',
    note: 'First tier of a side-by-side (eval-compile ISA F10): one choice question, candidate / champion / same, asked twice with the order flipped, before any judge model runs. Shadow until principal labels earn enforce; while shadow, Tournament\'s bracket decides and the agreement is recorded in its JSON.',
    ground_truth: {},
    corrective: {},
    fail: 'open',
    budget: { calls_per_day: 1000, tokens_per_day: 2000000 },
    thresholds: {},
    enforce_evidence: null,
    enforce_bar: 0.85,
  };
}

/**
 * Register caller `assay-pairwise` and its `pairwise` question, both shadow, in the caller registry. Idempotent: a row
 * already present is left exactly as it is, and a present caller missing the question gets only the question. The
 * question row goes through Assay's registerQuestion, the sanctioned writer; this adds only the caller row it needs.
 * Never runs on import: the main session calls it, or `bun Tournament.ts --register-caller`.
 */
export async function registerPairwiseCaller(opts: { callersPath?: string } = {}): Promise<{ path: string; caller: 'added' | 'present'; question: 'added' | 'present' }> {
  const { defaultCallersPath, loadRegistry, registerQuestion, validateCallers } = await import('../../../LIFEOS/ASSAY/Assay.ts');
  const path = opts.callersPath ?? defaultCallersPath();
  // A writer must never turn a malformed or missing registry into an empty one.
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  invariant(raw && typeof raw === 'object' && !Array.isArray(raw), `${path}: the caller registry must be a JSON object`);
  const { callers } = loadRegistry(path);
  let caller: 'added' | 'present' = 'present';
  if (!Object.hasOwn(raw, PAIRWISE_CALLER)) {
    const row = pairwiseCallerRow();
    invariant(row.mode === 'shadow' && row.enforce_evidence === null, `${PAIRWISE_CALLER} is first registered in shadow, never enforce`);
    validateCallers({ ...callers, [PAIRWISE_CALLER]: row as never });
    raw[PAIRWISE_CALLER] = row;
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(raw, null, 2) + '\n', { flag: 'wx', mode: statSync(path).mode & 0o777 });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    caller = 'added';
  }
  const current = loadRegistry(path).callers[PAIRWISE_CALLER]!;
  if (Object.hasOwn(current.thresholds, PAIRWISE_QUESTION) || Object.hasOwn(current.ground_truth, PAIRWISE_QUESTION)) return { path, caller, question: 'present' };
  registerQuestion(PAIRWISE_CALLER, PAIRWISE_QUESTION, { callersPath: path });
  return { path, caller, question: 'added' };
}

export interface TournamentOptions {
  judge: PairwiseJudge;
  question: string;
  /** the model that produced the candidates, when known */
  generator?: string | null;
  /** the model behind `judge` */
  judgeModel: string;
  /** a panel's models: same_family holds only when every one is the generator's family (ISC-1480) */
  judgeModels?: string[];
  /** seed for the shuffled rerun; the default is fixed so runs are reproducible */
  seed?: number;
  /** Diagnostic only: omitting the rerun cannot establish verified stability. */
  rerun?: boolean;
  /** Maximum simultaneous judge requests across both brackets. */
  concurrency?: number;
  /** Status of an explicitly supplied, provenance-bound principal-label calibration record. */
  calibration?: PairwiseCalibrationStatus;
  /** Native CLI binding; injected judges do not inherit a calibration record by default. */
  calibrationRuntime?: 'text' | 'image';
  /** F10: ask the judgment layer first on a two-candidate pair (champion first, candidate second). */
  firstTier?: FirstTierOptions;
}

export async function runTournament(candidates: string[], opts: TournamentOptions): Promise<TournamentResult> {
  const sameAll = opts.judgeModels?.length ? opts.judgeModels.every((m) => sameFamily(opts.generator, m)) : sameFamily(opts.generator, opts.judgeModel);
  const models = { generator: opts.generator ?? null, judge: opts.judgeModel, same_family: sameAll };
  const seeding = [...candidates];
  const record = opts.calibration?.record;
  const bound = opts.calibration?.earned && record?.earned && opts.calibrationRuntime === record.mode
    && record.question === opts.question && record.requested_model === opts.judgeModel;
  const evidence = {
    provisional: !bound,
    provisional_reason: bound ? 'earned' : opts.calibration?.earned ? 'calibration is not bound to this executing judge and criterion' : opts.calibration?.reason ?? 'no pairwise calibration record supplied',
    model_provenance: 'models names configured models; executed_model in each verdict is observed when available',
    label_basis: record?.label_basis ?? 'unspecified',
    human_validated: bound === true && record?.human_validated === true,
  };
  const flag = (s: string) => (models.same_family ? `${s} · SAME FAMILY: generator and judge are both ${familyOf(opts.judgeModel)}` : s);
  if (candidates.length < 2 || new Set(candidates).size !== candidates.length) {
    return { ...evidence, winner: null, seeding, log: [], rerun: null, stable: false, models, exit: EXIT_UNSTABLE, summary: flag('comparison requires at least two distinct candidates without duplicate entries'), first_tier: null };
  }
  // F10: on a pair, the judgment layer answers first. A decided first tier is the verdict and no judge runs.
  let firstTier: FirstTierRecord | null = null;
  if (opts.firstTier && candidates.length === 2) {
    const [champion, candidate] = candidates as [string, string];
    firstTier = await askFirstTier(champion, candidate, opts.question, opts.firstTier);
    if (firstTier.status === 'decided') {
      const winner = firstTier.verdict === 'candidate' ? candidate : champion;
      const engine = firstTier.orderings[0]?.model ?? `judgment layer (${PAIRWISE_CALLER})`;
      const engineModels = { generator: models.generator, judge: engine, same_family: sameFamily(opts.generator, engine) };
      const tag = engineModels.same_family ? ` · SAME FAMILY: generator and judge are both ${familyOf(engine)}` : '';
      // The evidence here is the judgment layer's, never `opts.calibration`: that record calibrates the bracket's pairwise
      // judge, which did not run. A decided first tier needs decide() to clear both orderings in enforce mode, and Assay
      // admits an enforcing question only when the label store reads it earned from principal right/wrong labels
      // (Assay.ts validateCallers on every registry read; LabelStore earnedStatus counts source "principal" only).
      return {
        winner, seeding, log: [], rerun: null, stable: true, models: engineModels, exit: EXIT_STABLE,
        summary: `winner ${winner} (first tier: ${PAIRWISE_CALLER} answered ${firstTier.verdict} in both orders, no judge ran)${tag}`,
        provisional: false,
        provisional_reason: `earned: ${PAIRWISE_CALLER}.${PAIRWISE_QUESTION} enforces, which Assay admits only on principal labels, and decide() cleared both orderings against its registered threshold`,
        model_provenance: 'models.judge names the judgment-layer model the first ordering reported; each ordering carries its own model',
        label_basis: 'principal',
        human_validated: true,
        first_tier: firstTier,
      };
    }
  } else if (opts.firstTier) {
    firstTier = { caller: PAIRWISE_CALLER, question: PAIRWISE_QUESTION, status: 'not-applicable', verdict: null, orderings: [], reason: `${candidates.length} candidates: the first tier compares a champion and one candidate, the bracket decides`, bracket_verdict: null, agreed: null };
  }
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const execute = concurrencyLimiter(concurrency);
  let rerunSeeding: string[] | null = null;
  if (opts.rerun !== false) {
    rerunSeeding = shuffled(seeding, opts.seed ?? 1);
    if (rerunSeeding.every((candidate, index) => candidate === seeding[index])) rerunSeeding = [...seeding].reverse();
  }
  let first: { winner: string | null; log: PairLog[] };
  let rerun: TournamentResult['rerun'] = null;
  try {
    const brackets = await Promise.all([
      runBracket(seeding, opts.judge, opts.question, concurrency, execute),
      rerunSeeding === null ? null : runBracket(rerunSeeding, opts.judge, opts.question, concurrency, execute),
    ]);
    first = brackets[0];
    if (rerunSeeding !== null && brackets[1] !== null) {
      rerun = { seeding: rerunSeeding, winner: brackets[1].winner, log: brackets[1].log };
    }
  } catch (e) {
    return { ...evidence, winner: null, seeding, log: [], rerun: null, stable: false, models, exit: EXIT_UNAVAILABLE, summary: `verifier unavailable: ${(e as Error).message}`, first_tier: firstTier };
  }
  const allTied = first.log.length > 0 && first.log.every((p) => p.result === 'tie');
  const decisiveWinner = (bracket: { winner: string | null; log: PairLog[] }): boolean => {
    const matches = bracket.log.filter((p) => p.a === bracket.winner || p.b === bracket.winner);
    return matches.length > 0 && matches.every((p) => p.result !== 'tie' && (p.result === 'A' ? p.a : p.b) === bracket.winner);
  };
  const stable = !allTied && rerun !== null && rerun.winner === first.winner && decisiveWinner(first) && decisiveWinner(rerun);
  const bias = first.log.filter((p) => p.position_bias).length;
  const summary = allTied
    ? 'every pair tied: the judge cannot separate these candidates'
    : rerun === null
      ? `diagnostic winner ${first.winner}; stability not verified (shuffled rerun omitted)`
    : stable
      ? `winner ${first.winner} (${first.log.length} pairs${rerun ? ', shuffled rerun agrees' : ''}${bias ? `, ${bias} position-bias tie${bias > 1 ? 's' : ''}` : ''})`
      : `unstable: ${first.winner} on seeded order, ${rerun?.winner} on shuffled order; differing winners or an undecided winner comparison`;
  if (bound && record?.observed_models.length) {
    const observed = [...first.log, ...(rerun?.log ?? [])].flatMap((p) => [p.forward.executed_model, p.flipped.executed_model]);
    if (observed.some((model) => !model || !record.observed_models.includes(model))) {
      evidence.provisional = true;
      evidence.human_validated = false;
      evidence.provisional_reason = 'executing model evidence differs from the calibrated comparison path';
    }
  }
  const winner = stable ? first.winner : null;
  // ISC-51: the bracket decided; record what it said next to the first tier, and whether they agree.
  let tierNote = '';
  if (firstTier && firstTier.status !== 'not-applicable') {
    const bracket = bracketVerdictOf(candidates[0]!, candidates[1]!, winner);
    firstTier = { ...firstTier, bracket_verdict: bracket, agreed: agreementOf(firstTier, bracket) };
    tierNote = firstTier.status === 'unavailable' ? ' · first tier unavailable'
      : ` · first tier (${firstTier.status}): ${firstTier.verdict}, ${firstTier.agreed ? 'agrees' : 'disagrees'} with the bracket`;
  }
  return { ...evidence, winner, seeding, log: first.log, rerun, stable, models, exit: stable ? EXIT_STABLE : EXIT_UNSTABLE, summary: flag(summary + tierNote), first_tier: firstTier };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      candidates: { type: 'string' },
      question: { type: 'string' },
      generator: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      'allow-identity': { type: 'boolean', default: false },
      public: { type: 'boolean', default: false },
      'no-rerun': { type: 'boolean', default: false },
      concurrency: { type: 'string' },
      calibration: { type: 'string' },
      'register-caller': { type: 'boolean', default: false },
      callers: { type: 'string' },
      judges: { type: 'string' },
      sources: { type: 'string' },
      out: { type: 'string' },
      previous: { type: 'string' },
    },
  });
  if (values['register-caller']) {
    // One explicit write of the caller registry (F10): never on import, never as a side effect of a comparison.
    console.log(JSON.stringify(await registerPairwiseCaller({ callersPath: values.callers })));
    process.exit(0);
  }
  if (values.help || !values.candidates || !values.question) {
    console.log('Tournament — judgment-layer first tier on a pair, then bracket + flipped pairwise + shuffled rerun\n\n  bun Tournament.ts --candidates <champion>,<candidate>[,more...] --question "..." [--generator <model-id>] [--calibration <set.yaml>] [--concurrency N] [--json] [--allow-identity] [--public] [--no-rerun]\n  bun Tournament.ts --register-caller [--callers <assay-callers.json>]   add caller assay-pairwise (shadow) to the registry\n\nWith exactly two candidates, one choice question (candidate / champion / same) goes to Assay\'s judgment layer first, twice with the order flipped; it decides alone only when assay-pairwise enforces. Concurrency defaults to 8 simultaneous judge requests. Exit 0 stable winner · 1 unstable or all tied · 2 verifier unavailable.');
    process.exit(values.help ? 0 : 1);
  }
  const candidates = values.candidates.split(',').map((s) => s.trim()).filter(Boolean);
  // Image candidates ride the vision judge; anything else is a text pairwise over Judge.ts's inference path.
  const images = candidates.every(isImageCandidate);
  let judge: PairwiseJudge;
  let judgeModel: string;
  let panelSeats: { name: string; model: string; lab: string }[] | null = null;
  let generatorLab: string | null = null;
  if (values.judges && candidates.every(isImageCandidate)) { console.error('--judges is for text candidates; image rounds use the vision judge'); process.exit(64); }
  const sources = values.sources ? values.sources.split(',').map((s) => s.trim()).filter(Boolean) : [];
  for (const s of sources) if (!existsSync(s)) { console.error(`--sources: no such file ${s}`); process.exit(64); }
  const question = sources.length
    ? `${values.question}\n\nThe source material both candidates draw on, for checking accuracy and fidelity:\n\n${sources.map((s) => `=== ${s.split('/').pop()} ===\n${readFileSync(s, 'utf8')}`).join('\n\n')}`
    : values.question;
  if (images) {
    const { judgeImagePairwise } = await import('./VisionJudge.ts');
    const { CROSS_VENDOR } = await import('../../../LIFEOS/TOOLS/models.ts');
    judge = imagePairwiseJudge({ allowIdentity: values['allow-identity'], publicMaterial: values.public }, judgeImagePairwise);
    judgeModel = CROSS_VENDOR.gemini;
  } else if (values.judges) {
    // A named cross-lab panel (ISC-1480): each name resolves to its model; two families at least, and no first tier.
    const { namedPairwiseJudge } = await import('./Judge.ts');
    const { judgeRequest, vendorOf } = await import('../../../LIFEOS/ASSAY/JudgeCall.ts');
    const names = values.judges.split(',').map((s) => s.trim()).filter(Boolean);
    panelSeats = names.map((name) => { const model = judgeRequest(name).id; return { name, model, lab: vendorOf(model) }; });
    generatorLab = values.generator ? vendorOf(values.generator) : null;
    if (new Set(panelSeats.map((s) => s.lab)).size < 2) { console.error(`--judges needs judges from two labs; got ${panelSeats.map((s) => `${s.name} (${s.lab})`).join(', ')}`); process.exit(64); }
    const files = candidates.filter((c) => existsSync(c)).length;
    if (files !== 0 && files !== candidates.length) { console.error('--judges: every candidate must be a file, or none'); process.exit(64); }
    const panel = panelJudge(names.map((name) => ({ name, judge: namedPairwiseJudge(name) })));
    judge = files ? fileTextJudge(panel) : panel;
    judgeModel = `panel:${panelSeats.map((s) => s.model).join('+')}`;
  } else {
    const { judgeTextPairwise, textPairwiseModel } = await import('./Judge.ts');
    judge = judgeTextPairwise;
    judgeModel = textPairwiseModel();
  }
  const { pairwiseCalibrationStatus } = await import('./PairwiseCalibrate.ts');
  const calibration = pairwiseCalibrationStatus(values.calibration, { mode: images ? 'image' : 'text', question: values.question, requestedModel: judgeModel });
  const concurrency = values.concurrency === undefined ? DEFAULT_CONCURRENCY : Number(values.concurrency);
  // F10 first tier, pairs only. Text and image pairs both go to Assay's judge(); images ride as attached media, never
  // as paths in text (ISC-53). An unregistered caller has no budget row, so it is not asked, and the JSON says why.
  let firstTier: FirstTierOptions | undefined;
  if (candidates.length === 2 && !panelSeats) {
    try {
      const assay = await import('../../../LIFEOS/ASSAY/Assay.ts');
      firstTier = assay.safeCallerConfig(PAIRWISE_CALLER)
        ? { ask: judgmentLayerAsk(assay.judge as unknown as AssayJudge), allowIdentity: values['allow-identity'], publicMaterial: values.public }
        : { unavailable: `caller ${PAIRWISE_CALLER} is not registered (bun Tournament.ts --register-caller), so the bracket decides` };
    } catch (e) {
      firstTier = { unavailable: `judgment layer did not load: ${(e as Error).message}` };
    }
  }
  const r = await runTournament(candidates, { judge, question, generator: values.generator ?? null, judgeModel, judgeModels: panelSeats?.map((s) => s.model), rerun: !values['no-rerun'], concurrency, calibration, calibrationRuntime: images ? 'image' : 'text', firstTier });
  if (panelSeats) {
    // Every panel round goes to Tournament's content-addressed store, the only place Proof's climbed check reads (ISC-1481);
    // --out also keeps a copy where the caller wants one. A round that found no winner is stored too.
    const rec = roundRecord(r, { candidates, question: values.question, generator: values.generator ?? null, generatorLab, judges: panelSeats, sources, previous: values.previous ?? null });
    const id = storeRound(rec);
    if (values.out) writeFileSync(values.out, JSON.stringify(rec, null, 2) + '\n');
    console.error(`round: ${id}`);
  }
  if (values.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`\n🏆 ${r.summary}\n`);
    console.log(`  calibration: ${r.provisional ? r.provisional_reason : 'earned'} · labels ${r.label_basis} · human validation ${r.human_validated ? 'recorded' : 'not recorded'}`);
    if (r.first_tier) console.log(`  first tier (${r.first_tier.caller}): ${r.first_tier.status} · ${r.first_tier.verdict ?? 'no answer'} · ${r.first_tier.reason}${r.first_tier.agreed === null ? '' : r.first_tier.agreed ? ' · agrees with the bracket' : ' · disagrees with the bracket'}`);
    for (const p of r.log) console.log(`  ${p.result === 'tie' ? '=' : p.result === 'A' ? '<' : '>'} ${p.a} vs ${p.b}${p.position_bias ? ' (position bias → tie)' : ''}\n      fwd: ${p.forward.reason}\n      flp: ${p.flipped.reason}`);
    if (r.rerun) console.log(`\n  rerun (shuffled): winner ${r.rerun.winner ?? 'none'}`);
  }
  process.exit(r.exit);
}
