#!/usr/bin/env bun
/**
 * @version 1.1.0.0
 * RouteLedger.ts — every interactive turn's route, recorded in Replay so a routing change can be read backwards
 * after the transcripts are pruned (Router ISA F39, R376 to R383).
 *
 * A turn is one typed prompt and the work done before the next one. ModelRetro already turns transcripts into
 * credited, labelled turns; this file reuses it and adds what it lacks: the turn's index and depth in its session,
 * whether it was substantive, which other models worked in it and why (chosen, named, mandated, judge), and the
 * version of PREFERENCES § Routing the session started under. One row per turn goes to the Replay stream
 * `route-turn`; the row carries ids, counts and names, never prompt or answer text.
 *
 * Cross-vendor runs come from the Replay stream `worker-run` (LIFEOS/TOOLS/lib/WorkerRun.ts), counted only when
 * the row's agent is a dispatchable one, so bench, judge and helper runs never count as routing.
 *
 * Markers (a change to § Routing, the registry's ladder or lanes, or the Fable judge) are computed from git, never
 * curated. This tool reports counts and dates. It ranks nothing and says nothing about why a number moved.
 *
 * Usage:
 *   bun LIFEOS/ROUTER/RouteLedger.ts roll [--days N] [--dry-run] [--revise]  write the rows for the last N days (default 2); idempotent
 *   bun LIFEOS/ROUTER/RouteLedger.ts daily --days N [--json]    one object per recorded day
 *   bun LIFEOS/ROUTER/RouteLedger.ts markers --days N [--json]  the routing markers and per-day doctrine churn
 *   bun LIFEOS/ROUTER/RouteLedger.ts cards --days N [--json]    every version of § Routing in force in those days
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { append, scan, writeEvent, type EventInput, type ReplayRow } from "../REPLAY/index";
import { activeMode, flips as modeFlips, type Flip } from "./Mode";
import { InvariantViolation, invariant } from "../TOOLS/Invariant";
import { dayKey, principalTimezone } from "../TOOLS/lib/Timezone";
import { CROSS_VENDOR, parseClaudeId } from "../TOOLS/models";
import { hasMoved, modelOn } from "../TOOLS/lib/AgentModelMoves";
import { getClaudeDir, lifeosPath } from "../TOOLS/Paths";
import { listSessions, parseSession, turnAt, type Turn } from "./ModelRetro";
import { threshold as fableThreshold, verdictPath, type Verdict } from "./FableRoute";

// ── The contract (shared with the Pulse router page) ─────────────────────────────────────────────

export type Origin = "chosen" | "named" | "mandated" | "judge" | "mode";
/** "unknown" is a model id nothing recognises; it is never counted as a second lab. */
export type Lab = "anthropic" | "openai" | "google" | "xai" | "local" | "unknown";
/** Model names are family names, never ids: Fable, Opus, Sonnet, Haiku, Sol, Astra, Neon, Carbon, Argon, Grok, Other. */
export interface RouteTurn {
  ts: string;
  day: string;
  session: string; idx: number; depth: "early" | "mid" | "late";
  substantive: boolean;
  main: string;
  touched: { model: string; lab: Lab; origin: Origin }[];
  card: string;
  reaction: "corrected" | "frustrated" | "praised" | "neutral" | "none";
  detector: string;
  /** The Fable judge's score for this turn's prompt and whether it clears the judge's threshold; null when the judge did not score it, absent on rows written before R399. */
  judge?: { score: number; hard: boolean } | null;
  /** File changes the main model made itself in the turn, scratch and temp paths left out; absent on rows written before R406. */
  edits?: number;
}
export interface RouteDay {
  day: string; turns: number; substantive: number;
  soloSubstantive: number;
  chosenSecondLab: number;
  forcedSecondLab: number;
  chosenAny: number;
  models: Record<string, ModelOrigins>;
  /** Turns the Fable judge scored, and of them the ones that cleared its threshold (R399, R401). */
  judged: number; hard: number;
  /** Hard turns Neon or Carbon read, and those where the session chose it. */
  hardGoogle: number; hardGoogleChosen: number;
  /** Turns Fable worked in, and those with Neon or Carbon beside it. */
  fable: number; fableGoogle: number;
  /** Substantive turns that carry an edit count, the build turns among them (BUILD_EDITS or more edits, or a chosen builder), and the build turns kept on the main model with no chosen builder (R406). */
  editsMeasured: number; build: number; buildKept: number;
  labeled: number; corrected: number; frustrated: number; praised: number;
  cards: string[];
  /** Every model that worked that day, the main model included: the turns it worked in (one per turn) and the turns it carried as the main model (R386). */
  worked: WorkedModel[];
}
/** A model's touched turns on a day: chosen, and forced split by why (R401). forced is named + mandated + judge + mode. */
export interface ModelOrigins { chosen: number; forced: number; named: number; mandated: number; judge: number; mode: number }
export interface WorkedModel { model: string; lab: Lab; turns: number; main: number }
export interface RouteMarker { ts: string; day: string; kind: "card" | "registry" | "judge" | "mode"; label: string; commits: number }

export const STREAM = "route-turn";
const WRITER = "tool:RouteLedger";
const DAY_MS = 86_400_000;
const REACTIONS: readonly string[] = ["corrected", "frustrated", "praised", "neutral", "none"];
const ORIGINS: readonly string[] = ["chosen", "named", "mandated", "judge", "mode"];
const LABS: readonly string[] = ["anthropic", "openai", "google", "xai", "local", "unknown"];
const FAMILIES: readonly string[] = ["Fable", "Opus", "Sonnet", "Haiku", "Sol", "Astra", "Neon", "Carbon", "Argon", "Grok", "Other"];

/** A prompt this long (and not a slash command) is substantive on its own; so is a main-model answer this large. */
export const SUBSTANTIVE_PROMPT_CHARS = 80;
export const SUBSTANTIVE_OUTPUT_TOKENS = 1500;
/** A session's last turn has no reaction yet; it is held back until the session has been quiet this long. */
export const QUIET_MS = 6 * 3_600_000;
/** Commits closer together than this are one marker. */
export const MERGE_MS = 6 * 3_600_000;
/** A verdict file written this close to a turn's start belongs to that turn. */
const VERDICT_MATCH_MS = 30_000;
/** A worker run counts for the turn that holds its start, give or take this. */
const RUN_SLOP_MS = 30_000;

// ── Families, labs and names ─────────────────────────────────────────────────────────────────────

const LAB: Record<string, Lab> = {
  Fable: "anthropic", Opus: "anthropic", Sonnet: "anthropic", Haiku: "anthropic",
  Sol: "openai", Astra: "openai", Neon: "google", Carbon: "google", Argon: "google", Grok: "xai",
};
const cap = (s: string): string => s[0]!.toUpperCase() + s.slice(1);

/** An id as the registry writes it: trimmed, lower case, with no context suffix such as [1m]. */
const normalizeId = (id: string): string => id.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
/** Model ids that run on the principal's own boxes: the registry's local pin and the open-weight families that stand beside it. */
const LOCAL_ID = /^(qwen|llama|mistral|deepseek|nemotron|gemma|inkling|mlx|ollama)/;

/** The lab a model id that is no named family belongs to, from the id's own vendor prefix; an id nothing recognises is unknown. */
function labOfId(id: string): Lab {
  const norm = normalizeId(id);
  if (/^claude/.test(norm)) return "anthropic";
  if (/^(gpt|o\d|codex)/.test(norm)) return "openai";
  if (/^gemini/.test(norm)) return "google";
  if (/^grok/.test(norm)) return "xai";
  if (norm === CROSS_VENDOR.local?.toLowerCase() || LOCAL_ID.test(norm)) return "local";
  return "unknown";
}

/** The family a model id belongs to. Ids are resolved through the registry's pins and lane words, never typed here. */
export function familyOfModel(raw: string): { family: string; lab: Lab } {
  const id = normalizeId(raw);
  const claude = parseClaudeId(id);
  if (claude?.tier) return { family: cap(claude.tier), lab: "anthropic" };
  for (const lane of ["sol", "astra", "neon", "carbon", "argon", "grok"]) {
    if (id === CROSS_VENDOR[lane]?.toLowerCase() || new RegExp("(^|-)" + lane + "(-|$)").test(id)) return { family: cap(lane), lab: LAB[cap(lane)]! };
  }
  return { family: "Other", lab: labOfId(id) };
}

/** Subagent types whose work runs on another lab's model: the Claude carrier of such an agent is never counted as a Claude model. */
const WRAPPER_AGENTS: Record<string, { family: string; lab: Lab }> = {
  Neon: { family: "Neon", lab: "google" }, Carbon: { family: "Carbon", lab: "google" }, Argon: { family: "Argon", lab: "google" },
  Sol: { family: "Sol", lab: "openai" }, Astra: { family: "Astra", lab: "openai" }, Grok: { family: "Grok", lab: "xai" },
  Pentest: { family: "Other", lab: "openai" },
  GeminiResearcher: { family: "Other", lab: "google" }, Gemini: { family: "Other", lab: "google" },
  Qwen: { family: "Other", lab: "local" }, Inkling: { family: "Other", lab: "local" },
};

