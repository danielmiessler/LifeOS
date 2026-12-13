#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * ModelRetro.ts — which models did we like, looking back over real work.
 *
 * Every typed prompt opens a turn; the principal's NEXT typed prompt is the reaction to it. Each turn
 * is credited to the models that did its work: the main-loop model that answered it, and every Claude
 * subagent or codex rollout that started inside its window (never the whole session). The reaction is
 * labelled by the shared Errata detector (ERRATA/Signals.ts, zero inference): corrected, frustrated,
 * praised, or neutral. The last turn of a session has no reaction and is not judged. A turn-ledger
 * `corrected` outcome (TurnOutcomes) also counts as corrected.
 *
 * Read transcripts because their coverage can extend beyond the routing ledgers. Report a Wilson 95% interval
 * and withhold rates below the configured minimum sample size.
 *
 * Usage:
 *   bun LIFEOS/ROUTER/ModelRetro.ts [--days 30] [--min 20] [--json]
 *   bun LIFEOS/ROUTER/ModelRetro.ts --model sonnet-5-5 --samples 20      # the turns to open and look at
 *   flags: --projects <dir> --codex <dir> (tests), --no-codex
 *
 * Local only: reads transcripts and rollout logs on this machine, calls no model and no network.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { detectExplicitCorrection, frustrationRead, normalize, NEGATIVE_SIGNAL, POSITIVE_PHRASES, POSITIVE_PRAISE_WORDS } from "../ERRATA/Signals";
import { readAll } from "../TOOLS/TurnOutcomes";
import { rolloutRoots as codexRolloutRoots } from "../TOOLS/CodexUsage";
import { CROSS_VENDOR, WORK_LADDER } from "../TOOLS/models";
import { AGENT_MODEL_MOVES, hasMoved, modelOn } from "../TOOLS/lib/AgentModelMoves";
import { getClaudeDir } from "../TOOLS/Paths";
import { typedPrompt } from "../ERRATA/Exchanges";

export type Role = "main" | "subagent" | "codex";
export type Reaction = "corrected" | "frustrated" | "praised" | "neutral" | "none";

export interface Turn {
  session: string;
  project: string;
  startMs: number;
  /** The next typed prompt's time, or the session's last row for the final turn. */
  endMs: number;
  prompt: string;
  reaction: Reaction;
  reactionText: string;
  /** "role:model" → output tokens (codex: total tokens). */
  models: Record<string, number>;
  dispatches: Set<string>;
  /** File changes the main model made itself in the turn, scratch and temp paths left out (Router R406). */
  edits: number;
}

export interface ModelRow {
  role: Role;
  model: string;
  turns: number;
  judged: number;
  corrected: number;
  frustrated: number;
  praised: number;
  /** corrected + frustrated per 100 judged, with Wilson 95% bounds; null below the minimum. */
  unhappy: { rate: number; lo: number; hi: number } | null;
  praise: { rate: number; lo: number; hi: number } | null;
  tokens: number;
  first: string;
  last: string;
}

const SLOP_MS = 5 * 60_000;
const add = (o: Record<string, number>, k: string, v: number): void => { o[k] = (o[k] ?? 0) + v; };
const day = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : "?");

// ── Transcript and rollout readers (moved from the retired RouteAudit.ts, 2026-11-10) ─────────────

const MIN_TRANSCRIPT_BYTES = 2000;
/** A Bash hand-off to a codex worker lane; Terra and Luna stay so transcripts from before 2026-10-07 still count. */
const WORKER_DISPATCH = /\bWorker\.ts\s+(luna|terra|sol|astra|neon|carbon|argon)\b/i;
/** Agent types that ran their work in a codex child; Terra and Luna stay for the same reason. */
const CODEX_TYPES = new Set(["Astra", "Sol", "Terra", "Luna", "Pentest", "CodexResearcher", "Gemini", "Grok", "GeminiResearcher"]);

