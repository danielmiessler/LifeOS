#!/usr/bin/env bun
/**
 * Council.ts — one question, one brief, one strong model from each lab.
 *
 * Every member gets the same bytes: the same system prompt, the same question, the same material. Nobody is
 * given a persona, a role or a stance, so where members end up apart, the models put themselves there. The first
 * round is blind; later rounds are cross-examination in which members see each other only as letters. The moves
 * are code (who is asked what, when the rounds stop, who is counted missing, what the agreement map says), and
 * the thinking inside each turn is the member's own.
 *
 *   bun Council.ts run --question <text | @file | -> [--option <text>]... [--context <file>]...
 *                      [--depth quick|full|deep] [--members anthropic,openai,google,xai] [--out <dir>] [--json]
 *   bun Council.ts check <council.json> [--verdict <verdict.md>] [--deliverable <council.md>]
 *   bun Council.ts render <council.json>
 *
 * A seat runs its lab's strongest model unless LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Council/config.json names another for it
 * (`seat_models`, lab to a models.ts registry key); it is still one seat per lab.
 *
 * `check --verdict` writes two files: council.md, the checked record (verdict, then transcript), and council.html, the
 * same content as a designed page, which is what a reader is handed.
 *
 * Exit: 0 ok · 1 a check failed or an unexpected error · 2 fewer than two labs answered (not a council) · 64 usage.
 * Full contract: Council.help.md.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { inference, inferenceDisabledBy, INFERENCE_DISABLED_FLAG, parseLooseJson } from "../../../LIFEOS/TOOLS/Inference";
import { CROSS_VENDOR, EFFORT_MODEL, parseClaudeId } from "../../../LIFEOS/TOOLS/models";
import { lifeosPath } from "../../../LIFEOS/TOOLS/Paths";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { firstSecretShape } from "../../../hooks/lib/egress-shapes";
import { vendorOfId } from "../../../LIFEOS/TOOLS/ModelEstate";

// ---- Shapes ---------------------------------------------------------------------------------------------

export type Lineage = "anthropic" | "openai" | "google" | "xai";
export const LINEAGES: readonly Lineage[] = ["anthropic", "openai", "google", "xai"];
export type Depth = "quick" | "full" | "deep";
/** What each depth buys: the inference level every member runs at, the most rounds, and one call's deadline. */
export const DEPTHS: Record<Depth, { level: "high" | "max"; maxRounds: number; timeoutMs: number }> = {
  quick: { level: "high", maxRounds: 1, timeoutMs: 240_000 },
  // A full Debate runs each lab's top level: a council is convened for decisions that matter.
  full: { level: "max", maxRounds: 4, timeoutMs: 600_000 },
  deep: { level: "max", maxRounds: 5, timeoutMs: 600_000 },
};
export type Stance = "agree" | "partial" | "disagree";
export type StopReason = "single-round" | "consensus" | "stable" | "cap" | "collapsed";
/** The most context a run inlines, across all files. About 100k tokens; a larger artifact is cut by the caller, never here. */
export const MAX_CONTEXT_BYTES = 400_000;

export interface PositionAnswer { position: string; choice?: number | "other"; reasoning: string; weakest_point: string; would_change_my_mind: string; confidence: number }
export interface CrossResponse { to: string; stance: Stance; objection: string | null; concede: string | null }
export interface CrossAnswer { responses: CrossResponse[]; position: string; reasoning: string; choice?: number | "other"; changed: boolean; what_changed: string | null; cruxes: string[]; would_change_my_mind: string; confidence: number }
export interface Turn<A = PositionAnswer | CrossAnswer> { member: string; prompt_sha256: string; answer: A; executed_model: string; latency_ms: number; attempts: number }
export interface Round { round: number; kind: "blind" | "cross"; turns: Turn[] }
export interface Member { letter: string; lineage: Lineage; executed_model: string; downgraded?: boolean }
/** `attempts` records every try with its reason and how long it ran, so a timeout is told apart from a fast refusal (2026-12-06). */
export interface Attempt { reason: string; ms: number }
export interface Missing { letter: string; lineage: Lineage; round: number; reason: string; attempts?: Attempt[] }
export interface ContextFile { path: string; bytes: number; sha256: string }
export interface CouncilMap {
  /** true or false when measured: every pair's stances are current after cross-examination, or one round chose among options. null when not measured: one round with no options, or a position moved in the last round. */
  consensus: boolean | null;
  /** `stale` marks a pair in which a member moved in the last round: the other's stance answers a position no longer held. */
  pairs: { a: string; b: string; a_to_b: Stance; b_to_a: Stance; status: Stance; stale: boolean }[];
  choices: Record<string, string[]> | null;
  members: { letter: string; lineage: Lineage; executed_model: string; position: string; confidence: number; changed_in_rounds: number[]; concessions: { round: number; to: string; text: string }[]; standing_objections: { to: string; text: string }[]; cruxes: string[] }[];
  cruxes: string[];
}
export interface Run {
  version: 1;
  started: string;
  finished: string;
  question: string;
  options: string[];
  depth: Depth;
  level: string;
  requested: Lineage[];
  /** The model each named seat asked for, by lab. Absent when every seat ran its level's model. */
  seat_models?: SeatModels;
  context: ContextFile[];
  brief: { system: string; round1: string; sha256: string };
  members: Member[];
  missing: Missing[];
  rounds: Round[];
  stop: { reason: StopReason; after_round: number };
  map: CouncilMap;
}

export interface AskResult { ok: boolean; parsed?: unknown; raw: string; vendor?: string; executedModel?: string; downgraded?: boolean; error?: string; latencyMs: number }
/** One model call for one member. The default goes through each lab's own tool with no fallback to another lab; tests pass their own. */
export type Ask = (lineage: Lineage, system: string, user: string, depth: Depth, model?: string) => Promise<AskResult>;
/** The model a lab's seat is asked to run, by lab, as a model id. A lab with no entry runs its strongest model at the depth's level. */
export type SeatModels = Partial<Record<Lineage, string>>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const letterOf = (i: number) => String.fromCharCode(65 + i);

// ---- The brief ------------------------------------------------------------------------------------------

/** The one system prompt. It is the same for every member in every round and names no member, lab or part to play. */
export const SYSTEM = [
  "You are one member of a council: several independent models given the same question and the same material.",
  "A council is only worth convening when each member reports what it actually concludes.",
  "Hold a position because the evidence supports it, change it only for a reason you can state, and never agree or disagree in order to be agreeable or interesting.",
  "Work from the question and the material you are given. When something you need is not there, say it is missing instead of assuming it.",
  "Reply with one JSON object in the shape asked for and nothing else.",
].join(" ");

function frame(question: string, options: string[], material: string): string {
  const opts = options.length ? `\n\nOPTIONS\n${options.map((o, i) => `${i + 1}. ${o}`).join("\n")}` : "";
  return `QUESTION\n${question.trim()}${opts}\n\nMATERIAL\n${material || "(none supplied)"}`;
}

const choiceLine = (options: string[]) => (options.length ? `\n  "choice": the number of the option you pick (1 to ${options.length}), or "other",` : "");

export function round1Prompt(question: string, options: string[], material: string): string {
  return `${frame(question, options, material)}

YOUR ANSWER
Give your own answer to the question. Reply with this JSON object:
{
  "position": "your answer, in one to three sentences",${choiceLine(options)}
  "reasoning": "the argument that carries it, as tight as you can make it",
  "weakest_point": "the strongest objection to your own position",
  "would_change_my_mind": "the fact or evidence that would change your answer",
  "confidence": a number from 0 to 1
}`;
}