/**
 * The family a wrapper agent's run is filed under. A wrapper whose registry slot has moved (CodexResearcher: Sol, then Astra) is
 * read by the OpenAI model its meta file names, else by the model the slot held the day the run began; the Claude carrier a
 * meta file names is not the model that ran. Router R468.
 */
function wrapperFamily(agent: string, metaModel: unknown, startMs: number): { family: string; lab: Lab } | undefined {
  if (!hasMoved(agent)) return WRAPPER_AGENTS[agent];
  const named = typeof metaModel === "string" && metaModel.trim() ? familyOfModel(metaModel) : null;
  if (named?.lab === "openai") return named;
  const model = modelOn(agent, CROSS_VENDOR[agent[0]!.toLowerCase() + agent.slice(1)] ?? null, startMs);
  return model ? familyOfModel(model) : { family: "Other", lab: "openai" };
}

/** The agents a worker-run row may name and still count as routing. Gauntlet lanes, vision and Assay judges and the helper scripts are not here. */
export const DISPATCH_AGENTS: ReadonlySet<string> = new Set(["Neon", "Carbon", "Argon", "Sol", "Astra", "Grok"]);
/** A worker run that ended in one of these did no work for its turn, so it is not routing. */
const FAILED_VERDICTS: ReadonlySet<string> = new Set(["error", "timeout", "blocked", "refused"]);

const NAMED: ReadonlyArray<[string, RegExp]> = [
  ["Fable", /\bfable(think)?\b/i], ["Opus", /\bopus\b/i], ["Sonnet", /\bsonnet\b/i], ["Haiku", /\bhaiku\b/i],
  ["Sol", /\bsol\b/i], ["Astra", /\bastra\b/i], ["Neon", /\bneon\b/i], ["Carbon", /\bcarbon\b/i],
  ["Argon", /\bargon\b/i], ["Grok", /\bgrok\b/i],
];
/** The one-letter shortcut for Neon counts as naming it only as the first or last word of the prompt. */
const NEON_SHORTCUT = /^\s*\/?n(\s|$)|(\s|^)\/?n\s*$/i;

/** The families the principal's prompt names, by name or shortcut. */
export function namedFamilies(prompt: string): Set<string> {
  const out = new Set<string>();
  for (const [family, re] of NAMED) if (re.test(prompt)) out.add(family);
  if (NEON_SHORTCUT.test(prompt)) out.add("Neon");
  return out;
}

const depthOf = (idx: number): RouteTurn["depth"] => (idx <= 10 ? "early" : idx <= 30 ? "mid" : "late");

// ── One session into route turns (pure) ──────────────────────────────────────────────────────────

/** A model credited to a turn of a session: by position in the session's turns. A wrapper subagent also carries the span it ran in, so the worker run it made is not credited a second time. */
export interface Worker { turn: number; family: string; lab: Lab; span?: { from: number; to: number } }
export interface SessionRead { session: string; project: string; mtime: number; turns: Turn[]; workers: Worker[] }
export interface RouteContext {
  /** The 8-hex hash of § Routing as git held it at the given instant. */
  card: (ms: number) => string;
  /** The Fable judge's latest verdict for a session, or null. */
  verdict: (session: string) => Verdict | null;
  /** What the plugin's hook log says of a turn: true when the judge moved it to Fable, false when the log covers the turn and shows no move, null when no row covers it. */
  judged?: (session: string, startMs: number, endMs: number) => boolean | null;
  /** The Fable judge's score for the turn starting at startMs, or null when it scored none (R399). */
  judgeAt?: (session: string, startMs: number, endMs: number) => { score: number; hard: boolean } | null;
  /** The router mode on at an instant, or null (R400). */
  modeAt?: (ms: number) => string | null;
  detector: string;
}

const mainKey = (t: Turn): string | undefined => Object.keys(t.models).find((k) => k.startsWith("main:"));
const mainFamilyOf = (t: Turn): string | null => { const k = mainKey(t); return k ? familyOfModel(k.slice(5)).family : null; };

/**
 * Whether the Fable judge put this turn on Fable. The plugin's hook log decides it when a row covers the turn (a
 * fable-turn row says the judge moved it; a covered turn with none says it was not moved). Where no row covers the
 * turn, the session's verdict file for it says swap, or, when that file has since been overwritten, Fable answered
 * this turn alone between turns the session's own model answered.
 */
function ranByJudge(s: SessionRead, i: number, mains: Array<string | null>, verdict: Verdict | null, judged: RouteContext["judged"]): boolean {
  if (mains[i] !== "Fable") return false;
  const t = s.turns[i]!;
  const logged = judged?.(s.session, t.startMs, Number.isFinite(t.endMs) ? t.endMs : Infinity);
  if (logged !== null && logged !== undefined) return logged;
  if (verdict?.swap && Math.abs(verdict.at - t.startMs) <= VERDICT_MATCH_MS) return true;
  const neighbours = [i - 1, i + 1].filter((j) => j >= 0 && j < s.turns.length).map((j) => mains[j]);
  return neighbours.length > 0 && neighbours.every((m) => m !== "Fable");
}

/** Every route turn of a session, whatever its age. Turns that were not answered by a model have no route and are left out. */
export function routeTurns(s: SessionRead, ctx: RouteContext): RouteTurn[] {
  if (!s.turns.length) return [];
  const mains = s.turns.map(mainFamilyOf);
  const verdict = ctx.verdict(s.session);
  const card = ctx.card(s.turns[0]!.startMs);
  const out: RouteTurn[] = [];
  s.turns.forEach((t, i) => {
    const main = mains[i];
    const key = mainKey(t);
    if (!main || !key) return;
    const prompt = t.prompt.trim();
    const substantive = (prompt.length >= SUBSTANTIVE_PROMPT_CHARS && !/^\/\S/.test(prompt)) || (t.models[key] ?? 0) >= SUBSTANTIVE_OUTPUT_TOKENS;
    const named = namedFamilies(t.prompt);
    // A prompt that names Fable asked for it, so the judge did not put the turn there.
    const judged = !named.has("Fable") && ranByJudge(s, i, mains, verdict, ctx.judged);
    const found = new Map<string, Lab>();
    for (const w of s.workers) if (w.turn === i && w.family !== main && !found.has(w.family)) found.set(w.family, w.lab);
    // A turn the judge moved onto Fable is a Fable turn nobody asked for, so it is recorded as forced use of Fable.
    if (judged) found.set("Fable", "anthropic");
    const fableWorked = main === "Fable" || found.has("Fable");
    // A second lab the session would have chosen is the mode's doing while a router mode is on (R400).
    const underMode = !!ctx.modeAt?.(t.startMs);
    const touched = [...found.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([model, lab]) => {
      const origin: Origin = named.has(model) ? "named"
        : judged && model === "Fable" ? "judge"
        : (model === "Neon" || model === "Carbon") && fableWorked ? "mandated"
        : underMode && isSecondLab(lab) ? "mode" : "chosen";
      return { model, lab, origin };
    });
    const judge = ctx.judgeAt?.(s.session, t.startMs, Number.isFinite(t.endMs) ? t.endMs : Infinity) ?? null;
    const ts = new Date(t.startMs).toISOString();
    out.push({
      ts, day: dayKey(ts)!, session: s.session, idx: i + 1, depth: depthOf(i + 1), substantive, main, touched,
      card, reaction: t.reaction, detector: ctx.detector, judge, edits: t.edits,
    });
  });
  return out;
}

// ── Reading transcripts, subagents and worker runs ───────────────────────────────────────────────

function head(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally { closeSync(fd); }
}

/**
 * The text of an interactive session's transcript, or null for any other. The start of the file settles a headless
 * one, so a large unattended transcript is never read whole; an interactive one is read once and its text handed on.
 */
function readInteractive(file: string): string | null {
  const entry = head(file, 65_536).match(/"entrypoint":"([^"]+)"/);
  if (entry && entry[1] !== "cli") return null;
  const text = readFileSync(file, "utf8");
  return entry || text.includes('"entrypoint":"cli"') ? text : null;
}

/** The last timestamp in a file's final 64 KB, or NaN. */
function lastTimestamp(path: string): number {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 65_536);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, size - len);
    const all = [...buf.subarray(0, n).toString("utf8").matchAll(/"timestamp":"([^"]+)"/g)];
    return all.length ? Date.parse(all[all.length - 1]![1]!) : NaN;
  } finally { closeSync(fd); }
}

/** The first line of a file, read in chunks up to a cap; a subagent's first row holds its whole brief and can run to hundreds of kilobytes. */
function firstLine(path: string, cap: number): string {
  const fd = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(65_536);
    let text = "";
    for (let read = 0; read < cap;) {
      const n = readSync(fd, chunk, 0, chunk.length, read);
      if (n <= 0) break;
      read += n;
      text += chunk.subarray(0, n).toString("utf8");
      if (text.includes("\n")) break;
    }
    return text.split("\n")[0]!;
  } finally { closeSync(fd); }
}