/** What a rollout's model reads when its file names none. */
const NO_MODEL = "?";
export interface Rollout { start: number; model: string; tokens: number }

/** Every session transcript under a projects dir, newest first; sidechain projects and stub files are skipped. */
export function listSessions(projectsDir: string): Array<{ id: string; file: string; dir: string; project: string; mtime: number }> {
  const out: Array<{ id: string; file: string; dir: string; project: string; mtime: number }> = [];
  if (!existsSync(projectsDir)) return out;
  for (const p of readdirSync(projectsDir)) {
    if (p.includes("-subagents-")) continue; // workflow/subagent sidechains are not sessions
    const pd = join(projectsDir, p);
    let st; try { st = statSync(pd); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of readdirSync(pd)) {
      if (!f.endsWith(".jsonl")) continue;
      const fp = join(pd, f);
      let fs; try { fs = statSync(fp); } catch { continue; }
      if (fs.size < MIN_TRANSCRIPT_BYTES) continue;
      out.push({ id: f.slice(0, -6), file: fp, dir: pd, project: p, mtime: fs.mtimeMs });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Where codex rollout logs live: the given dir, else every codex home CodexUsage knows, plus ROUTE_AUDIT_CODEX_HOMES/<home>/sessions (tests). */
export function rolloutRoots(codexDir: string | undefined): string[] {
  const roots = codexDir ? [codexDir] : codexRolloutRoots();
  const homes = process.env.ROUTE_AUDIT_CODEX_HOMES;
  if (homes && existsSync(homes)) {
    try { for (const d of readdirSync(homes)) roots.push(join(homes, d, "sessions")); }
    catch { /* no homes dir */ }
  }
  return [...new Set(roots)].filter((r) => existsSync(r));
}

/** One row per codex rollout file: its start, the model it ran and its total tokens. */
export function readRollouts(roots: string[]): Rollout[] {
  const rolls: Rollout[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      if (!e.startsWith("rollout-") || !e.endsWith(".jsonl")) continue;
      const txt = readFileSync(p, "utf8");
      const ts = txt.slice(0, 2000).match(/"timestamp":"([^"]+)"/)?.[1];
      const model = txt.match(/"model":"([^"]+)"/)?.[1] ?? NO_MODEL;
      const idx = txt.lastIndexOf('"total_token_usage"');
      const tokens = idx >= 0 ? Number(txt.slice(idx).match(/"total_tokens":(\d+)/)?.[1] ?? 0) : 0;
      rolls.push({ start: ts ? Date.parse(ts) : st.mtimeMs, model, tokens });
    }
  };
  for (const root of roots) walk(root);
  return rolls;
}

/** The registry model an agent's slot names today: the agent's subagent type with a lower-cased first letter. */
const registryModel = (agent: string): string | null => CROSS_VENDOR[agent[0]!.toLowerCase() + agent.slice(1)] ?? null;
const modelAgents = new Map<string, Set<string>>();
for (const agent of new Set([...Object.values(WORK_LADDER).flat(), ...CODEX_TYPES])) {
  const model = registryModel(agent);
  if (model) modelAgents.set(model, (modelAgents.get(model) ?? new Set<string>()).add(agent));
}
// A slot that moved still owns the rollouts of the model it held before, so a turn from before the move reads as it ran (Router R468).
for (const move of AGENT_MODEL_MOVES) modelAgents.set(move.model, (modelAgents.get(move.model) ?? new Set<string>()).add(move.agent));
/**
 * Lane words a model id carries, so a rollout from before a registry bump (an older `-sol` id after the sol lane moved on) still finds its lane.
 * Derived from the registry: a lane has a word when its own CROSS_VENDOR id ends in `-<lane>`.
 */
const LANE_WORDS: ReadonlyArray<[RegExp, string]> = Object.entries(CROSS_VENDOR)
  .filter(([lane, id]) => /^[a-z]+$/.test(lane) && id.endsWith(`-${lane}`))
  .map(([lane]) => [new RegExp(`-${lane}\\b`), lane]);