/** What one member has on the table going into a cross-examination round. */
interface Standing { letter: string; position: string; reasoning: string; weakest_point: string | null; since: string | null }

export function crossPrompt(question: string, options: string[], material: string, me: string, table: Standing[], against: { from: string; text: string }[]): string {
  const others = table.filter((s) => s.letter !== me).map((s) => s.letter);
  const block = (s: Standing) => [
    `MEMBER ${s.letter}${s.letter === me ? " (you)" : ""}`,
    `Position: ${s.position}`,
    `Reasoning: ${s.reasoning}`,
    ...(s.weakest_point ? [`Its own weakest point: ${s.weakest_point}`] : []),
    ...(s.since ? [`What moved it since: ${s.since}`] : []),
  ].join("\n");
  const objections = against.length ? `\n\nOBJECTIONS RAISED AGAINST YOUR POSITION LAST ROUND\n${against.map((o) => `- from ${o.from}: ${o.text}`).join("\n")}` : "";
  return `${frame(question, options, material)}

THE COUNCIL SO FAR
You are member ${me}. Each member's current position, in its own words:

${table.map(block).join("\n\n")}${objections}

YOUR TURN
Respond to every other member (${others.join(", ")}), then give your position as it stands now. Reply with this JSON object:
{
  "responses": [{ "to": "a member's letter", "stance": "agree" or "partial" or "disagree", "objection": "the strongest specific objection you have to that member's position or reasoning, or null when you have none", "concede": "a point of theirs you accept now and did not hold before, or null" }],
  "position": "your answer as it stands now, in one to three sentences",${choiceLine(options)}
  "reasoning": "the argument for it as it stands now, with anything you no longer hold left out",
  "changed": true when your position is materially different from your last one, otherwise false,
  "what_changed": "what moved you, or null",
  "cruxes": ["each question the remaining disagreement turns on; an empty list when none remains"],
  "would_change_my_mind": "the fact or evidence that would change your answer",
  "confidence": a number from 0 to 1
}`;
}

// ---- Reading answers ------------------------------------------------------------------------------------

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const textOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : text(v));
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function readChoice(v: unknown, options: string[]): number | "other" | string {
  if (v === "other") return "other";
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= options.length ? n : `choice must be 1 to ${options.length} or "other"`;
}
function readConfidence(v: unknown): number | string {
  return typeof v === "number" && v >= 0 && v <= 1 ? v : "confidence must be a number from 0 to 1";
}

/** A round-one answer, or the reason it does not fit the shape. */
export function readPosition(x: unknown, options: string[]): PositionAnswer | string {
  if (!isObj(x)) return "answer is not a JSON object";
  const out: Partial<PositionAnswer> = {};
  for (const k of ["position", "reasoning", "weakest_point", "would_change_my_mind"] as const) {
    const v = text(x[k]);
    if (!v) return `"${k}" is missing or empty`;
    out[k] = v;
  }
  const c = readConfidence(x.confidence);
  if (typeof c === "string") return c;
  out.confidence = c;
  if (options.length) {
    const ch = readChoice(x.choice, options);
    if (typeof ch === "string" && ch !== "other") return ch;
    out.choice = ch as number | "other";
  }
  return out as PositionAnswer;
}

/** A cross-examination answer, or the reason it does not fit: it must answer every other member exactly once. */
export function readCross(x: unknown, options: string[], others: string[]): CrossAnswer | string {
  if (!isObj(x)) return "answer is not a JSON object";
  if (!Array.isArray(x.responses)) return '"responses" is not a list';
  const responses: CrossResponse[] = [];
  for (const r of x.responses) {
    if (!isObj(r)) return "a response is not an object";
    const to = text(r.to)?.toUpperCase().replace(/^MEMBER\s+/, "") ?? "";
    if (!others.includes(to)) continue; // a response to itself or to nobody at the table is dropped, never counted
    if (responses.some((p) => p.to === to)) return `two responses to member ${to}`;
    const stance = text(r.stance)?.toLowerCase();
    if (stance !== "agree" && stance !== "partial" && stance !== "disagree") return `stance toward ${to} must be agree, partial or disagree`;
    const objection = textOrNull(r.objection);
    if (stance === "disagree" && !objection) return `disagreement with ${to} carries no objection`;
    responses.push({ to, stance, objection, concede: textOrNull(r.concede) });
  }
  const unanswered = others.filter((o) => !responses.some((r) => r.to === o));
  if (unanswered.length) return `no response to member ${unanswered.join(", ")}`;
  const position = text(x.position);
  if (!position) return '"position" is missing or empty';
  const reasoning = text(x.reasoning);
  if (!reasoning) return '"reasoning" is missing or empty';
  if (typeof x.changed !== "boolean") return '"changed" must be true or false';
  const would = text(x.would_change_my_mind);
  if (!would) return '"would_change_my_mind" is missing or empty';
  const c = readConfidence(x.confidence);
  if (typeof c === "string") return c;
  const cruxes = Array.isArray(x.cruxes) ? x.cruxes.map(text).filter((s): s is string => !!s) : [];
  const whatChanged = textOrNull(x.what_changed);
  if (x.changed && !whatChanged) return 'a changed position carries no "what_changed"';
  const out: CrossAnswer = { responses: responses.sort((a, b) => a.to.localeCompare(b.to)), position, reasoning, changed: x.changed, what_changed: whatChanged, cruxes, would_change_my_mind: would, confidence: c };
  if (options.length) {
    const ch = readChoice(x.choice, options);
    if (typeof ch === "string" && ch !== "other") return ch;
    out.choice = ch as number | "other";
  }
  return out;
}

// ---- The moves ------------------------------------------------------------------------------------------

/**
 * Whether the rounds end after `round`, and why. A single-round run ends at once. After the first
 * cross-examination the council ends only on consensus: nobody moved, every stance is agree and nobody raised an
 * objection. From the next round on, every member has had a turn to answer the objections against it, so a round
 * in which nobody moved means the positions are settled, agreed or not. The cap ends anything still moving.
 */
export function stopAfter(round: number, turns: Turn[], maxRounds: number): StopReason | null {
  if (maxRounds <= 1) return "single-round";
  if (round < 2) return null;
  const answers = turns.map((t) => t.answer as CrossAnswer);
  const moved = answers.some((a) => a.changed);
  const responses = answers.flatMap((a) => a.responses);
  if (round === 2 && !moved && responses.every((r) => r.stance === "agree" && !r.objection) && oneChoice(answers)) return "consensus";
  if (round >= 3 && !moved) return "stable";
  if (round >= maxRounds) return "cap";
  return null;
}

/** True when the members picked one and the same option, or no options were offered; "other" is never a shared pick. */
export const oneChoice = (answers: { choice?: number | "other" }[]): boolean => {
  const picks = new Set(answers.map((a) => a.choice));
  return !picks.has("other") && picks.size <= 1;
};

/**
 * A member moved when it says so, or when its pick differs from its pick the round before. A member cannot hold
 * still by saying `changed: false` while switching options; the tool sets `changed` and fills `what_changed`.
 */
export function settleMovement(prev: { choice?: number | "other" } | undefined, a: CrossAnswer): CrossAnswer {
  if (a.changed || !prev || prev.choice === a.choice) return a;
  return { ...a, changed: true, what_changed: `moved from option ${prev.choice} to option ${a.choice} without saying so` };
}