const ALIASES: Record<string, string> = { fable: "Fable", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku" };
/** The family a subagent ran on: the model its meta file names (an alias like "sonnet", with or without a context suffix or capitals, or an id), else the first model its transcript shows. */
function subagentFamily(metaModel: string, transcript: string): { family: string; lab: Lab } | null {
  const alias = ALIASES[normalizeId(metaModel)];
  if (alias) return { family: alias, lab: "anthropic" };
  if (metaModel.trim()) return familyOfModel(metaModel);
  const seen = [...head(transcript, 1_048_576).matchAll(/"model":"([^"]+)"/g)].map((m) => m[1]!).find((m) => m !== "<synthetic>");
  return seen ? familyOfModel(seen) : null;
}

/** Every subagent transcript of a session: its own, and the ones its workflow runs started under subagents/workflows/<run>/. */
function subagentFiles(subDir: string): string[] {
  if (!existsSync(subDir)) return [];
  const dirs = [subDir];
  const runs = join(subDir, "workflows");
  if (existsSync(runs)) for (const run of readdirSync(runs)) dirs.push(join(runs, run));
  return dirs.flatMap((d) => { try { return readdirSync(d).filter((f) => f.endsWith(".jsonl")).map((f) => join(d, f)); } catch { return []; } });
}

/** Credit each subagent to the turn its first row falls in: the model it ran, or the lab its agent type stands for. */
function creditSubagents(turns: Turn[], subDir: string): Worker[] {
  const out: Worker[] = [];
  for (const file of subagentFiles(subDir)) {
    const firstTs = firstLine(file, 1_048_576).match(/"timestamp":"([^"]+)"/)?.[1];
    const first = firstTs ? Date.parse(firstTs) : NaN;
    if (!Number.isFinite(first)) continue;
    const at = turns.indexOf(turnAt(turns, first) as Turn);
    if (at < 0) continue;
    let meta: { agentType?: unknown; model?: unknown } = {};
    try { meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")); } catch { /* no meta beside it */ }
    const wrapped = wrapperFamily(String(meta.agentType ?? ""), meta.model, first);
    if (wrapped) {
      const end = lastTimestamp(file);
      out.push({ turn: at, ...wrapped, span: { from: first, to: Number.isFinite(end) && end >= first ? end : first } });
      continue;
    }
    const fam = subagentFamily(typeof meta.model === "string" ? meta.model : "", file);
    if (fam) out.push({ turn: at, ...fam });
  }
  return out;
}

export interface WorkerRunFact { session: string; startMs: number; family: string; lab: Lab }

/** Cross-vendor runs recorded since a time, from the worker-run stream. Only dispatchable agents count; fallback `key` rows and runs that failed are skipped. */
export function readWorkerRuns(sinceMs: number): WorkerRunFact[] {
  const rows = scan({ streams: ["worker-run"], classes: ["personal"], fromDate: new Date(sinceMs).toISOString().slice(0, 10) }).rows;
  const out: WorkerRunFact[] = [];
  for (const r of rows) {
    const d = r.data as Record<string, unknown> | null;
    if (!d || typeof d.agent !== "string" || !DISPATCH_AGENTS.has(d.agent)) continue;
    if (d.verdict === "key" || r.kind === "key" || !r.session) continue;
    if (typeof d.verdict === "string" && FAILED_VERDICTS.has(d.verdict)) continue;
    const end = Date.parse(r.ts);
    const dur = typeof d.duration_ms === "number" && d.duration_ms >= 0 ? d.duration_ms : 0;
    if (!Number.isFinite(end)) continue;
    out.push({ session: r.session, startMs: end - dur, family: d.agent, lab: LAB[d.agent]! });
  }
  return out;
}

export interface Sources {
  projectsDir: string;
  runs: WorkerRunFact[];
}

/** Read one interactive session: its turns, the subagents that worked in them and the cross-vendor runs recorded under its id. */
export function readSession(meta: { id: string; file: string; dir: string; project: string; mtime: number }, src: Sources): SessionRead | null {
  const text = readInteractive(meta.file);
  if (text === null) return null;
  const turns = parseSession(text, meta.id, meta.project);
  if (!turns.length) return null;
  const workers = creditSubagents(turns, join(meta.dir, meta.id, "subagents"));
  const wrappers = workers.filter((w) => w.span);
  for (const run of src.runs) {
    if (run.session !== meta.id) continue;
    // The run a wrapper subagent made is the subagent's work, already credited to the turn the subagent began in.
    if (wrappers.some((w) => w.family === run.family && run.startMs >= w.span!.from - RUN_SLOP_MS && run.startMs <= w.span!.to + RUN_SLOP_MS)) continue;
    // The turn that holds the run's start, and only when none does, the turn within the slop of it.
    const holder = turnAt(turns, run.startMs) ?? turnAt(turns, run.startMs, RUN_SLOP_MS);
    const at = holder ? turns.indexOf(holder) : -1;
    if (at >= 0) workers.push({ turn: at, family: run.family, lab: run.lab });
  }
  return { session: meta.id, project: meta.project, mtime: meta.mtime, turns, workers };
}

// ── The version of § Routing a session started under ─────────────────────────────────────────────

const NO_CARD = "00000000";
const CARD_FORMAT = /^[0-9a-f]{8}$/;
const sha = (text: string, n: number): string => createHash("sha256").update(text).digest("hex").slice(0, n);

/** The text of the `## Routing` section, trimmed line by line, or "" when the file has none. */
export function routingSection(md: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => /^## Routing\s*$/.test(l));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^#{1,2} /.test(lines[i]!)) { end = i; break; }
  return lines.slice(start, end).map((l) => l.trimEnd()).join("\n").trim();
}
export const cardHash = (section: string): string => (section ? sha(section, 8) : NO_CARD);

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
}
const gitShow = (repo: string, rev: string, file: string): string | null => {
  try { return git(repo, ["show", rev + ":" + file]); } catch { return null; }
};

/** The card hash a session started under: PREFERENCES § Routing as the commit in force at that instant held it. A hash is computed once per commit. */
export function gitCard(repo: string, file: string): (ms: number) => string {
  let commits: Array<{ sha: string; ms: number }> | null = null;
  const hashes = new Map<string, string>();
  return (ms) => {
    commits ??= git(repo, ["log", "--format=%H %ct", "--", file]).trim().split("\n").filter(Boolean)
      .map((l) => { const [h, ct] = l.split(" "); return { sha: h!, ms: Number(ct) * 1000 }; });
    const hit = commits.find((c) => c.ms <= ms);
    if (!hit) return NO_CARD;
    let h = hashes.get(hit.sha);
    if (h === undefined) { h = cardHash(routingSection(gitShow(repo, hit.sha, file) ?? "")); hashes.set(hit.sha, h); }
    return h;
  };
}

// ── Every version of § Routing (R389) ────────────────────────────────────────────────────────────

/**
 * A version of § Routing as the chart marks it: the commits that changed the section inside MERGE_MS of each other are
 * one version, dated and labelled by the last of them, so each version is one card marker. hashes holds the hash of
 * the section after every commit in the burst, since a session that started mid-burst recorded one of them.
 */
export interface CardVersion { hash: string; hashes: string[]; ts: string; day: string; label: string; text: string; commits: number }
const CARD_CACHE_VERSION = 1;

function isCardVersion(v: unknown): v is CardVersion {
  const c = v as CardVersion | null;
  return !!c && CARD_FORMAT.test(c.hash) && Array.isArray(c.hashes) && c.hashes.includes(c.hash) && c.hashes.every((h) => CARD_FORMAT.test(h))
    && typeof c.ts === "string" && DAY_FORMAT.test(c.day) && typeof c.label === "string" && typeof c.text === "string"
    && cardHash(c.text) === c.hash && Number.isInteger(c.commits) && c.commits >= 1;
}

/** Every version of § Routing in the repo's history, oldest first, one git show per commit that touched the file. */
function cardHistory(repo: string): CardVersion[] {
  const commits = git(repo, ["log", "--format=%H%x1f%ct%x1f%s", "--", CARD_FILE]).split("\n").filter(Boolean)
    .map((l) => { const [sha, ct, ...s] = l.split("\x1f"); return { sha: sha!, ms: Number(ct) * 1000, subject: s.join("\x1f") }; }).reverse();
  const changes: Array<Commit & { text: string }> = [];
  let previous: string | null = null;
  for (const c of commits) {
    const text = routingSection(gitShow(repo, c.sha, CARD_FILE) ?? "");
    if (text !== previous && !(previous === null && !text)) changes.push({ ...c, text });
    previous = text;
  }
  const out: CardVersion[] = [];
  let group: Array<Commit & { text: string }> = [];
  const flush = (): void => {
    if (!group.length) return;
    const last = group[group.length - 1]!;
    const ts = new Date(last.ms).toISOString();
    out.push({ hash: cardHash(last.text), hashes: [...new Set(group.map((g) => cardHash(g.text)))], ts, day: dayKey(ts)!, label: last.text ? markerLabel("card", last.subject) : "Routing card removed", text: last.text, commits: group.length });
    group = [];
  };
  for (const c of changes) {
    if (group.length && c.ms - group[group.length - 1]!.ms > MERGE_MS) flush();
    group.push(c);
  }
  flush();
  return out;
}

/**
 * Every version of PREFERENCES § Routing in force inside the last N days, oldest first: the version in force when the
 * window opened, then each later one. Each carries the section's text, the hash a route turn records for it (so turns
 * map onto versions) and the cleaned subject of its last commit; commits that changed the section within six hours of
 * each other are one version, matching the card markers one for one. Computed from git, never curated; an install with
 * no USER repo, or one with no commit yet, has none. The whole history is kept in a JSON file named for the USER repo's
 * HEAD, so a call with nothing new runs no git show.
 */