/** The agent types that could have produced a rollout of `model`: exact registry matches, plus every agent of the lane its id names. */
export function agentsForModel(model: string): Set<string> {
  const out = new Set(modelAgents.get(model) ?? []);
  for (const [re, lane] of LANE_WORDS) if (re.test(model)) for (const [m, agents] of modelAgents) if (m === CROSS_VENDOR[lane]) agents.forEach((a) => out.add(a));
  return out;
}

/** Label the principal's reaction to a turn from the prompt that followed it. Priority: corrected > frustrated > praised > neutral. */
export function labelReaction(next: string | null): Reaction {
  if (next === null) return "none";
  if (detectExplicitCorrection(next) !== null) return "corrected";
  if (frustrationRead(next).fires) return "frustrated";
  const norm = normalize(next);
  const praised = [...POSITIVE_PHRASES].some((p) => norm.includes(p)) || norm.split(/[^a-z]+/).some((w) => POSITIVE_PRAISE_WORDS.has(w));
  return praised && !NEGATIVE_SIGNAL.test(norm) ? "praised" : "neutral";
}

/** Wilson score interval for x of n at 95%, as percentages rounded to one decimal. */
export function wilson(x: number, n: number): { rate: number; lo: number; hi: number } {
  if (n === 0) return { rate: 0, lo: 0, hi: 0 };
  const z = 1.96, p = x / n, z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  const r = (v: number): number => Math.round(v * 1000) / 10;
  return { rate: r(p), lo: r(Math.max(0, center - half)), hi: r(Math.min(1, center + half)) };
}

/** Split one session transcript into turns, crediting the main-loop model that answered each. */
export function parseSession(text: string, session: string, project: string): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  let lastMs = NaN;
  const close = (next: string | null, atMs: number): void => {
    if (!cur) return;
    cur.endMs = atMs;
    cur.reaction = labelReaction(next);
    cur.reactionText = next ?? "";
    // One main model per turn: the one that wrote most of the answer.
    const mains = Object.entries(cur.models).filter(([k]) => k.startsWith("main:")).sort((a, b) => b[1] - a[1]);
    for (const [k] of mains.slice(1)) delete cur.models[k];
    turns.push(cur);
  };
  for (const line of text.split("\n")) {
    if (!line.startsWith("{") || (!line.includes('"type":"user"') && !line.includes('"type":"assistant"'))) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    const t = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
    if (Number.isFinite(t)) lastMs = t;
    const typed = typedPrompt(r);
    if (typed) {
      close(typed.text, t);
      cur = { session, project, startMs: t, endMs: NaN, prompt: typed.text, reaction: "none", reactionText: "", models: {}, dispatches: new Set(), edits: 0 };
      continue;
    }
    if (!cur || r.type !== "assistant" || r.isSidechain || !r.message) continue;
    const model = String(r.message.model ?? "?");
    if (model !== "<synthetic>") add(cur.models, `main:${model}`, r.message.usage?.output_tokens ?? 0);
    for (const c of r.message.content ?? []) {
      if (c?.type !== "tool_use") continue;
      cur.edits += fileEdits(c);
      if (c.name === "Agent" || c.name === "Task") {
        // A native Anthropic dispatch (Router R319) counts under its model's name, as the retired agent files did.
        const t = String(c.input?.subagent_type ?? "general-purpose");
        const m = typeof c.input?.model === "string" ? c.input.model : "";
        cur.dispatches.add(t === "general-purpose" && /^(opus|sonnet|haiku)$/.test(m) ? m[0]!.toUpperCase() + m.slice(1) : t);
      }
      else if (c.name === "Bash") {
        const m = WORKER_DISPATCH.exec(String(c.input?.command ?? ""));
        if (m) cur.dispatches.add(m[1][0].toUpperCase() + m[1].slice(1).toLowerCase());
      }
    }
  }
  close(null, lastMs);
  return turns;
}