const worse = (a: Stance, b: Stance): Stance => (a === "disagree" || b === "disagree" ? "disagree" : a === "partial" || b === "partial" ? "partial" : "agree");
const normCrux = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** The agreement map, read off the transcript in code: who agrees with whom, who moved, what still stands. */
export function buildMap(members: Member[], rounds: Round[], options: string[]): CouncilMap {
  const last = rounds[rounds.length - 1];
  const present = members.filter((m) => last.turns.some((t) => t.member === m.letter));
  const lastOf = (letter: string) => last.turns.find((t) => t.member === letter)!.answer;
  const cross = last.kind === "cross";
  const pairs: CouncilMap["pairs"] = [];
  if (cross) {
    for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
      const [a, b] = [present[i].letter, present[j].letter];
      const ab = (lastOf(a) as CrossAnswer).responses.find((r) => r.to === b)?.stance;
      const ba = (lastOf(b) as CrossAnswer).responses.find((r) => r.to === a)?.stance;
      const stale = (lastOf(a) as CrossAnswer).changed || (lastOf(b) as CrossAnswer).changed;
      if (ab && ba) pairs.push({ a, b, a_to_b: ab, b_to_a: ba, status: worse(ab, ba), stale });
    }
  }
  let choices: CouncilMap["choices"] = null;
  if (options.length) {
    choices = {};
    for (const m of present) {
      const c = lastOf(m.letter).choice;
      const key = c === "other" || c === undefined ? "other" : String(c);
      (choices[key] ??= []).push(m.letter);
    }
  }
  const expectedPairs = (present.length * (present.length - 1)) / 2;
  const picksAgree = !choices || (Object.keys(choices).length === 1 && !choices.other);
  const consensus = cross
    ? pairs.some((p) => p.stale) ? null : pairs.length === expectedPairs && pairs.every((p) => p.status === "agree") && picksAgree && present.every((m) => (lastOf(m.letter) as CrossAnswer).responses.every((r) => !r.objection))
    : choices ? Object.keys(choices).length === 1 && !choices.other : null;
  const mapMembers = present.map((m) => {
    const turns = rounds.filter((r) => r.kind === "cross").map((r) => ({ round: r.round, t: r.turns.find((t) => t.member === m.letter) })).filter((x) => x.t);
    const a = lastOf(m.letter);
    return {
      letter: m.letter, lineage: m.lineage, executed_model: m.executed_model, position: a.position, confidence: a.confidence,
      changed_in_rounds: turns.filter((x) => (x.t!.answer as CrossAnswer).changed).map((x) => x.round),
      concessions: turns.flatMap((x) => (x.t!.answer as CrossAnswer).responses.filter((r) => r.concede).map((r) => ({ round: x.round, to: r.to, text: r.concede! }))),
      standing_objections: cross ? (a as CrossAnswer).responses.filter((r) => r.objection && present.some((p) => p.letter === r.to)).map((r) => ({ to: r.to, text: r.objection! })) : [],
      cruxes: cross ? (a as CrossAnswer).cruxes : [],
    };
  });
  const seen = new Set<string>();
  const cruxes = mapMembers.flatMap((m) => m.cruxes).filter((c) => { const k = normCrux(c); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  return { consensus, pairs, choices, members: mapMembers, cruxes };
}

/** Context files, read whole. A missing file, an oversized set or a credential shape stops the run before any model call. */
export function loadContext(paths: string[], maxBytes = MAX_CONTEXT_BYTES): { files: ContextFile[]; material: string } {
  const files: ContextFile[] = [];
  const parts: string[] = [];
  let total = 0;
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new UsageError(`context file not found: ${p}`);
    const body = readFileSync(abs, "utf8");
    const bytes = Buffer.byteLength(body);
    total += bytes;
    if (total > maxBytes) throw new UsageError(`context is ${total} bytes with ${p}, over the ${maxBytes}-byte cap; pass the part that matters, never a cut the tool makes for you`);
    // Members see the path relative to where the council was run, or the bare file name outside it: the user's home path never reaches a lab.
    const rel = relative(process.cwd(), abs);
    const shown = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : basename(abs);
    files.push({ path: shown, bytes, sha256: sha(body) });
    parts.push(`===== FILE: ${shown} (${bytes} bytes) =====\n${body}\n===== END FILE =====`);
  }
  return { files, material: parts.join("\n\n") };
}

export class UsageError extends Error {}

export interface RunInput { question: string; options?: string[]; contextPaths?: string[]; depth?: Depth; members?: Lineage[]; seatModels?: SeatModels; now?: () => Date }

/** The transport for the labs Inference.ts reaches: the depth's level, on the member's own lab, with fallback to another lab off. */
export const inferenceAsk: Ask = async (lineage, system, user, depth, model) => {
  const d = DEPTHS[depth];
  const r = await inference({ systemPrompt: system, userPrompt: user, level: d.level, vendor: lineage as Exclude<Lineage, "xai">, ...(model ? { model } : {}), expectJson: true, allowVendorFallback: false, timeout: d.timeoutMs, persistSession: false });
  // A seat that names its model is held to that model by ranModel; the tier comparison is for a seat that runs its level's model.
  return { ok: r.success, parsed: r.parsed, raw: r.output, vendor: r.vendor, executedModel: r.executedModel, downgraded: r.modelDowngraded || (!model && ranBelowTier(lineage, r.executedModel, d.level)), error: r.error, latencyMs: r.latencyMs };
};

/** GrokQuery.ts, the one tool that reaches xAI (Router ISA F49). */
const GROK_QUERY = join(import.meta.dir, "../../../LIFEOS/TOOLS/GrokQuery.ts");
/** Output room for the xAI seat: a cross-examination answer is long, and GrokQuery's own default is sized for a short reply. */
const XAI_MAX_TOKENS = 16_000;
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** GrokQuery's arguments for one member call. The member's prompt is never among them: it rides stdin. Pure. */
export function grokArgv(system: string, depth: Depth): string[] {
  return [GROK_QUERY, "--system", system, "--json", "--max-tokens", String(XAI_MAX_TOKENS), "--timeout-s", String(Math.ceil(DEPTHS[depth].timeoutMs / 1000)), "--temperature", "default", "-"];
}

/** Read GrokQuery's `--json` output (the API's own reply) into a member answer, named by the model xAI says ran. Pure. */
export function grokResult(stdout: string): Omit<AskResult, "latencyMs"> {
  let data: { model?: unknown; choices?: { finish_reason?: unknown; message?: { content?: unknown } }[] } | null;
  try { data = JSON.parse(stdout); } catch { data = null; }
  if (!data || typeof data !== "object") return { ok: false, raw: stdout, vendor: "xai", error: "xai: the reply was not JSON" };
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
  const executedModel = typeof data.model === "string" && data.model ? data.model : undefined;
  if (!text) return { ok: false, raw: "", vendor: "xai", executedModel, error: "xai: empty answer" };
  // An answer that ran into the token cap is half an answer, even when its JSON happens to close.
  if (choice?.finish_reason === "length") return { ok: false, raw: text, vendor: "xai", executedModel, error: "xai: the answer was cut off at the token cap" };
  return { ok: true, parsed: parseLooseJson(text), raw: text, vendor: "xai", executedModel };
}

/** What the xAI transport needs from a started child. Bun.spawn's own shape; tests pass a stand-in. */
export interface GrokChild { stdin: { write(s: string): unknown; end(): unknown }; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; exited: Promise<number>; kill(signal?: number): void }
export type GrokSpawn = (argv: string[], env: Record<string, string | undefined>) => GrokChild;
const bunSpawn: GrokSpawn = (argv, env) => Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env }) as unknown as GrokChild;
/** GrokQuery's own deadline covers the API call; its retention check can take up to 90 s before that, so the child gets this much more. */
const XAI_GRACE_MS = 120_000;
/** How long a stopped child gets to exit before it is killed outright. */
const XAI_KILL_GRACE_MS = 2_000;
/** A reason the call was given up on; its message is the seat's failure reason. */
class GrokStop extends Error {}