export function cardVersions(sinceDays: number, opts: { now?: number; userRepo?: string | null; cacheDir?: string | null } = {}): CardVersion[] {
  let repo: string | null;
  try { repo = opts.userRepo !== undefined ? opts.userRepo : userRepo(); } catch { repo = null; }
  if (!repo) return [];
  let head: string;
  try { head = git(repo, ["rev-parse", "--verify", "HEAD"]).trim(); } catch { return []; } // a repo with no commit yet
  const dir = opts.cacheDir === undefined ? (opts.userRepo !== undefined ? null : lifeosPath("MEMORY", "STATE", "route-ledger")) : opts.cacheDir;
  const name = "cards-" + head.slice(0, 12) + ".json";
  let all: CardVersion[] | null = null;
  if (dir) {
    try {
      const c = JSON.parse(readFileSync(join(dir, name), "utf8")) as { v: number; head: string; versions: unknown[] };
      if (c.v === CARD_CACHE_VERSION && c.head === head && Array.isArray(c.versions) && c.versions.every(isCardVersion)) all = c.versions as CardVersion[];
    } catch { /* no file yet, or one from another version: recompute */ }
  }
  if (!all) {
    all = cardHistory(repo);
    if (dir) {
      invariant(/^cards-[0-9a-f]{1,12}\.json$/.test(name), "a card cache file is named for the USER repo's HEAD");
      invariant(all.every(isCardVersion), "every cached card version is well formed, its hash the hash of its text");
      try {
        mkdirSync(dir, { recursive: true });
        const tmp = join(dir, name + "." + process.pid + ".tmp");
        writeFileSync(tmp, JSON.stringify({ v: CARD_CACHE_VERSION, head, versions: all }));
        renameSync(tmp, join(dir, name));
      } catch (e) { console.error("route ledger: card cache not kept: " + (e as Error).message); }
    }
  }
  const sinceMs = (opts.now ?? Date.now()) - (sinceDays + 1) * DAY_MS;
  let first = 0;
  all.forEach((v, i) => { if (Date.parse(v.ts) < sinceMs) first = i; });
  return all.slice(first);
}

/** The repo this file is committed in; the config dir an env var names may be a slot of symlinks and no repo. */
function repoRoot(): string { return git(import.meta.dir, ["rev-parse", "--show-toplevel"]).trim(); }
function userRepo(): string { return realpathSync(join(repoRoot(), "LIFEOS", "USER")); }
const CARD_FILE = "CONFIG/PREFERENCES.md";

function detectorVersion(): string {
  const text = readFileSync(join(import.meta.dir, "ModelRetro.ts"), "utf8");
  return text.match(/@version\s+(\S+)/)?.[1] ?? "";
}

// ── Rows in Replay ───────────────────────────────────────────────────────────────────────────────

const turnKey = (session: string, ts: string): string => session + "|" + ts;

const DAY_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const DEPTHS: readonly string[] = ["early", "mid", "late"];

const isJudge = (j: unknown): j is { score: number; hard: boolean } => {
  const r = j as { score?: unknown; hard?: unknown } | null;
  return !!r && typeof r === "object" && typeof r.score === "number" && r.score >= 0 && r.score <= 1 && typeof r.hard === "boolean";
};

/** A stored row is read only when every field has the shape the tool writes: free text in a stored row never reaches a reader. */
function isRouteTurn(d: unknown): d is RouteTurn {
  const t = d as RouteTurn | null;
  if (!t || typeof t !== "object") return false;
  if (typeof t.ts !== "string" || !Number.isFinite(Date.parse(t.ts)) || typeof t.day !== "string" || !DAY_FORMAT.test(t.day)) return false;
  if (typeof t.session !== "string" || t.session.length === 0 || t.session.length > 128) return false;
  if (!Number.isInteger(t.idx) || t.idx < 1 || typeof t.substantive !== "boolean" || !DEPTHS.includes(t.depth)) return false;
  if (typeof t.main !== "string" || !FAMILIES.includes(t.main) || typeof t.card !== "string" || !CARD_FORMAT.test(t.card)) return false;
  if (typeof t.reaction !== "string" || !REACTIONS.includes(t.reaction) || typeof t.detector !== "string" || t.detector.length > 32) return false;
  if (t.judge !== undefined && t.judge !== null && !isJudge(t.judge)) return false;
  if (t.edits !== undefined && !(Number.isInteger(t.edits) && t.edits >= 0)) return false;
  return Array.isArray(t.touched) && t.touched.every((m) =>
    !!m && typeof m === "object" && typeof m.model === "string" && FAMILIES.includes(m.model)
    && typeof m.lab === "string" && LABS.includes(m.lab) && typeof m.origin === "string" && ORIGINS.includes(m.origin));
}

/** The stored turns since a time, one per turn: a later row for the same session and start replaces an earlier one (a revision). */
function rowsSince(sinceMs: number): Map<string, RouteTurn> {
  const fromDate = new Date(sinceMs).toISOString().slice(0, 10);
  const out = new Map<string, RouteTurn>();
  for (const r of scan({ streams: [STREAM], classes: ["system"], fromDate }).rows as ReplayRow[]) {
    if (isRouteTurn(r.data)) out.set(turnKey(r.data.session, r.data.ts), r.data);
  }
  return out;
}

/** A day key moved by whole calendar days. Date arithmetic, so a 23- or 25-hour day never shifts it. */
const shiftDayKey = (day: string, n: number): string =>
  new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) + n * DAY_MS).toISOString().slice(0, 10);
/** The first day a read of the last N principal days covers: N calendar days ending today, whatever the clock changes in between. */
export function readCutoff(sinceDays: number, now = Date.now(), tz?: string): string {
  return shiftDayKey(dayKey(now, tz)!, -(sinceDays - 1));
}

/** The recorded turns of the last N principal days, oldest first. */
export function readTurns(sinceDays: number, now = Date.now()): RouteTurn[] {
  const cutoff = readCutoff(sinceDays, now);
  return [...rowsSince(now - (sinceDays + 2) * DAY_MS).values()].filter((t) => t.day >= cutoff).sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Impossible states a row must never be written in. */
function assertRouteTurn(t: RouteTurn): void {
  invariant(Number.isFinite(Date.parse(t.ts)) && t.day === dayKey(t.ts), "a route turn's day is its start's day in the principal's timezone");
  invariant(typeof t.session === "string" && t.session.length > 0 && t.session.length <= 128, "a route turn names its session");
  invariant(Number.isInteger(t.idx) && t.idx >= 1, "a route turn's index counts from 1");
  invariant(t.depth === depthOf(t.idx), "a route turn's depth follows its index");
  invariant(FAMILIES.includes(t.main), "a route turn's main model is a family name");
  invariant(CARD_FORMAT.test(t.card), "a route turn's card is 8 hex digits");
  invariant(REACTIONS.includes(t.reaction), "a route turn's reaction is a known label");
  invariant(t.detector.length > 0, "a route turn names its detector version");
  invariant(new Set(t.touched.map((m) => m.model)).size === t.touched.length, "a model is touched once per turn");
  for (const m of t.touched) {
    invariant(FAMILIES.includes(m.model) && LABS.includes(m.lab) && ORIGINS.includes(m.origin), "a touched model has a family, a lab and an origin");
    invariant(m.model !== t.main || m.origin === "judge", "only a judge-moved turn lists its own main model as touched");
    invariant(m.origin !== "mode" || isSecondLab(m.lab), "only a second lab is sent by a router mode");
  }
  invariant(t.judge === undefined || t.judge === null || isJudge(t.judge), "a route turn's judge score is a number from 0 to 1 with its hard flag");
  invariant(t.edits === undefined || (Number.isInteger(t.edits) && t.edits >= 0), "a route turn's edit count is a whole number from 0");
  invariant(!("prompt" in t) && !("reactionText" in t), "a route turn carries no prompt or answer text");
}

// ── The plugin's hook log: which turns the judge moved to Fable ──────────────────────────────────

/** What the hook log says about the turns of each session in a window. */
export interface HookLog {
  /** True when a row of the plugin's own turns, armed, falls in [startMs, endMs) for the session. */
  covered(session: string, startMs: number, endMs: number): boolean;
  /** True when a fable-turn row, the judge's move of a turn onto Fable, falls in [startMs, endMs). */
  swapped(session: string, startMs: number, endMs: number): boolean;
}
const HOOK_LOG_REL = ["MEMORY", "OBSERVABILITY", "function-hook-events.jsonl"];
/** The log is read from its end in blocks this large. */
const HOOK_BLOCK = 4 * 1024 * 1024;
/** A block whose oldest row is this far before the window ends the read: rows are appended in time order, give or take a little. */
const HOOK_MARGIN_MS = 3_600_000;
const HOOK_ROW = /^\{"ts":"([^"]+)","event":"(turn\.start|fable-turn)","session_id":"([^"]+)"/;
const HOOK_TS = /^\{"ts":"([^"]+)"/;

/**
 * Reads a time-ordered JSONL log from its end a block at a time, handing each line to `each`, and stops at the first
 * block older than the window. Rows are appended in time order, give or take a little. False when the log cannot be opened.
 */
function readBackwards(path: string, sinceMs: number, each: (line: string) => void): boolean {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return false; }
  try {
    let end = fstatSync(fd).size;
    let carry: Buffer = Buffer.alloc(0);
    while (end > 0) {
      const len = Math.min(HOOK_BLOCK, end);
      const buf = Buffer.alloc(len);
      for (let got = 0; got < len;) {
        const n = readSync(fd, buf, got, len - got, end - len + got);
        if (n <= 0) break;
        got += n;
      }
      end -= len;
      const whole = Buffer.concat([buf, carry]);
      // The first line of a block may have started in the block before it, so it waits for that block.
      const cut = end > 0 ? whole.indexOf(10) : -1;
      carry = end > 0 ? (cut >= 0 ? whole.subarray(0, cut) : whole) : Buffer.alloc(0);
      const body = end > 0 ? (cut >= 0 ? whole.subarray(cut + 1) : Buffer.alloc(0)) : whole;
      let oldest = Infinity;
      for (const line of body.toString("utf8").split("\n")) {
        const stamp = line.match(HOOK_TS)?.[1];
        if (stamp) oldest = Math.min(oldest, Date.parse(stamp));
        each(line);
      }
      if (oldest < sinceMs - HOOK_MARGIN_MS) break;
    }
  } finally { closeSync(fd); }
  return true;
}