/** A path that holds throwaway work, whose changes are no build: the session scratchpad and the temp dirs. */
const SCRATCH = /\/scratchpad\/|^\/(private\/)?tmp\/|^\/var\/folders\//;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
/** edit(...) or write(...) in a REPL script, as a bare call (never a method like fs.write), with its first argument when it is a literal. */
const REPL_EDIT = /(?<![.\w])(?:edit|write)\(\s*(?:(['"`])([^'"`\n]*)\1)?/g;
const REPL_TOOL_EDIT = /\btools\.(?:Edit|Write|MultiEdit|NotebookEdit)\(/g;

/** How many file changes one tool call makes: an edit tool's call is one, a REPL script counts its edit and write calls; scratch paths count none (Router R406). */
export function fileEdits(c: { name?: unknown; input?: any }): number {
  const name = String(c.name ?? "");
  if (EDIT_TOOLS.has(name)) {
    const path = String(c.input?.file_path ?? c.input?.notebook_path ?? "");
    return SCRATCH.test(path) ? 0 : 1;
  }
  if (name !== "REPL") return 0;
  const code = String(c.input?.code ?? "");
  let n = 0;
  for (const m of code.matchAll(REPL_EDIT)) if (!(m[2] && SCRATCH.test(m[2]))) n++;
  return n + (code.match(REPL_TOOL_EDIT)?.length ?? 0);
}

/** The turn whose window holds `ms`, or null. Windows are [start, end) with the last turn closed at its end. */
export function turnAt(turns: Turn[], ms: number, slop = 0): Turn | null {
  let best: Turn | null = null;
  for (const t of turns) if (ms >= t.startMs - slop && ms <= t.endMs + slop && (!best || t.startMs > best.startMs)) best = t;
  return best;
}

/** Credit each subagent transcript to the turn its first row falls in. */
export function creditSubagents(turns: Turn[], subDir: string): void {
  if (!existsSync(subDir)) return;
  for (const f of readdirSync(subDir)) {
    if (!f.endsWith(".jsonl")) continue;
    let first = NaN;
    const out: Record<string, number> = {};
    for (const l of readFileSync(join(subDir, f), "utf8").split("\n")) {
      if (!l.startsWith("{")) continue;
      let j: any; try { j = JSON.parse(l); } catch { continue; }
      const t = typeof j.timestamp === "string" ? Date.parse(j.timestamp) : NaN;
      if (Number.isFinite(t) && !Number.isFinite(first)) first = t;
      if (j.type === "assistant" && j.message?.model && j.message.model !== "<synthetic>") add(out, j.message.model, j.message.usage?.output_tokens ?? 0);
    }
    const turn = turnAt(turns, first);
    if (!turn) continue;
    for (const [m, v] of Object.entries(out)) add(turn.models, `subagent:${m}`, v);
  }
}

/** The lane word a model id carries (`-sol`, `-astra`), or null. */
const laneOf = (model: string): string | null => LANE_WORDS.find(([re]) => re.test(model))?.[1] ?? null;
/** Whether the agent's slot held this model, or one of its lane, when the turn began (a moved slot is read by date). */
function ranThen(agent: string, model: string, atMs: number): boolean {
  const held = modelOn(agent, registryModel(agent), atMs);
  if (!held) return false;
  const lane = laneOf(model);
  return held === model || (lane !== null && lane === laneOf(held));
}

/**
 * Credit each codex rollout to the latest-starting turn that dispatched a matching agent and whose window, with five minutes
 * of slop, holds its start. A rollout that names its model is read as it says; one that names none matches no agent and is
 * credited to nobody. An agent whose registry slot moved owns a model's rollouts only on turns that began while its slot held
 * that model or one of its lane (Router R468), so after a move it never takes its old model's rollout from the agent that ran it.
 */
export function creditRollouts(turns: Turn[], rollouts: Rollout[]): void {
  for (const roll of rollouts) {
    const agents = [...agentsForModel(roll.model)];
    let owner: Turn | null = null;
    for (const t of turns) {
      if (!agents.some((a) => t.dispatches.has(a) && (!hasMoved(a) || ranThen(a, roll.model, t.startMs)))) continue;
      if (roll.start < t.startMs - SLOP_MS || roll.start > t.endMs + SLOP_MS) continue;
      if (!owner || t.startMs > owner.startMs) owner = t;
    }
    if (owner) add(owner.models, `codex:${roll.model}`, roll.tokens);
  }
}

/** Apply turn-ledger `corrected` outcomes to the nearest turn start in the same session (within 5 minutes). */
export function applyLedger(turns: Turn[], records: Array<{ session: string; ts: string; outcome: string | null }>): void {
  const bySession = new Map<string, Turn[]>();
  for (const t of turns) bySession.set(t.session, [...(bySession.get(t.session) ?? []), t]);
  for (const rec of records) {
    if (rec.outcome !== "corrected") continue;
    const ms = Date.parse(rec.ts);
    let best: Turn | null = null;
    for (const t of bySession.get(rec.session) ?? []) {
      if (Math.abs(t.startMs - ms) > SLOP_MS) continue;
      if (!best || Math.abs(t.startMs - ms) < Math.abs(best.startMs - ms)) best = t;
    }
    if (best && best.reaction !== "none") best.reaction = "corrected";
  }
}

/** One row per role:model across the turns. */
export function aggregate(turns: Turn[], min = 20): ModelRow[] {
  const rows = new Map<string, ModelRow & { firstMs: number; lastMs: number }>();
  for (const t of turns) {
    for (const [key, tokens] of Object.entries(t.models)) {
      const [role, ...rest] = key.split(":");
      const model = rest.join(":");
      const row = rows.get(key) ?? { role: role as Role, model, turns: 0, judged: 0, corrected: 0, frustrated: 0, praised: 0, unhappy: null, praise: null, tokens: 0, first: "", last: "", firstMs: Infinity, lastMs: 0 };
      row.turns++;
      row.tokens += tokens;
      if (t.reaction !== "none") row.judged++;
      if (t.reaction === "corrected") row.corrected++;
      if (t.reaction === "frustrated") row.frustrated++;
      if (t.reaction === "praised") row.praised++;
      if (Number.isFinite(t.startMs)) { row.firstMs = Math.min(row.firstMs, t.startMs); row.lastMs = Math.max(row.lastMs, t.startMs); }
      rows.set(key, row);
    }
  }
  const order: Record<Role, number> = { main: 0, subagent: 1, codex: 2 };
  return [...rows.values()]
    .map(({ firstMs, lastMs, ...r }) => ({
      ...r,
      first: day(firstMs), last: day(lastMs),
      unhappy: r.judged >= min ? wilson(r.corrected + r.frustrated, r.judged) : null,
      praise: r.judged >= min ? wilson(r.praised, r.judged) : null,
    }))
    .sort((a, b) => order[a.role] - order[b.role] || b.judged - a.judged);
}

export interface Sample { date: string; project: string; session: string; role: string; prompt: string; reaction: Reaction; reactionText: string }

const RANK: Record<Reaction, number> = { corrected: 0, frustrated: 1, praised: 2, neutral: 3, none: 4 };
const clip = (s: string, n: number): string => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

/** The turns a model did, unhappy ones first, then praised, then the most recent. */
export function samples(turns: Turn[], modelFilter: string, n: number): Sample[] {
  const needle = modelFilter.toLowerCase();
  return turns
    .flatMap((t) => {
      const key = Object.keys(t.models).find((k) => k.toLowerCase().includes(needle));
      return key ? [{ t, role: key }] : [];
    })
    .sort((a, b) => RANK[a.t.reaction] - RANK[b.t.reaction] || b.t.startMs - a.t.startMs)
    .slice(0, n)
    .map(({ t, role }) => ({ date: day(t.startMs), project: t.project, session: t.session, role, prompt: clip(t.prompt, 110), reaction: t.reaction, reactionText: clip(t.reactionText, 110) }));
}

export interface RetroOptions { projectsDir: string; codexDir?: string; noCodex?: boolean; sinceMs?: number; ledger?: boolean }

/** Read the transcripts (and rollouts) since `sinceMs` into credited, labelled turns. */
export function collectTurns(opts: RetroOptions): Turn[] {
  let sessions = listSessions(opts.projectsDir);
  if (opts.sinceMs) sessions = sessions.filter((s) => s.mtime >= opts.sinceMs!);
  const turns: Turn[] = [];
  for (const s of sessions) {
    const text = readFileSync(s.file, "utf8");
    if (!text.includes('"entrypoint":"cli"')) continue; // interactive sessions only; headless jobs have no reactions
    const ts = parseSession(text, s.id, s.project).filter((t) => !opts.sinceMs || t.startMs >= opts.sinceMs);
    if (!ts.length) continue;
    creditSubagents(ts, join(s.dir, s.id, "subagents"));
    turns.push(...ts);
  }
  if (!opts.noCodex) {
    const roots = rolloutRoots(opts.codexDir);
    const rolls = readRollouts(roots).filter((r) => !opts.sinceMs || r.start >= opts.sinceMs - SLOP_MS);
    creditRollouts(turns, rolls);
  }
  if (opts.ledger !== false) applyLedger(turns, readAll());
  return turns;
}

function fmtRate(r: ModelRow["unhappy"]): string {
  return r ? `${r.rate.toFixed(1)} [${r.lo.toFixed(0)}–${r.hi.toFixed(0)}]` : "n<min";
}

export function formatTable(rows: ModelRow[]): string {
  const head = ["role", "model", "turns", "judged", "unhappy/100 [95%]", "corr", "frus", "praise/100 [95%]", "tokens", "first", "last"];
  const body = rows.map((r) => [r.role, r.model, String(r.turns), String(r.judged), fmtRate(r.unhappy), String(r.corrected), String(r.frustrated), fmtRate(r.praise), r.tokens.toLocaleString("en-US"), r.first, r.last]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells: string[]): string => cells.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  return [line(head), ...body.map(line)].join("\n");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      days: { type: "string", default: "30" }, min: { type: "string", default: "20" },
      model: { type: "string" }, samples: { type: "string", default: "15" },
      json: { type: "boolean", default: false }, projects: { type: "string" }, codex: { type: "string" },
      "no-codex": { type: "boolean", default: false },
    },
  });
  const sinceMs = Date.now() - Number(values.days) * 86_400_000;
  const projectsDir = values.projects ?? join(getClaudeDir(), "projects");
  const turns = collectTurns({ projectsDir, codexDir: values.codex, noCodex: values["no-codex"], sinceMs });
  const rows = aggregate(turns, Number(values.min));
  const judged = turns.filter((t) => t.reaction !== "none").length;
  const sample = values.model ? samples(turns, values.model, Number(values.samples)) : undefined;
  if (values.json) {
    console.log(JSON.stringify({ since: day(sinceMs), turns: turns.length, judged, models: rows, samples: sample }, null, 2));
  } else {
    console.log(`turns=${turns.length}  judged=${judged}  since=${day(sinceMs)}  (unhappy = corrected + frustrated; rates hidden below ${values.min} judged)\n`);
    console.log(formatTable(values.model ? rows.filter((r) => r.model.toLowerCase().includes(values.model!.toLowerCase())) : rows));
    if (sample) {
      console.log(`\nturns for "${values.model}" (unhappy first):`);
      for (const s of sample) console.log(`- ${s.date}  ${s.reaction.padEnd(10)} ${s.session}  ${s.prompt}${s.reactionText ? `\n    ↳ ${s.reactionText}` : ""}`);
    }
  }
  if (!rows.length) process.exit(1);
}