/**
 * The xAI seat's transport: GrokQuery.ts as its own process, so its key loading, its refusal of credential-shaped text
 * and its retention check all apply as they do on every other Grok call. xAI serves this seat one model, so the depth's
 * level changes nothing, and there is no second vendor behind it: a failed call is a failed seat.
 *
 * Three things the other labs get from Inference.ts are held here (Astra's audits, 2026-12-13). No call leaves while
 * inference is disabled. One deadline, started before the prompt is handed over, covers the whole call: the handover,
 * the child's exit and the reading of both its streams, so nothing the child or a process it left behind does can hold
 * the other labs' round open. And a handover that fails on this side is a failed attempt, never a call on half a
 * brief. What the child did with the bytes is GrokQuery's own contract: it reads stdin to its end in one call. Stopping is bounded too: the child is asked to end, killed outright if it has not within the grace, and never
 * waited on after that.
 */
export function makeGrokAsk(spawn: GrokSpawn = bunSpawn, deadlineMs: (depth: Depth) => number = (depth) => DEPTHS[depth].timeoutMs + XAI_GRACE_MS, killGraceMs: number = XAI_KILL_GRACE_MS): Ask {
  return async (_lineage, system, user, depth) => {
    const t0 = Date.now();
    const fail = (error: string): AskResult => ({ ok: false, raw: "", vendor: "xai", error, latencyMs: Date.now() - t0 });
    const disabled = inferenceDisabledBy();
    if (disabled) return { ok: false, raw: "", vendor: "xai", error: `inference disabled in this context (${INFERENCE_DISABLED_FLAG}=${disabled}); a ${disabled} probe must be deterministic`, latencyMs: 0 };
    // The call counts as model use under this session, and a council shows as the Council chip: one seat of it is never drawn as a lone second mind.
    const child = spawn([process.execPath, ...grokArgv(system, depth)], { ...process.env, LIFEOS_MIND_CHIP: "off" });
    // Whether the child has ended, known from the start. An exit that cannot be read counts as not ended, so the stop below still kills it.
    const ended = child.exited.then(() => true, () => false);
    let out: ReturnType<typeof readAll>, err: ReturnType<typeof readAll>;
    try { out = readAll(child.stdout); } catch { try { child.kill(9); } catch { /* already gone */ } return fail("xai: GrokQuery's output could not be read"); }
    try { err = readAll(child.stderr); } catch { out.cancel(); try { child.kill(9); } catch { /* already gone */ } return fail("xai: GrokQuery's output could not be read"); }
    const limit = deadlineMs(depth);
    let timer: ReturnType<typeof setTimeout> | undefined, grace: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GrokStop(`xai: no answer within ${Math.round(limit / 1000)} s, so the call was stopped`)), limit); });
    const call = (async () => {
      try { await child.stdin.write(user); await child.stdin.end(); } catch { throw new GrokStop("xai: the prompt could not be handed to GrokQuery"); }
      const code = await child.exited;
      let stdout: string, stderr: string;
      try { [stdout, stderr] = await Promise.all([out.text, err.text]); } catch { throw new GrokStop("xai: GrokQuery's output could not be read"); }
      return { code, stdout, stderr };
    })();
    call.catch(() => {}); // the race below holds the outcome
    try {
      const { code, stdout, stderr } = await Promise.race([call, expired]);
      if (code !== 0) return fail(`xai: ${plain(stderr).trim().split("\n").filter(Boolean).pop() || `GrokQuery exited ${code}`}`);
      return { ...grokResult(stdout), latencyMs: Date.now() - t0 };
    } catch (e) {
      // Give the call up: stop reading, ask the child to end, kill it outright if it has not within the grace, and wait on nothing after.
      out.cancel(); err.cancel();
      try { child.kill(); } catch { /* already gone */ }
      const gone = await Promise.race([ended, new Promise<false>((res) => { grace = setTimeout(() => res(false), killGraceMs); })]);
      if (!gone) { try { child.kill(9); } catch { /* already gone */ } }
      return fail(e instanceof GrokStop ? e.message : `xai: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer); clearTimeout(grace);
    }
  };
}
/** Read a stream to its end as text, with a way to stop: a call that is given up on leaves no reader waiting on a pipe something still holds. */
function readAll(stream: ReadableStream<Uint8Array>): { text: Promise<string>; cancel: () => void } {
  const reader = stream.getReader(), decoder = new TextDecoder();
  const text = (async () => { let s = ""; for (;;) { const { value, done } = await reader.read(); if (done) return s + decoder.decode(); s += decoder.decode(value, { stream: true }); } })();
  text.catch(() => {}); // read by the call; a call given up on must not leave a rejection nobody holds
  return { text, cancel: () => { reader.cancel().catch(() => {}); } };
}
export const grokAsk: Ask = makeGrokAsk();

/** The default transport: each lab through the tool that reaches it. Tests pass their own. */
export const defaultAsk: Ask = (lineage, system, user, depth, model) => (lineage === "xai" ? grokAsk : inferenceAsk)(lineage, system, user, depth, model);

/**
 * True when a Claude member ran a different tier than its level asks for. Inference.ts retries a failed max call one
 * tier down and reports that answer against its own tier, so the comparison is made here against the level Council asked for.
 */
export function ranBelowTier(lineage: Lineage, executed: string | undefined, level: "high" | "max"): boolean {
  if (lineage !== "anthropic" || !executed) return false;
  const tier = parseClaudeId(executed)?.tier;
  return !!tier && tier !== EFFORT_MODEL[level];
}

/** Whether a reported model id belongs to the lab, read from the id's shape by the model estate's one rule. */
export const modelFromLab = (model: string, lineage: Lineage): boolean => vendorOfId(model) === lineage;
/** True when the model a lab reported is the one the seat asked for: the id itself, or the id with a version or setting suffix. */
export const ranModel = (executed: string, asked: string): boolean => executed === asked || executed.startsWith(`${asked}-`);

/** The labs whose lane runs a model named by the caller. The OpenAI lane picks its model from the level alone, and xAI serves its seat one model. */
const NAMEABLE: readonly Lineage[] = ["anthropic", "google"];
/** Where a seat-model preference lives: the skill's user config, which a fresh install does not have. */
export const seatConfigPath = (): string => lifeosPath("USER", "CUSTOMIZATIONS", "SKILLS", "Council", "config.json");
/**
 * Seat models from the skill's user config: `{ "seat_models": { "<lab>": "<models.ts registry key>" } }`. The config names a
 * registry key, never a model id, so a model bump in models.ts moves the seat with it. No file means no preference.
 */
export function seatModelsFrom(path: string = seatConfigPath()): SeatModels {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new UsageError(`${path} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
  const seats = (raw as { seat_models?: unknown })?.seat_models;
  if (seats === undefined) return {};
  if (!seats || typeof seats !== "object" || Array.isArray(seats)) throw new UsageError(`${path}: seat_models must be an object of lab to registry key`);
  const out: SeatModels = {};
  for (const [lab, key] of Object.entries(seats as Record<string, unknown>)) {
    if (!LINEAGES.includes(lab as Lineage)) throw new UsageError(`${path}: "${lab}" is not a lab; use ${LINEAGES.join(", ")}`);
    if (!NAMEABLE.includes(lab as Lineage)) throw new UsageError(`${path}: the ${lab} seat takes no named model`);
    const id = typeof key === "string" ? (CROSS_VENDOR as Record<string, string>)[key] : undefined;
    if (!id) throw new UsageError(`${path}: "${String(key)}" is not a model key in LIFEOS/TOOLS/models.ts`);
    if (!modelFromLab(id, lab as Lineage)) throw new UsageError(`${path}: ${key} (${id}) is not a ${lab} model`);
    out[lab as Lineage] = id;
  }
  return out;
}

type Asked<A> = { ok: true; turn: Turn<A>; downgraded?: boolean } | { ok: false; reason: string; attempts: Attempt[] };

/** Ask one member, once more on a failed call or a misshapen answer. An answer from another lab is never retried or kept. */
async function askMember<A>(ask: Ask, letter: string, lineage: Lineage, user: string, depth: Depth, read: (x: unknown) => A | string, model?: string): Promise<Asked<A>> {
  let reason = "no answer";
  const attempts: Attempt[] = [];
  const clip = (s: string) => s.replace(/\s+/g, " ").slice(0, 300);
  const fail = (why: string) => ({ ok: false as const, reason: clip(why), attempts });
  for (let attempt = 1; attempt <= 2; attempt++) {
    let r: AskResult;
    const t0 = Date.now();
    try { r = await ask(lineage, SYSTEM, user, depth, model); } catch (e) { reason = e instanceof Error ? e.message : String(e); attempts.push({ reason: clip(reason), ms: Date.now() - t0 }); continue; }
    const tried = (why: string) => { reason = why; attempts.push({ reason: clip(why), ms: r.latencyMs || Date.now() - t0 }); };
    if (r.vendor && r.vendor !== lineage) { tried(`answered by ${r.vendor}, not ${lineage}`); return fail(reason); }
    if (!r.ok) { tried(r.error || "call failed"); continue; }
    if (r.vendor !== lineage) { tried(`the call did not say which lab answered`); return fail(reason); }
    if (!r.executedModel) { tried("no executed model reported"); continue; }
    if (!modelFromLab(r.executedModel, lineage)) { tried(`ran ${r.executedModel}, which is not a ${lineage} model`); return fail(reason); }
    if (model && !ranModel(r.executedModel, model)) { tried(`ran ${r.executedModel}, not the ${model} this seat asks for`); return fail(reason); }
    const answer = read(r.parsed);
    if (typeof answer === "string") { tried(`answer did not fit the shape: ${answer}`); continue; }
    return { ok: true, turn: { member: letter, prompt_sha256: sha(`${SYSTEM}\n${user}`), answer, executed_model: r.executedModel, latency_ms: r.latencyMs, attempts: attempt }, downgraded: r.downgraded };
  }
  return fail(reason);
}

export async function runCouncil(input: RunInput, ask: Ask = defaultAsk): Promise<Run> {
  const now = input.now ?? (() => new Date());
  const depth = input.depth ?? "full";
  const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  const requested = input.members ?? [...LINEAGES];
  const question = input.question.trim();
  if (!question) throw new UsageError("the question is empty");
  if (new Set(requested).size !== requested.length || requested.some((l) => !LINEAGES.includes(l))) throw new UsageError(`members must be distinct labs from: ${LINEAGES.join(", ")}`);
  if (requested.length < 2) throw new UsageError("a council needs at least two labs");
  if (options.length === 1) throw new UsageError("one option is not a choice; give two or more, or none");
  const { files, material } = loadContext(input.contextPaths ?? []);
  const secret = firstSecretShape(`${question}\n${options.join("\n")}\n${material}`);
  if (secret) throw new UsageError(`the question or a context file carries a credential shape (${secret}); secret values never go to a model`);

  const started = now().toISOString();
  const seats = requested.map((lineage, i) => ({ letter: letterOf(i), lineage }));
  // Only the labs at this table carry a named model into the run file.
  const seatModels: SeatModels = Object.fromEntries(requested.filter((l) => input.seatModels?.[l]).map((l) => [l, input.seatModels![l]!]));
  for (const [lab, id] of Object.entries(seatModels)) invariant(modelFromLab(id, lab as Lineage), `the ${lab} seat names ${id}, which is not a ${lab} model`);
  const r1 = round1Prompt(question, options, material);
  const brief = { system: SYSTEM, round1: r1, sha256: sha(`${SYSTEM}\n${r1}`) };
  const missing: Missing[] = [];
  const rounds: Round[] = [];
  let members: Member[] = [];

  // Round one is blind by construction: one prompt, built before any call, sent to every seat.
  const first = await Promise.all(seats.map((s) => askMember(ask, s.letter, s.lineage, r1, depth, (x) => readPosition(x, options), seatModels[s.lineage])));
  const turns1: Turn[] = [];
  first.forEach((res, i) => {
    const s = seats[i];
    if (!res.ok) { missing.push({ ...s, round: 1, reason: res.reason, attempts: res.attempts }); return; }
    turns1.push(res.turn);
    members.push({ ...s, executed_model: res.turn.executed_model, ...(res.downgraded ? { downgraded: true } : {}) });
  });
  const finish = (reason: StopReason, after: number): Run => {
    const run: Run = {
      version: 1, started, finished: now().toISOString(), question, options, depth, level: DEPTHS[depth].level, requested, ...(Object.keys(seatModels).length ? { seat_models: seatModels } : {}), context: files, brief,
      members, missing, rounds, stop: { reason, after_round: after },
      // A collapsed run measured nothing: its map is empty, so one surviving member never reads as agreement.
      map: reason !== "collapsed" && rounds.length ? buildMap(members, rounds, options) : { consensus: null, pairs: [], choices: null, members: [], cruxes: [] },
    };
    invariant(run.members.every((m) => m.executed_model) && run.requested.every((l) => run.members.some((m) => m.lineage === l) || run.missing.some((m) => m.lineage === l)), "every requested lab is a member with an executed model or is named missing");
    return run;
  };
  if (turns1.length) rounds.push({ round: 1, kind: "blind", turns: turns1 });
  if (members.length < 2) return finish("collapsed", 1);

  const max = DEPTHS[depth].maxRounds;
  let stop = stopAfter(1, turns1, max);
  let prev = turns1;
  for (let round = 2; !stop; round++) {
    const at = (letter: string) => prev.find((t) => t.member === letter)!.answer;
    const table: Standing[] = members.map((m) => {
      const r1a = turns1.find((t) => t.member === m.letter)!.answer as PositionAnswer;
      const cur = at(m.letter);
      return { letter: m.letter, position: cur.position, reasoning: cur.reasoning, weakest_point: round === 2 ? r1a.weakest_point : null, since: "what_changed" in cur ? cur.what_changed : null };
    });
    const against = (letter: string) => prev.flatMap((t) => ("responses" in t.answer ? t.answer.responses.filter((r) => r.to === letter && r.objection).map((r) => ({ from: t.member, text: r.objection! })) : []));
    const letters = members.map((m) => m.letter);
    const results = await Promise.all(members.map((m) => askMember(ask, m.letter, m.lineage, crossPrompt(question, options, material, m.letter, table, against(m.letter)), depth, (x) => readCross(x, options, letters.filter((l) => l !== m.letter)), seatModels[m.lineage])));
    const turns: Turn[] = [];
    const left: string[] = [];
    results.forEach((res, i) => {
      const m = members[i];
      if (res.ok) turns.push({ ...res.turn, answer: settleMovement(prev.find((t) => t.member === m.letter)?.answer, res.turn.answer as CrossAnswer) });
      else { missing.push({ letter: m.letter, lineage: m.lineage, round, reason: res.reason, attempts: res.attempts }); left.push(m.letter); }
    });
    if (left.length) {
      // A member that fell out mid-council takes its seat with it: the others' answers to it are dropped from this round.
      members = members.filter((m) => !left.includes(m.letter));
      for (const t of turns) (t.answer as CrossAnswer).responses = (t.answer as CrossAnswer).responses.filter((r) => !left.includes(r.to));
    }
    if (members.length < 2) { if (turns.length) rounds.push({ round, kind: "cross", turns }); return finish("collapsed", round); }
    rounds.push({ round, kind: "cross", turns });
    stop = stopAfter(round, turns, max);
    prev = turns;
  }
  return finish(stop!, rounds[rounds.length - 1].round);
}

// ---- Checking a run -------------------------------------------------------------------------------------

/** A field must carry at least this many letters and digits; "TBD" or "." is not a verdict. */
const MIN_FIELD_CHARS = 12;
/** A "Where they split" that claims there is no split. */
const NO_SPLIT = /^(nowhere|none|nothing|n\/a|no\b[^.\n]{0,40}\b(split|disagree|disagreement|dissent|divergence)|they (all )?(fully )?agree|unanimous|full agreement)\b/i;

export const VERDICT_FIELDS = ["Recommended path", "Where they agree", "Where they split", "Strongest objection standing", "What would change it"] as const;

const ALL_LABELS = ["Call", "Members", "Missing", ...VERDICT_FIELDS];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function verdictField(verdict: string, label: string): string | null {
  const next = ALL_LABELS.map(escapeRe).join("|");
  const m = verdict.match(new RegExp(`(?:^|\\n)\\*\\*${escapeRe(label)}:\\*\\*([\\s\\S]*?)(?=\\n\\*\\*(?:${next}):\\*\\*|\\n#{1,6} |$)`));
  return m ? m[1].trim() : null;
}

/** Everything wrong with a run file, and with the verdict written from it when one is given. Empty means it holds. */
export function checkRun(run: Run, verdict?: string): string[] {
  const bad: string[] = [];
  const labs = new Set(run.members.map((m) => m.lineage));
  if (run.stop.reason === "collapsed" || run.members.length < 2 || labs.size < 2) bad.push(`not a council: ${run.members.length} member(s) from ${labs.size} lab(s) answered`);
  if (labs.size !== run.members.length) bad.push("two members share a lab");
  if (run.brief.sha256 !== sha(`${run.brief.system}\n${run.brief.round1}`)) bad.push("the recorded brief does not match its hash");
  const r1 = run.rounds[0];
  if (!r1 || r1.kind !== "blind") bad.push("the first round is not the blind round");
  else for (const t of r1.turns) if (t.prompt_sha256 !== run.brief.sha256) bad.push(`member ${t.member} did not get the shared brief in round 1`);
  for (const m of run.members) if (!m.executed_model) bad.push(`member ${m.letter} has no executed model`);
  for (const l of run.requested) if (!run.members.some((m) => m.lineage === l) && !run.missing.some((m) => m.lineage === l)) bad.push(`${l} was requested and is neither a member nor named missing`);
  for (const m of run.members) if (m.executed_model && !modelFromLab(m.executed_model, m.lineage)) bad.push(`member ${m.letter} ran ${m.executed_model}, which is not a ${m.lineage} model`);
  for (const m of run.members) { const asked = run.seat_models?.[m.lineage]; if (asked && m.executed_model && !ranModel(m.executed_model, asked)) bad.push(`member ${m.letter} ran ${m.executed_model}, not the ${asked} the ${m.lineage} seat asks for`); }
  for (const r of run.rounds) for (const t of r.turns) {
    if (!t.executed_model) { bad.push(`round ${r.round}, member ${t.member}: no executed model`); continue; }
    const seat = run.members.find((m) => m.letter === t.member) ?? run.missing.find((m) => m.letter === t.member);
    if (seat && !modelFromLab(t.executed_model, seat.lineage)) bad.push(`round ${r.round}, member ${t.member} ran ${t.executed_model}, which is not a ${seat.lineage} model`);
    const first = run.rounds[0]?.turns.find((x) => x.member === t.member)?.executed_model;
    if (first && t.executed_model !== first) bad.push(`round ${r.round}, member ${t.member} ran ${t.executed_model}, not the ${first} it ran in round 1`);
  }
  run.rounds.forEach((r, i) => {
    if (r.kind !== "cross") return;
    for (const t of r.turns) {
      const before = run.rounds[i - 1]?.turns.find((x) => x.member === t.member)?.answer;
      const a = t.answer as CrossAnswer;
      if (before && before.choice !== a.choice && !a.changed) bad.push(`round ${r.round}: member ${t.member} switched options but is recorded as not moving`);
    }
  });
  run.rounds.forEach((r, i) => {
    if (r.round !== i + 1) bad.push(`round ${i + 1} is numbered ${r.round}`);
    const seen = r.turns.map((t) => t.member);
    if (new Set(seen).size !== seen.length) bad.push(`round ${r.round} has two turns from one member`);
    if (i > 0) { const before = new Set(run.rounds[i - 1].turns.map((t) => t.member)); for (const s of seen) if (!before.has(s)) bad.push(`round ${r.round}: member ${s} speaks after leaving the table`); }
  });
  for (const m of run.members) if (!r1?.turns.some((t) => t.member === m.letter)) bad.push(`member ${m.letter} has no round-one turn`);
  for (const m of run.missing) {
    if (run.members.some((x) => x.letter === m.letter)) bad.push(`seat ${m.letter} is both a member and missing`);
    if (!m.reason?.trim()) bad.push(`${m.lineage} is missing with no reason`);
  }
  // Every cross-examination turn answers every other member still at the table when the round ended.
  for (const r of run.rounds.filter((x) => x.kind === "cross")) {
    const table = r.turns.map((t) => t.member);
    for (const t of r.turns) {
      const to = (t.answer as CrossAnswer).responses.map((x) => x.to);
      for (const o of table.filter((l) => l !== t.member)) if (!to.includes(o)) bad.push(`round ${r.round}: member ${t.member} did not answer member ${o}`);
    }
  }
  if (run.stop.reason !== "collapsed" && run.rounds.length) {
    const max = DEPTHS[run.depth]?.maxRounds ?? 0;
    run.rounds.forEach((r, i) => {
      const got = stopAfter(r.round, r.turns, max);
      const isLast = i === run.rounds.length - 1;
      if (!isLast && got) bad.push(`the rounds ran past round ${r.round}, where the stop rule says ${got}`);
      if (isLast && got !== run.stop.reason) bad.push(`recorded stop "${run.stop.reason}" but the stop rule gives ${got ?? "another round"} after round ${r.round}`);
    });
    if (run.members.length >= 2 && JSON.stringify(buildMap(run.members, run.rounds, run.options)) !== JSON.stringify(run.map)) bad.push("the agreement map does not match the transcript");
  }
  if (verdict !== undefined) {
    for (const f of VERDICT_FIELDS) {
      const v = verdictField(verdict, f);
      if (!v) bad.push(`verdict: "${f}" is missing or empty`);
      else if (v.replace(/[^A-Za-z0-9]/g, "").length < MIN_FIELD_CHARS) bad.push(`verdict: "${f}" says too little to act on (${JSON.stringify(v)})`);
    }
    const split = verdictField(verdict, "Where they split") ?? "";
    const agree = verdictField(verdict, "Where they agree") ?? "";
    if (NO_SPLIT.test(split) && run.map.consensus !== true) bad.push(`verdict: says there is no split, but the map ${run.map.consensus === false ? "shows one" : "did not measure agreement"}`);
    if (run.map.consensus === null && !/not measured/i.test(`${agree}\n${split}`)) bad.push('verdict: the map did not measure agreement, so "Where they agree" or "Where they split" must say it was not measured');
    const missingLine = verdictField(verdict, "Missing");
    for (const m of run.missing) if (!new RegExp(`\\b${m.lineage}\\b`, "i").test(missingLine ?? "")) bad.push(`verdict: the Missing line does not name ${m.lineage}, which dropped out in round ${m.round}`);
    if (!run.missing.length && missingLine !== null) bad.push("verdict: carries a Missing line, but every lab answered");
    const call = verdictField(verdict, "Call");
    if (run.stop.reason === "single-round" && !/^(proceed|reconsider|need full debate)\b/i.test(call ?? "")) bad.push('verdict: a quick council needs a "Call:" of Proceed, Reconsider or Need full debate');
  }
  return bad;
}

// ---- The transcript -------------------------------------------------------------------------------------

const pct = (n: number) => `${Math.round(n * 100)}%`;

/** A round's heading text, with an optional Markdown prefix. */
function roundTitle(r: Round, prefix = ""): string {
  return r.kind === "blind" ? `${prefix}Round 1 · blind positions` : `${prefix}Round ${r.round} · cross-examination`;
}

/** Every turn of one round, as the transcript writes it. Shared by the transcript and the page, so they cannot drift. */
function turnLines(run: Run, r: Round): string[] {
  const who = (letter: string) => { const m = run.members.find((x) => x.letter === letter) ?? run.missing.find((x) => x.letter === letter); return m ? `${letter} · ${"executed_model" in m ? m.executed_model : m.lineage}` : letter; };
  const choice = (c: number | "other" | undefined) => (c === undefined ? "" : ` (option ${c === "other" ? "other" : `${c}: ${run.options[c - 1]}`})`);
  const out: string[] = [];
  for (const t of r.turns) {
    const a = t.answer;
    out.push(`**${who(t.member)}** · confidence ${pct(a.confidence)}${choice(a.choice)}`, ``);
    if ("responses" in a) {
      for (const x of a.responses) out.push(`- To ${x.to}: **${x.stance}**${x.objection ? `. Objection: ${x.objection}` : ""}${x.concede ? ` Concedes: ${x.concede}` : ""}`, ``);
      out.push(`Position${a.changed ? " (changed)" : " (held)"}: ${a.position}`, ``, `Reasoning: ${a.reasoning}`, ``);
      if (a.what_changed) out.push(`What moved it: ${a.what_changed}`, ``);
      if (a.cruxes.length) out.push(`Cruxes: ${a.cruxes.join(" · ")}`, ``);
    } else {
      out.push(`Position: ${a.position}`, ``, `Reasoning: ${a.reasoning}`, ``, `Its own weakest point: ${a.weakest_point}`, ``);
    }
    out.push(`Would change its mind: ${a.would_change_my_mind}`, ``);
  }
  return out;
}

export function render(run: Run): string {
  const out: string[] = [`### Transcript`, ``];
  out.push(`**Question:** ${run.question}`, ``);
  if (run.options.length) out.push(`**Options:** ${run.options.map((o, i) => `${i + 1}. ${o}`).join(" · ")}`, ``);
  if (run.context.length) out.push(`**Material read in full by every member:** ${run.context.map((c) => `\`${c.path}\` (${c.bytes} bytes)`).join(", ")}`, ``);
  out.push(`**Members:** ${run.members.map((m) => `${m.letter} · ${m.executed_model} (${m.lineage}${m.downgraded ? ", ran below the level asked for" : ""})`).join(" · ")}`, ``);
  const tries = (m: Missing) => (m.attempts?.length ? ` (${m.attempts.map((a, i) => `try ${i + 1}: ${Math.round(a.ms / 1000)} s`).join(", ")})` : "");
  if (run.missing.length) out.push(`**Missing:** ${run.missing.map((m) => `${m.lineage} (seat ${m.letter}, round ${m.round}): ${m.reason}${tries(m)}`).join("; ")}`, ``);
  out.push(`**Rounds:** ${run.rounds.length} at depth ${run.depth}; stopped: ${run.stop.reason}`, ``);
  for (const r of run.rounds) out.push(roundTitle(r, "#### "), ``, ...turnLines(run, r));
  out.push(`#### Computed map`, ``);
  const c = run.map.consensus;
  const whyNot = run.map.pairs.some((p) => p.stale) ? "a position moved in the last round, so the stances toward it are out of date" : "one blind round, no options";
  out.push(`- Consensus: ${c === null ? `not measured (${whyNot})` : c ? "yes" : "no"}`, ``);
  for (const p of run.map.pairs) out.push(`- ${p.a} and ${p.b}: **${p.status}** (${p.a} says ${p.a_to_b}, ${p.b} says ${p.b_to_a})${p.stale ? " · out of date: one of them moved this round" : ""}`, ``);
  if (run.map.choices) out.push(`- Choices: ${Object.entries(run.map.choices).map(([k, v]) => `${k === "other" ? "other" : `option ${k}`}: ${v.join(", ")}`).join(" · ")}`, ``);
  for (const m of run.map.members) {
    out.push(`- ${m.letter} moved in round(s): ${m.changed_in_rounds.join(", ") || "none"}`, ``);
    for (const o of m.standing_objections) out.push(`- Standing objection, ${m.letter} to ${o.to}: ${o.text}`, ``);
  }
  if (run.map.cruxes.length) out.push(`- Cruxes: ${run.map.cruxes.join(" · ")}`, ``);
  return out.join("\n").trimEnd() + "\n";
}