/** The turn starts and Fable moves the plugin logged since a time. A missing or unreadable log is null. */
export function readHookLog(path: string, sinceMs: number): HookLog | null {
  const starts = new Map<string, number[]>();
  const swaps = new Map<string, number[]>();
  const note = (m: Map<string, number[]>, session: string, ms: number): void => { const a = m.get(session); if (a) a.push(ms); else m.set(session, [ms]); };
  const ok = readBackwards(path, sinceMs, (line) => {
    if (!line.includes('"event":"turn.start"') && !line.includes('"event":"fable-turn"')) return;
    const m = line.match(HOOK_ROW);
    if (!m) return;
    const ms = Date.parse(m[1]!);
    if (!Number.isFinite(ms) || ms < sinceMs - HOOK_MARGIN_MS) return;
    if (m[2] === "fable-turn") { note(swaps, m[3]!, ms); note(starts, m[3]!, ms); }
    else if (line.includes('"armed":true')) note(starts, m[3]!, ms);
  });
  if (!ok) return null;
  const within = (m: Map<string, number[]>, session: string, a: number, b: number): boolean => (m.get(session) ?? []).some((ms) => ms >= a && ms < b);
  return { covered: (s, a, b) => within(starts, s, a, b), swapped: (s, a, b) => within(swaps, s, a, b) };
}

// ── The Assay log: the Fable judge's score for each prompt (R399) ───────────────────────────────

const JUDGE_LOG_REL = ["MEMORY", "OBSERVABILITY", "assay.jsonl"];
/** The judge runs as a prompt is submitted, so its row lands just after the turn starts; one this far out belongs to no turn. */
const JUDGE_MATCH_MS = 30_000;
const JUDGE_EARLY_MS = 5_000;
export interface JudgeLog { at(session: string, startMs: number, endMs: number): { score: number; hard: boolean } | null }

/** The Fable judge's scores since a time, from the end of the Assay log. A score at or above the threshold is hard. Null when the log cannot be opened. */
export function readJudgeLog(path: string, sinceMs: number, threshold: number): JudgeLog | null {
  const by = new Map<string, { ms: number; score: number }[]>();
  const ok = readBackwards(path, sinceMs, (line) => {
    if (!line.includes('"caller":"fable-route"')) return;
    let r: { ts?: unknown; session?: unknown; answers?: { earns_fable?: { noul?: unknown } } } | null;
    try { r = JSON.parse(line); } catch { return; }
    const score = r?.answers?.earns_fable?.noul;
    const ms = typeof r?.ts === "string" ? Date.parse(r.ts) : NaN;
    if (typeof r?.session !== "string" || typeof score !== "number" || !(score >= 0 && score <= 1) || !Number.isFinite(ms) || ms < sinceMs - HOOK_MARGIN_MS) return;
    const list = by.get(r.session);
    if (list) list.push({ ms, score }); else by.set(r.session, [{ ms, score }]);
  });
  if (!ok) return null;
  return {
    at: (session, startMs, endMs) => {
      const hi = Math.min(endMs, startMs + JUDGE_MATCH_MS);
      let best: { ms: number; score: number } | null = null;
      for (const j of by.get(session) ?? []) {
        if (j.ms < startMs - JUDGE_EARLY_MS || j.ms >= hi) continue;
        if (!best || Math.abs(j.ms - startMs) < Math.abs(best.ms - startMs)) best = j;
      }
      return best ? { score: Math.round(best.score * 10_000) / 10_000, hard: best.score >= threshold } : null;
    },
  };
}

/** The spans each router mode was on, from its flips: an on opens a span, an off or another mode's on closes it, and one still open runs to now. */
export function modeWindows(fl: Flip[], now: number): { from: number; to: number; mode: string }[] {
  const out: { from: number; to: number; mode: string }[] = [];
  let open: { from: number; mode: string } | null = null;
  for (const f of [...fl].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const ms = Date.parse(f.ts);
    if (!Number.isFinite(ms)) continue;
    if (f.on) {
      if (open && open.mode === f.mode) continue;
      if (open) out.push({ from: open.from, to: ms, mode: open.mode });
      open = { from: ms, mode: f.mode };
    } else if (open) { out.push({ from: open.from, to: ms, mode: open.mode }); open = null; }
  }
  if (open) out.push({ from: open.from, to: now, mode: open.mode });
  return out;
}
/** How far before a roll's window its mode flips are read, so a mode turned on earlier still counts. */
const MODE_LOOKBACK_MS = 30 * DAY_MS;

// ── roll ─────────────────────────────────────────────────────────────────────────────────────────

export interface RollOptions {
  days?: number;
  now?: number;
  projectsDir?: string;
  card?: (ms: number) => string;
  verdict?: (session: string) => Verdict | null;
  runs?: WorkerRunFact[];
  emit?: (e: EventInput) => unknown;
  /** The plugin's hook log; its fable-turn rows say which turns the judge moved to Fable. Default LIFEOS/MEMORY/OBSERVABILITY/function-hook-events.jsonl. */
  hookLog?: string;
  /** The Assay log the Fable judge's scores are read from. Default LIFEOS/MEMORY/OBSERVABILITY/assay.jsonl. */
  assayLog?: string;
  /** The score a turn must reach to be hard; the registry's earns_fable threshold by default. */
  judgeThreshold?: number;
  /** Router mode flips; read from Replay by default. */
  flips?: Flip[];
  /** Also write a new row for a turn whose stored row differs from what the transcript says now; readers take the latest. For correcting a defect, never nightly. */
  revise?: boolean;
  /** Count what would be written and write nothing, not even the run's event. */
  dry?: boolean;
  /** Called with each row that is written (or would be, when dry). */
  onRow?: (row: RouteTurn) => void;
}
export interface RollResult { days: number; since: string; sessions: number; turns: number; written: number; revised: number; existing: number; deferred: number; refused: number; ms: number }

function readVerdict(session: string): Verdict | null {
  try { return JSON.parse(readFileSync(verdictPath(session), "utf8")) as Verdict; } catch { return null; }
}

/** Write one row per turn started inside the window that has none yet. Reads only transcripts changed inside the window. */
export function roll(opts: RollOptions = {}): RollResult {
  const t0 = Date.now();
  const now = opts.now ?? t0;
  const days = opts.days ?? 2;
  invariant(Number.isFinite(days) && days > 0 && days <= 400, "the roll window is a positive number of days");
  const sinceMs = now - days * DAY_MS;
  const hook = readHookLog(opts.hookLog ?? lifeosPath(...HOOK_LOG_REL), sinceMs);
  const judged = hook ? (session: string, a: number, b: number): boolean | null => (hook.covered(session, a, b) ? hook.swapped(session, a, b) : null) : undefined;
  const judges = readJudgeLog(opts.assayLog ?? lifeosPath(...JUDGE_LOG_REL), sinceMs, opts.judgeThreshold ?? fableThreshold());
  const windows = modeWindows(opts.flips ?? modeFlips(sinceMs - MODE_LOOKBACK_MS), now);
  const ctx: RouteContext = {
    card: opts.card ?? gitCard(userRepo(), CARD_FILE), verdict: opts.verdict ?? readVerdict, judged, detector: detectorVersion(),
    judgeAt: judges ? (session, a, b) => judges.at(session, a, b) : undefined,
    modeAt: (ms) => windows.find((w) => ms >= w.from && ms < w.to)?.mode ?? null,
  };
  const known = rowsSince(sinceMs - DAY_MS);
  const src: Sources = { projectsDir: opts.projectsDir ?? join(getClaudeDir(), "projects"), runs: opts.runs ?? readWorkerRuns(sinceMs) };
  const res: RollResult = { days, since: new Date(sinceMs).toISOString(), sessions: 0, turns: 0, written: 0, revised: 0, existing: 0, deferred: 0, refused: 0, ms: 0 };
  for (const meta of listSessions(src.projectsDir)) {
    if (meta.mtime < sinceMs) continue;
    const read = readSession(meta, src);
    if (!read) continue;
    res.sessions++;
    const rows = routeTurns(read, ctx);
    for (const row of rows) {
      if (Date.parse(row.ts) < sinceMs) continue;
      res.turns++;
      const key = turnKey(row.session, row.ts);
      const stored = known.get(key);
      // A stored row with no reaction is revised once the next prompt has shown one; any other difference only on request.
      const reactionKnown = !!stored && stored.reaction === "none" && row.reaction !== "none";
      const revision = !!stored && (reactionKnown || (!!opts.revise && JSON.stringify(stored) !== JSON.stringify(row)));
      if (stored && !revision) { res.existing++; continue; }
      // The last turn of a session has no reaction until the principal types again; it waits until the session is quiet.
      const last = row.idx === read.turns.length;
      if (last && now - Math.max(read.mtime, read.turns[row.idx - 1]!.endMs || 0) < QUIET_MS) { res.deferred++; continue; }
      assertRouteTurn(row);
      opts.onRow?.(row);
      if (opts.dry) { if (revision) res.revised++; else res.written++; continue; }
      const r = append({
        writer: WRITER, stream: STREAM, class: "system", kind: row.substantive ? "substantive" : "turn",
        session: row.session, ref: row.session + ":" + Date.parse(row.ts), ts: row.ts, data: row,
      });
      if (r.ok) { if (revision) res.revised++; else res.written++; known.set(key, row); } else res.refused++;
    }
  }
  res.ms = Date.now() - t0;
  if (opts.dry) return res;
  const emit = opts.emit ?? ((e: EventInput) => writeEvent(e));
  emit({
    id: randomUUID(), source: "route-ledger", ts: new Date(now).toISOString(), kind: "ai", severity: res.refused ? "medium" : "info",
    title: "Route ledger roll", ref: "LIFEOS/ROUTER/RouteLedger.ts", url: null, privacy_class: "personal",
    summary: "wrote " + res.written + " of " + res.turns + " turns over " + days + " days, " + res.revised + " revised, " + res.existing + " already recorded, " + res.deferred + " held for a reaction, " + res.refused + " refused",
    dedup_key: "route-ledger:" + new Date(now).toISOString(),
    meta: { days, sessions: res.sessions, turns: res.turns, written: res.written, revised: res.revised, existing: res.existing, deferred: res.deferred, refused: res.refused, ms: res.ms },
  });
  return res;
}

// ── daily ────────────────────────────────────────────────────────────────────────────────────────

/** A lab other than Anthropic's whose name is known; a model nothing recognises is no second lab. */
const isSecondLab = (lab: Lab): boolean => lab !== "anthropic" && lab !== "unknown";

/** The second minds the hard-work counts look for: Neon and Carbon, the lanes the principal asked about (R401). */
const GOOGLE_REASONING = new Set(["Neon", "Carbon"]);

/** The builders on the § Routing card: a build handed to one of them is a build handed down (R406). */
const BUILDERS = new Set(["Sonnet", "Sol", "Haiku", "Astra"]);
/** A substantive turn with this many file changes of the main model's own is build work (R406). */
export const BUILD_EDITS = 3;

/** One object per recorded day, oldest first. A day with no rows is absent. Pure. */
export function daily(turns: RouteTurn[]): RouteDay[] {
  const days = new Map<string, RouteDay>();
  for (const t of [...turns].sort((a, b) => a.ts.localeCompare(b.ts))) {
    let d = days.get(t.day);
    if (!d) {
      d = { day: t.day, turns: 0, substantive: 0, soloSubstantive: 0, chosenSecondLab: 0, forcedSecondLab: 0, chosenAny: 0, models: {}, judged: 0, hard: 0, hardGoogle: 0, hardGoogleChosen: 0, fable: 0, fableGoogle: 0, editsMeasured: 0, build: 0, buildKept: 0, labeled: 0, corrected: 0, frustrated: 0, praised: 0, cards: [], worked: [] };
      days.set(t.day, d);
    }
    d.turns++;
    creditWorked(d.worked, t);
    if (t.reaction !== "none") d.labeled++;
    if (t.reaction === "corrected") d.corrected++;
    if (t.reaction === "frustrated") d.frustrated++;
    if (t.reaction === "praised") d.praised++;
    if (!d.cards.includes(t.card)) d.cards.push(t.card);
    for (const m of t.touched) {
      const row = (d.models[m.model] ??= { chosen: 0, forced: 0, named: 0, mandated: 0, judge: 0, mode: 0 });
      if (m.origin === "chosen") row.chosen++; else { row.forced++; row[m.origin]++; }
    }
    const google = t.touched.filter((m) => GOOGLE_REASONING.has(m.model));
    if (t.judge) {
      d.judged++;
      if (t.judge.hard) {
        d.hard++;
        if (google.length) d.hardGoogle++;
        if (google.some((m) => m.origin === "chosen")) d.hardGoogleChosen++;
      }
    }
    if (t.main === "Fable" || t.touched.some((m) => m.model === "Fable")) {
      d.fable++;
      if (t.touched.some((m) => m.model === "Neon" || m.model === "Carbon")) d.fableGoogle++;
    }
    if (!t.substantive) continue;
    d.substantive++;
    if (!t.touched.length) d.soloSubstantive++;
    const chosenSecond = t.touched.some((m) => isSecondLab(m.lab) && m.origin === "chosen");
    if (chosenSecond) d.chosenSecondLab++;
    else if (t.touched.some((m) => isSecondLab(m.lab))) d.forcedSecondLab++;
    if (t.touched.some((m) => m.origin === "chosen")) d.chosenAny++;
    if (t.edits !== undefined) {
      d.editsMeasured++;
      const handed = t.touched.some((m) => BUILDERS.has(m.model) && m.origin === "chosen");
      if (handed || t.edits >= BUILD_EDITS) d.build++;
      if (!handed && t.edits >= BUILD_EDITS) d.buildKept++;
    }
  }
  for (const d of days.values()) sortWorked(d.worked);
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** Credits one turn to a worked list: every model that worked in it once, the main model also as main. */
function creditWorked(worked: WorkedModel[], t: RouteTurn): void {
  const credited = new Set<WorkedModel>();
  const credit = (model: string, lab: Lab, main: boolean): void => {
    let w = worked.find((x) => x.model === model && x.lab === lab);
    if (!w) { w = { model, lab, turns: 0, main: 0 }; worked.push(w); }
    if (!credited.has(w)) { credited.add(w); w.turns++; }
    if (main) w.main++;
  };
  credit(t.main, LAB[t.main] ?? "unknown", true);
  for (const m of t.touched) credit(m.model, m.lab, false);
}
const principalZone = (): string => principalTimezone();
const sortWorked = (worked: WorkedModel[]): void => {
  const order = (w: WorkedModel): number => { const i = FAMILIES.indexOf(w.model); return i < 0 ? FAMILIES.length : i; };
  worked.sort((a, b) => order(a) - order(b) || a.lab.localeCompare(b.lab));
};

/** How finely a share chart buckets turns: by the principal's hour, day, or week (weeks start on Monday). */
export type BucketUnit = "hour" | "day" | "week";
/** One bucket of turns: its key ("2026-11-30T14" for an hour, "2026-11-30" for a day, the Monday for a week), its turn count, and who worked. */
export interface RouteBucket { slot: string; turns: number; worked: WorkedModel[] }

/** Bucket a turn by its timestamp in the configured local zone. */
export function bucketOf(t: Pick<RouteTurn, "ts" | "day">, unit: BucketUnit, tz?: string): string {
  if (unit === "day") return t.day;
  if (unit === "week") { const dow = new Date(t.day + "T00:00:00Z").getUTCDay(); return shiftDayKey(t.day, -((dow + 6) % 7)); }
  const hour = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz ?? principalZone() }).format(new Date(t.ts));
  return t.day + "T" + hour.padStart(2, "0");
}

/** Who worked in each bucket, oldest first; a bucket with no turn is absent. Pure but for the clock-free zone read. R388. */
export function buckets(turns: RouteTurn[], unit: BucketUnit, tz?: string): RouteBucket[] {
  const out = new Map<string, RouteBucket>();
  for (const t of turns) {
    const slot = bucketOf(t, unit, tz);
    let b = out.get(slot);
    if (!b) { b = { slot, turns: 0, worked: [] }; out.set(slot, b); }
    b.turns++;
    creditWorked(b.worked, t);
  }
  for (const b of out.values()) sortWorked(b.worked);
  return [...out.values()].sort((a, b) => a.slot.localeCompare(b.slot));
}

// ── markers ──────────────────────────────────────────────────────────────────────────────────────

/** Registry blocks that make up the ladder: which model carries which level of work. */
const LADDER_BLOCKS = ["WORK_LADDER", "EFFORT_MODEL", "ANTHROPIC_API_LANE", "OPENAI_LANE_EFFORT", "INTELLIGENCE_AGENT", "CURRENT", "STRONGEST"];
/** CROSS_VENDOR entries that are agent lanes; the media, voice and search pins in the same object are not routing. */
const LANE_KEYS = new Set([
  "astra", "argon", "carbon", "neon", "sol", "luna", "terra", "grok", "local", "gemini", "codexResearcher", "codexResearcherFast", "geminiResearcher", "pentest", "pentestLow",
  "openaiLow", "openaiMedium", "openaiHigh", "openaiMax", "openaiJudge",
]);