/**
 * The page a reader is handed: the verdict and the run laid out to be scanned, as Markdown that DocRender turns into a
 * designed page. The answer leads, the table of who chose what follows, each member's final position gets a section,
 * and the full transcript folds away round by round. Every word of the verdict and of each turn is the same text the
 * checked deliverable carries; only the layout differs.
 */
export function page(run: Run, verdict: string): string {
  const field = (label: string) => verdictField(verdict, label) ?? "";
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const title = verdict.match(/^#{1,3}[ \t]+(Council:[^\n]+?)[ \t]*$/m)?.[1] ?? `Council: ${run.question.split(/(?<=[.?!])\s/)[0].slice(0, 140)}`;
  const path = field("Recommended path"), call = field("Call");
  // The first sentence of the answer is the page's lede; the rest of it opens the verdict.
  const lead = call || path;
  const cut = lead.search(/(?<=[.?!])\s/);
  const lede = cut === -1 ? lead : lead.slice(0, cut), rest = cut === -1 ? "" : lead.slice(cut).trim();
  const picked = (letter: string) => { const hit = Object.entries(run.map.choices ?? {}).find(([, who]) => who.includes(letter)); return hit ? (hit[0] === "other" ? "Other" : `Option ${hit[0]}`) : "n/a"; };
  const c = run.map.consensus;
  const out: string[] = [`# ${title}`, ``, lede, ``, `## Verdict`, ``];
  // The rest opens the verdict as its lead callout when it is prose; a list or table that follows the first sentence stands as itself.
  if (rest) out.push(/^(?:[-*+] |\d+[.)] |\||#)/.test(rest) ? rest : `🎯 ${rest}`, ``);
  if (call && path) out.push(`### Recommended path`, ``, path, ``);
  out.push(`### Where they agree`, ``, field("Where they agree"), ``, `### Where they split`, ``, field("Where they split"), ``);
  out.push(`⚠️ **Strongest objection standing.** ${field("Strongest objection standing")}`, ``, `💡 **What would change it.** ${field("What would change it")}`, ``);

  out.push(`## The council`, ``, `${run.members.length} labs, ${run.rounds.length} round${run.rounds.length === 1 ? "" : "s"}, stopped on ${run.stop.reason}. Consensus: ${c === null ? "not measured" : c ? "yes" : "no"}.`, ``);
  out.push(`| Seat | Model | Lab | Final pick | Confidence | Moved in round |`, `| --- | --- | --- | --- | --- | --- |`);
  for (const m of run.map.members) out.push(`| **${m.letter}** | ${cell(m.executed_model)} | ${m.lineage} | ${picked(m.letter)} | ${pct(m.confidence)} | ${m.changed_in_rounds.join(", ") || "none"} |`);
  out.push(``);
  if (run.missing.length) out.push(`Missing: ${run.missing.map((m) => `${m.lineage} (seat ${m.letter}, round ${m.round}): ${m.reason}`).join("; ")}`, ``);
  if (run.map.pairs.length) {
    out.push(`| Pair | Stands | Each says |`, `| --- | --- | --- |`);
    for (const p of run.map.pairs) out.push(`| ${p.a} and ${p.b} | **${p.status}**${p.stale ? " (out of date)" : ""} | ${p.a} says ${p.a_to_b}, ${p.b} says ${p.b_to_a} |`);
    out.push(``);
  }
  if (run.options.length) { out.push(`### The options`, ``); run.options.forEach((o, i) => out.push(`${i + 1}. ${o}`)); out.push(``); }

  out.push(`## Final positions`, ``);
  for (const m of run.map.members) {
    out.push(`### ${m.letter} · ${m.executed_model}`, ``, m.position, ``);
    for (const o of m.standing_objections) out.push(`- **Objects to ${o.to}:** ${o.text}`);
    for (const x of m.cruxes) out.push(`- **Crux:** ${x}`);
    if (m.standing_objections.length || m.cruxes.length) out.push(``);
  }

  out.push(`## Transcript`, ``, `Every turn, in order, as the members wrote it.`, ``);
  out.push(`<details>`, `<summary>The question and what every member read</summary>`, ``, `**Question:** ${run.question}`, ``);
  if (run.context.length) out.push(`**Material read in full by every member:** ${run.context.map((x) => `\`${x.path}\` (${x.bytes} bytes)`).join(", ")}`, ``);
  out.push(`</details>`, ``);
  for (const r of run.rounds) out.push(`<details>`, `<summary>${roundTitle(r)}</summary>`, ``, ...turnLines(run, r), `</details>`, ``);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

/** DocRender, the one renderer for a Markdown document a person reads (LIFEOS/TOOLS/DocRender.ts). */
const DOC_RENDER = join(import.meta.dir, "../../../LIFEOS/TOOLS/DocRender.ts");

/** Write the page beside the deliverable and render it. Returns the HTML path, or the reason it could not be made. */
export function writePage(run: Run, verdict: string, deliverable: string): { html: string } | { error: string } {
  const base = deliverable.replace(/\.md$/i, "");
  const source = `${base}.page.md`, html = `${base}.html`;
  writeFileSync(source, page(run, verdict));
  if (!existsSync(DOC_RENDER)) return { error: `DocRender is not installed at ${DOC_RENDER}` };
  const r = Bun.spawnSync([process.execPath, DOC_RENDER, source, "--label", "Council", "--output", html], { stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 && existsSync(html) ? { html } : { error: r.stderr.toString().trim().split("\n")[0] || `DocRender exited ${r.exitCode}` };
}

// ---- CLI ------------------------------------------------------------------------------------------------

const USAGE = `Usage:
  bun Council.ts run --question <text | @file | -> [--option <text>]... [--context <file>]... [--depth quick|full|deep] [--members anthropic,openai,google,xai] [--out <dir>] [--json]
  bun Council.ts check <council.json> [--verdict <verdict.md>] [--deliverable <council.md>]
  bun Council.ts render <council.json>`;

function readRun(path: string): Run {
  if (!path || !existsSync(path)) throw new UsageError(`run file not found: ${path ?? "(none given)"}`);
  return JSON.parse(readFileSync(path, "utf8")) as Run;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") { console.log(USAGE); return cmd ? 0 : 64; }
  const multi: Record<string, string[]> = { "--option": [], "--context": [] };
  const one: Record<string, string> = {};
  const flags = new Set<string>();
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a in multi) { if (rest[i + 1] === undefined) throw new UsageError(`${a} needs a value`); multi[a].push(rest[++i]); }
    else if (["--question", "--depth", "--members", "--out", "--verdict", "--deliverable"].includes(a)) { if (rest[i + 1] === undefined) throw new UsageError(`${a} needs a value`); one[a] = rest[++i]; }
    else if (a === "--json") flags.add(a);
    else if (a.startsWith("--")) throw new UsageError(`unknown flag ${a}`);
    else pos.push(a);
  }

  if (cmd === "render") { process.stdout.write(render(readRun(pos[0]))); return 0; }

  if (cmd === "check") {
    const run = readRun(pos[0]);
    const verdict = one["--verdict"] ? readFileSync(one["--verdict"], "utf8") : undefined;
    const bad = checkRun(run, verdict);
    if (bad.length) { for (const b of bad) console.error(`✗ ${b}`); return 1; }
    console.log(`✓ council holds: ${run.members.length} labs (${run.members.map((m) => m.executed_model).join(", ")}), ${run.rounds.length} round(s), stopped on ${run.stop.reason}${verdict === undefined ? "" : "; verdict carries every field"}`);
    if (verdict !== undefined) {
      const dest = one["--deliverable"] ?? join(dirname(resolve(pos[0])), "council.md");
      writeFileSync(dest, `${verdict.trimEnd()}\n\n${render(run)}`);
      console.log(`deliverable: ${dest}`);
      // The reader's copy: the same verdict and transcript as a designed page. A council whose page did not render is not ready to hand over.
      const made = writePage(run, verdict, dest);
      if ("error" in made) { console.error(`✗ page: ${made.error}`); return 1; }
      console.log(`page: ${made.html}`);
    }
    return 0;
  }

  if (cmd === "run") {
    let q = one["--question"];
    if (!q) throw new UsageError("--question is required");
    if (q === "-") q = await Bun.stdin.text();
    else if (q.startsWith("@")) { if (!existsSync(q.slice(1))) throw new UsageError(`question file not found: ${q.slice(1)}`); q = readFileSync(q.slice(1), "utf8"); }
    const depth = (one["--depth"] ?? "full") as Depth;
    if (!(depth in DEPTHS)) throw new UsageError(`--depth takes quick, full or deep (got "${depth}")`);
    const members = one["--members"] ? (one["--members"].split(",").map((s) => s.trim()).filter(Boolean) as Lineage[]) : undefined;
    const run = await runCouncil({ question: q, options: multi["--option"], contextPaths: multi["--context"], depth, members, seatModels: seatModelsFrom() });
    const dir = one["--out"] ? resolve(one["--out"]) : mkdtempSync(join(tmpdir(), `council-${run.started.replace(/[:.]/g, "-")}-`));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "council.json");
    writeFileSync(file, JSON.stringify(run, null, 2) + "\n");
    const transcript = render(run);
    writeFileSync(join(dir, "transcript.md"), transcript);
    if (flags.has("--json")) console.log(JSON.stringify(run, null, 2));
    else process.stdout.write(transcript);
    console.error(`run: ${file}`);
    const bad = checkRun(run);
    for (const b of bad) console.error(`✗ ${b}`);
    return run.stop.reason === "collapsed" || run.members.length < 2 ? 2 : bad.length ? 1 : 0;
  }

  throw new UsageError(`unknown command "${cmd}"`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    console.error(e instanceof UsageError ? `${e.message}\n\n${USAGE}` : `Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = e instanceof UsageError ? 64 : 1;
  });
}