/** Characters after which a slash starts a regular expression, not a division. */
const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

/** Source text with its comments removed and its whitespace collapsed. A // or a quote inside a string or a regular expression is text, not a comment. */
export function stripComments(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i]!, n = s[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < s.length && s[j] !== c && (c === "`" || s[j] !== "\n")) j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && n === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      out += " ";
    } else if (c === "/" && n === "*") {
      const e = s.indexOf("*/", i + 2);
      i = e < 0 ? s.length : e + 2;
      out += " ";
    } else if (c === "/" && (out.trimEnd() === "" || REGEX_AFTER.has(out.trimEnd().slice(-1)))) {
      let j = i + 1, inClass = false;
      while (j < s.length && s[j] !== "\n" && (inClass || s[j] !== "/")) {
        if (s[j] === "\\") j++;
        else if (s[j] === "[") inClass = true;
        else if (s[j] === "]") inClass = false;
        j++;
      }
      out += s.slice(i, j + 1);
      i = j + 1;
    } else { out += c; i++; }
  }
  return out.replace(/\s+/g, " ").trim();
}

function exportBlock(src: string, name: string): string {
  const at = src.search(new RegExp("export const " + name + "\\b"));
  if (at < 0) return "";
  const rest = src.slice(at + 1);
  const next = rest.search(/\nexport /);
  return src.slice(at, next < 0 ? src.length : at + 1 + next);
}

/** What the registry says about the ladder and the lanes, with comments and everything else left out. Pure. */
export function registrySignature(src: string): string {
  const parts = LADDER_BLOCKS.map((b) => b + "=" + stripComments(exportBlock(src, b)));
  const lanes = exportBlock(src, "CROSS_VENDOR").split("\n")
    .map((l) => l.match(/^\s*([A-Za-z0-9_]+):\s*(["'])(.*?)\2/))
    .filter((m): m is RegExpMatchArray => !!m && LANE_KEYS.has(m[1]!))
    .map((m) => m[1] + "=" + m[3]).sort();
  return parts.concat(lanes).join("\n");
}

export interface MarkerSources {
  now: number;
  claudeRepo: string;
  userRepo: string | null;
  /** Paths whose commits count toward churn when they are not markers. */
  doctrine: { claude: string[]; user: string[] };
}
const DOCTRINE = { claude: ["LIFEOS/CONSTITUTION.md", "LIFEOS/ALGORITHM", "LIFEOS/LIFEOS_SYSTEM_PROMPT.md", "hooks"], user: ["CONFIG/PREFERENCES.md", "CONFIG/OPERATIONAL_PREFERENCES.md"] };
const REGISTRY_FILE = "LIFEOS/TOOLS/models.ts";
const JUDGE_FILE = "LIFEOS/ROUTER/FableRoute.ts";

/** Everything a caller may set; a field left out comes from the defaults, which read this install's own repos and clock. */
export type MarkerOptions = Partial<MarkerSources> & {
  /** The router-mode flips to mark (R395): the install's own record by default, none for a caller's own repos. */
  flips?: Flip[];
  /** Where the result is kept between calls. Left out, the default repos keep it under LIFEOS/MEMORY/STATE/route-ledger/ and any other repos keep nothing; null keeps nothing. */
  cacheDir?: string | null;
};

function defaultMarkerSources(): MarkerSources {
  let user: string | null = null;
  try { user = userRepo(); } catch { /* an install with no USER repo has no card to mark */ }
  // A USER repo with no commit yet has no card to mark either; git log and rev-parse would fail on it (R389 sweep).
  if (user) { try { git(user, ["rev-parse", "--verify", "HEAD"]); } catch { user = null; } }
  return { now: Date.now(), claudeRepo: repoRoot(), userRepo: user, doctrine: DOCTRINE };
}

interface Commit { sha: string; ms: number; subject: string }
/** The commits that touched the paths since a time, oldest first, in the order git walks the history. */
function commitsTouching(repo: string, sinceMs: number, paths: string[]): Commit[] {
  const out = git(repo, ["log", "--since=@" + Math.floor(sinceMs / 1000), "--format=%H%x1f%ct%x1f%s", "--", ...paths]);
  return out.split("\n").filter(Boolean).map((l) => { const [sha, ct, ...s] = l.split("\x1f"); return { sha: sha!, ms: Number(ct) * 1000, subject: s.join("\x1f") }; })
    .reverse();
}

/**
 * Commits, oldest first, whose content as `view` reads it differs from the commit before. A commit's own text is the
 * next one's before, so the file is shown once for each commit and once more for the parent of the first. A root
 * commit counts as a change.
 */
function changed(repo: string, commits: Commit[], file: string, view: (text: string) => string): Commit[] {
  const out: Commit[] = [];
  let previous: string | null | undefined;
  for (const c of commits) {
    const now = gitShow(repo, c.sha, file);
    const before = previous === undefined ? gitShow(repo, c.sha + "^", file) : previous;
    if (view(now ?? "") !== view(before ?? "")) out.push(c);
    previous = now;
  }
  return out;
}

const MAX_LABEL = 80;
const FILE_EXT = "md|ts|tsx|js|mjs|json|jsonl|html|sh|txt|ya?ml|toml|lock";
const [LDQ, RDQ, LSQ, RSQ] = [0x201c, 0x201d, 0x2018, 0x2019].map((c) => String.fromCodePoint(c));
const CURLY_QUOTED = new RegExp(LDQ + "[^" + RDQ + "]*" + RDQ + "|" + LSQ + "[^" + RSQ + "]*" + RSQ, "g");

/**
 * A commit subject as the page may show it: no file path, backtick or quoted text, at most 80 characters. A subject
 * is a developer's note, so the parts that point at files or repeat someone's words are cut, not rewritten.
 */
export function cleanLabel(subject: string): string {
  const cleaned = subject
    .replace(/`[^`]*`/g, " ")
    .replace(/"[^"]*"/g, " ")
    .replace(CURLY_QUOTED, " ")
    .replace(/(^|[\s(\[])'[^']*'(?=$|[\s.,;:)\]!?])/g, "$1 ")
    .replace(/[\w.~@+-]*(?:\/[\w.@+-]*)+/g, " ")
    .replace(new RegExp("\\b[\\w.-]+\\.(?:" + FILE_EXT + ")\\b", "gi"), " ")
    .replace(/[`"]/g, "")
    .replace(/\(\s*\)/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([,;:.)])/g, "$1")
    .trim();
  return clipLabel(cleaned);
}

/** A label no longer than MAX_LABEL: one that runs over is cut at the last whole word and ends in an ellipsis, never mid-word. */
export function clipLabel(label: string): string {
  if (label.length <= MAX_LABEL) return label;
  const cut = label.slice(0, MAX_LABEL - 1);
  const space = cut.lastIndexOf(" ");
  return (space > MAX_LABEL / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:(\[]+$/, "") + "…";
}

const KIND_LABEL: Record<RouteMarker["kind"], string> = { card: "Routing card changed", registry: "Model lineup changed", judge: "Fable judge changed", mode: "Router mode changed" };
/** A marker's label: the cleaned subject of its last commit; a registry marker reads "Model lineup changed" first. */
function markerLabel(kind: RouteMarker["kind"], subject: string): string {
  const cleaned = cleanLabel(subject);
  const label = kind === "registry" ? KIND_LABEL.registry + (cleaned ? ": " + cleaned : "") : cleaned || KIND_LABEL[kind];
  return clipLabel(label);
}

/** Commits less than MERGE_MS apart (each from the one before) are one marker, dated and labelled by the last of them. */
function merge(kind: RouteMarker["kind"], commits: Commit[]): RouteMarker[] {
  const out: RouteMarker[] = [];
  let group: Commit[] = [];
  const flush = (): void => {
    if (!group.length) return;
    const last = group[group.length - 1]!;
    const ts = new Date(last.ms).toISOString();
    out.push({ ts, day: dayKey(ts)!, kind, label: markerLabel(kind, last.subject), commits: group.length });
    group = [];
  };
  for (const c of commits) {
    if (group.length && c.ms - group[group.length - 1]!.ms > MERGE_MS) flush();
    group.push(c);
  }
  flush();
  return out;
}

/** Markers and per-day churn over a window, before the days outside the caller's window are cut. */
interface MarkerSet { markers: RouteMarker[]; churn: Record<string, number> }

function computeMarkers(src: MarkerSources, sinceMs: number): MarkerSet {
  const marked = new Set<string>();
  const found: RouteMarker[] = [];
  const take = (kind: RouteMarker["kind"], commits: Commit[]): void => { commits.forEach((c) => marked.add(c.sha)); found.push(...merge(kind, commits)); };
  if (src.userRepo) take("card", changed(src.userRepo, commitsTouching(src.userRepo, sinceMs, [CARD_FILE]), CARD_FILE, routingSection));
  take("registry", changed(src.claudeRepo, commitsTouching(src.claudeRepo, sinceMs, [REGISTRY_FILE]), REGISTRY_FILE, registrySignature));
  take("judge", changed(src.claudeRepo, commitsTouching(src.claudeRepo, sinceMs, [JUDGE_FILE]), JUDGE_FILE, stripComments));
  const churn: Record<string, number> = {};
  const doctrine: Array<[string, string[]]> = [[src.claudeRepo, src.doctrine.claude]];
  if (src.userRepo) doctrine.push([src.userRepo, src.doctrine.user]);
  for (const [repo, paths] of doctrine) {
    for (const c of commitsTouching(repo, sinceMs, paths)) {
      if (marked.has(c.sha)) continue;
      const day = dayKey(c.ms)!;
      churn[day] = (churn[day] ?? 0) + 1;
    }
  }
  return { markers: found.sort((a, b) => a.ts.localeCompare(b.ts)), churn };
}

const cutTo = (set: MarkerSet, cutoff: string): MarkerSet => ({
  markers: set.markers.filter((m) => m.day >= cutoff),
  churn: Object.fromEntries(Object.entries(set.churn).filter(([day]) => day >= cutoff)),
});

// The result is kept in a plain JSON file named for both repos' HEADs and the span, so a call with nothing new runs no git show.
const MARKER_KINDS: readonly string[] = ["card", "registry", "judge", "mode"];
const MARKER_CACHE_VERSION = 1;
interface MarkerCache { v: number; key: string; sinceMs: number; set: MarkerSet }
const cacheName = (claudeHead: string, userHead: string, span: number): string => "markers-" + claudeHead.slice(0, 12) + "-" + userHead.slice(0, 12) + "-" + span + ".json";

function head1(repo: string): string { return git(repo, ["rev-parse", "HEAD"]).trim(); }

function isMarkerSet(d: unknown): d is MarkerSet {
  const s = d as MarkerSet | null;
  return !!s && Array.isArray(s.markers) && !!s.churn && typeof s.churn === "object"
    && s.markers.every((m) => !!m && typeof m.ts === "string" && DAY_FORMAT.test(m.day) && MARKER_KINDS.includes(m.kind) && typeof m.label === "string" && m.label.length <= MAX_LABEL && Number.isInteger(m.commits) && m.commits >= 1)
    && Object.entries(s.churn).every(([day, n]) => DAY_FORMAT.test(day) && Number.isInteger(n) && n >= 1);
}

function readMarkerCache(path: string, key: string, sinceMs: number): MarkerSet | null {
  let c: MarkerCache;
  try { c = JSON.parse(readFileSync(path, "utf8")) as MarkerCache; } catch { return null; }
  if (!c || c.v !== MARKER_CACHE_VERSION || c.key !== key || typeof c.sinceMs !== "number" || c.sinceMs > sinceMs || !isMarkerSet(c.set)) return null;
  return c.set;
}

function writeMarkerCache(dir: string, name: string, key: string, sinceMs: number, set: MarkerSet): void {
  invariant(/^markers-[0-9a-f]{1,12}-[0-9a-f]{1,12}-\d+\.json$/.test(name), "a marker cache file is named for two HEADs and a span");
  invariant(Number.isFinite(sinceMs) && key.length > 0 && isMarkerSet(set), "a marker cache holds a window start, a key and a well-formed result");
  invariant(set.markers.every((m) => m.day === dayKey(m.ts)), "every cached marker's day is its time's day");
  mkdirSync(dir, { recursive: true });
  const body: MarkerCache = { v: MARKER_CACHE_VERSION, key, sinceMs, set };
  const tmp = join(dir, name + "." + process.pid + ".tmp");
  writeFileSync(tmp, JSON.stringify(body));
  renameSync(tmp, join(dir, name));
}

/**
 * Routing markers and per-day doctrine churn, computed from git over the last N principal days. Any field of opts
 * left out is the default, so markers(7) and markers(7, { now }) both work.
 */
export function markers(sinceDays: number, opts: MarkerOptions = {}): MarkerSet {
  const own = opts.claudeRepo !== undefined;
  const defaults = own ? null : defaultMarkerSources();
  const src: MarkerSources = {
    now: opts.now ?? defaults?.now ?? Date.now(),
    claudeRepo: opts.claudeRepo ?? defaults!.claudeRepo,
    userRepo: opts.userRepo !== undefined ? opts.userRepo : defaults ? defaults.userRepo : null,
    doctrine: opts.doctrine ?? DOCTRINE,
  };
  const cutoff = dayKey(src.now - (sinceDays - 1) * DAY_MS)!;
  const sinceMs = src.now - (sinceDays + 1) * DAY_MS;
  // Mode flips come from the record, never from git, so they join after the git markers and are never kept in the file.
  const flipList = opts.flips ?? (own ? [] : liveFlips(sinceMs));
  const withFlips = (set: MarkerSet): MarkerSet => flipList.length === 0 ? set
    : { markers: [...set.markers, ...modeMarkers(flipList)].sort((a, b) => a.ts.localeCompare(b.ts)), churn: set.churn };
  // Only the install's own repos keep a file unless the caller names a directory.
  const dir = opts.cacheDir === undefined ? (own ? null : lifeosPath("MEMORY", "STATE", "route-ledger")) : opts.cacheDir;
  if (!dir) return cutTo(withFlips(computeMarkers(src, sinceMs)), cutoff);
  const claudeHead = head1(src.claudeRepo), userHead = src.userRepo ? head1(src.userRepo) : "none";
  const name = cacheName(claudeHead, userHead, sinceDays);
  const key = [claudeHead, userHead, sinceDays, JSON.stringify(src.doctrine)].join("|");
  const kept = readMarkerCache(join(dir, name), key, sinceMs);
  if (kept) return cutTo(withFlips(kept), cutoff);
  const set = computeMarkers(src, sinceMs);
  try { writeMarkerCache(dir, name, key, sinceMs, set); } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    console.error("route ledger: marker cache not kept: " + (e as Error).message);
  }
  return cutTo(withFlips(set), cutoff);
}

/** One marker per router-mode flip (R395): "<Label> mode on: <reason>" or "<Label> mode off". */
export function modeMarkers(flipList: Flip[]): RouteMarker[] {
  return flipList.filter((f) => !!dayKey(f.ts)).map((f) => ({
    ts: f.ts, day: dayKey(f.ts)!, kind: "mode" as const, commits: 1,
    label: clipLabel(f.label + " mode " + (f.on ? "on" : "off") + (f.on && f.reason ? ": " + f.reason.replace(/\s+/g, " ").trim() : "")),
  }));
}

/** The recorded flips, or none when the record cannot be read: a marker read never fails over a mode. */
function liveFlips(sinceMs: number): Flip[] {
  try { return modeFlips(sinceMs); } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    return [];
  }
}

/** The router mode in force, for the /router page: its name, label, since when, the reason given and why the mode exists. Null with none on. */
export interface RouterModeView { name: string; label: string; since: string; reason: string; why: string }
export function routerMode(): RouterModeView | null {
  const m = activeMode();
  return m ? { name: m.mode, label: m.label, since: m.since, reason: m.reason, why: m.why } : null;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────────

function daysArg(v: string | undefined, fallback: number): number {
  const n = v === undefined ? fallback : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 400) { console.error("--days must be a whole number from 1 to 400"); process.exit(2); }
  return n;
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { days: { type: "string" }, json: { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false }, revise: { type: "boolean", default: false } } });
  const cmd = positionals[0];
  if (cmd === "roll") {
    const r = roll({ days: daysArg(values.days, 2), dry: values["dry-run"], revise: values.revise });
    console.log(JSON.stringify(r));
    if (r.refused) process.exit(1);
  } else if (cmd === "daily") {
    const rows = daily(readTurns(daysArg(values.days, 7)));
    if (values.json) console.log(JSON.stringify(rows));
    else for (const d of rows) console.log(d.day + "  turns " + d.turns + "  substantive " + d.substantive + "  solo " + d.soloSubstantive + "  chosen-second-lab " + d.chosenSecondLab + "  forced-second-lab " + d.forcedSecondLab + "  build " + d.build + " kept " + d.buildKept + " of " + d.editsMeasured + " measured  labeled " + d.labeled + "  corrected " + d.corrected + "  frustrated " + d.frustrated + "  praised " + d.praised + "  cards " + d.cards.join(","));
  } else if (cmd === "markers") {
    const m = markers(daysArg(values.days, 7));
    if (values.json) console.log(JSON.stringify(m));
    else {
      for (const k of m.markers) console.log(k.ts + "  " + k.kind.padEnd(8) + " " + k.commits + " commit(s)  " + k.label);
      for (const [day, n] of Object.entries(m.churn).sort()) console.log(day + "  doctrine churn " + n);
    }
  } else if (cmd === "cards") {
    const v = cardVersions(daysArg(values.days, 7));
    if (values.json) console.log(JSON.stringify(v));
    else for (const c of v) console.log(c.ts + "  " + c.hash + "  " + c.text.split("\n").length + " lines  " + c.label);
  } else {
    console.error("usage: RouteLedger.ts roll [--days N] [--dry-run] [--revise] | daily --days N [--json] | markers --days N [--json] | cards --days N [--json]");
    process.exit(2);
  }
}
