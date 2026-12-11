#!/usr/bin/env bun
/**
 * FableRoute.ts — one fast judgment per prompt: does this work earn Fable? (Router ISA F25)
 *
 * Uses code for brief prompts and asks the model configured for the fable-route caller about the rest
 * (AssaySystem.md and Router ISA F29).
 *
 * Check prompts for a need to route to Fable. This asks one Assay question about the prompt, with
 * the start of the previous reply for context, and returns a one-line flag when the score clears the `fable-route`
 * caller's threshold. Code skips the call where no judgment is needed. Fails open: any error or timeout draws nothing.
 *
 * F28 (2026-11-13): at or above the swap cut the turn itself runs on Fable. The verdict is written per session to
 * MEMORY/STATE/fable-route/<session>.json; the LifeOSHooks turn.step hook reads it through HookBridge `fable-turn` at the
 * turn's first step and rewrites that turn's main-loop model. The decision no longer waits on the carrier.
 *
 * F30 (2026-11-13): the question asks three things, by the principal's own labels: does the message need top-tier
 * reasoning, is it about the overall system or the meta system (stakes, whatever the difficulty), or has the assistant
 * already failed at it. The wording is measured on those labels (score-principal.ts beside the gold set).
 *
 * F40 (2026-12-01): while a router mode that holds Fable is on (Mode.ts), nothing is judged, no verdict is written and no
 * line is drawn, whatever the budget reads.
 *
 * Usage: bun LIFEOS/ROUTER/FableRoute.ts "<prompt>" [--prev "<previous reply>"]   prints the score and the line
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { fableOpen, readFableBudget, type FableBudget } from "./FableBudget";
import { fableHold } from "./Mode";

export const CALLER = "fable-route";
export const DEFAULT_THRESHOLD = 0.2;
/** At or above this score (and with the budget open) the turn itself runs on Fable: the plugin rewrites its model (F28). */
export const DEFAULT_SWAP = 0.75;
/** A verdict older than this belongs to an earlier prompt; the plugin ignores it. */
export const VERDICT_TTL_MS = 120_000;
export const TIMEOUT_MS = 1500;
export const PREV_CHARS = 600;
/** Code pre-check: a prompt of this many words or fewer is answered no without a model call (F29). */
export const SHORT_WORDS = 3;

export const QUESTION = {
  earns_fable: {
    type: "noul" as const,
    instructions:
      "A person sent the new message to their AI assistant, which runs their personal AI operating system: its harness, doctrine, hooks, skills, evals, memory, model routing and the workflows that run on it. The assistant previous reply is shown only for context. Answer yes if any of three holds. One: handling the message well needs top-tier reasoning, such as designing or rethinking how a system works, weighing a hard tradeoff or a choice between designs, judging whether a design is sound, a deep conceptual question, or an explicit ask for the smartest model, deeper thinking or a full analysis. Two: the message is about the overall system or the meta system, meaning upgrading or changing the operating system itself, its evals, judges or validation, how it improves itself, its doctrine, philosophy or core execution, or anything that could improve or harm the system as a whole. The stakes decide here and not how hard the message sounds: a casual question, a complaint or a short approval about such a system still counts. Three: the assistant has already failed at this. The person says it is still broken, keeps happening, was done wrong or misunderstood, or tells the assistant to try again harder. A repeated failure means the work needed more intelligence than it got, however simple the task sounds; swearing alone is not the signal, the continuing failure is. Answer no for work that stays inside one task, is going fine, and cannot change how the system as a whole behaves: commands, quick lookups, status questions, content and errands, confirmations of routine work, and concrete tasks with an obvious approach.",
  },
};

/** Why code skips the judgment, or null when the prompt should be judged. `held` names a router mode that holds Fable (F40). Pure. */
export function skipReason(prompt: string | undefined, budget: Pick<FableBudget, "status">, texting: boolean, held: string | null = null): string | null {
  if (texting) return "tex";
  if (held) return `mode ${held}`;
  if (!fableOpen(budget.status)) return `budget ${budget.status}`;
  const p = (prompt ?? "").trim();
  if (!p) return "empty";
  if (/^This session is being continued from a previous conversation/.test(p)) return "continuation";
  if (/^(Another Claude session sent a message|<agent-message|<teammate-message|<task-notification)/.test(p)) return "agent message";
  if (/^\/\S/.test(p)) return "slash command";
  if (p.split(/\s+/).length <= SHORT_WORDS) return "short";
  return null;
}

/** The judged state: the start of the previous reply, then the new message. Pure. */
export function buildState(prompt: string, prev: string | null): string {
  const before = (prev ?? "").replace(/\s+/g, " ").trim().slice(0, PREV_CHARS);
  return (before ? `Assistant's previous reply (start): ${before}\n\n` : "") + `Person's new message: ${prompt.trim().slice(0, 1500)}`;
}

/** The line for a score, or null below the threshold. At or above the swap cut the turn runs on Fable itself. Pure. */
export function routeLine(score: number, threshold: number, room: number | null, swap = Infinity): string | null {
  if (!(score >= threshold)) return null;
  if (score >= swap) return `🟠 Fable takes this turn (${score.toFixed(2)}): it reads as top-intelligence work, so this turn runs on Fable${room !== null ? `; Fable room ${room}% this week` : ""}.`;
  return `🟠 Fable: this reads as top-intelligence work (${score.toFixed(2)}). Give it a FableThink leg${room !== null ? `; Fable room ${room}% this week` : ""}.`;
}

/** The text of the last assistant reply in a transcript, read from its tail only. Never throws. */
export function lastAssistantText(transcriptPath: string | undefined, tailBytes = 262_144): string | null {
  if (!transcriptPath) return null;
  try {
    const size = statSync(transcriptPath).size;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    const fd = openSync(transcriptPath, "r");
    try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
    const lines = buf.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.includes('"type":"assistant"')) continue;
      try {
        const r = JSON.parse(l);
        if (r.isSidechain) continue;
        const t = (r.message?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join(" ").trim();
        if (t) return t;
      } catch { /* a cut first line */ }
    }
  } catch { /* unreadable transcript */ }
  return null;
}

/** The swap cut: DEFAULT_SWAP, set by HillClimb on the gold set (it is not an Assay question, so it is not in the registry). */
function swapCut(): number {
  return DEFAULT_SWAP;
}

/** One session's verdict for its latest prompt: the plugin's turn.step reads it through HookBridge `fable-turn`. */
export interface Verdict { at: number; score: number; swap: boolean; model: string }

export function verdictPath(session: string): string {
  const { lifeosPath } = require("../TOOLS/Paths") as typeof import("../TOOLS/Paths");
  return lifeosPath("MEMORY", "STATE", "fable-route", `${session.replace(/[^A-Za-z0-9_-]/g, "")}.json`);
}

/** Clears the last verdict, so a prompt that is not judged never inherits an earlier swap. Never throws. */
export function clearVerdict(session: string | undefined): void {
  if (!session) return;
  try { (require("node:fs") as typeof import("node:fs")).rmSync(verdictPath(session), { force: true }); } catch { /* nothing to clear */ }
}

export function writeVerdict(session: string | undefined, v: Verdict): void {
  if (!session) return;
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const { dirname } = require("node:path") as typeof import("node:path");
    const p = verdictPath(session);
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(v));
  } catch { /* a missing verdict only means no swap */ }
}

/** The verdict for this turn, or null when there is none, it is stale, or it does not swap. Pure over its inputs. */
export function liveVerdict(raw: string | null, now: number): Verdict | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Verdict;
    if (!v.swap || typeof v.model !== "string" || !v.model || !(now - v.at >= 0 && now - v.at <= VERDICT_TTL_MS)) return null;
    return v;
  } catch { return null; }
}

/** The earns_fable threshold in the Assay registry; the route ledger uses it to mark a turn hard (Router R399). */
export function threshold(): number {
  try {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { lifeosPath } = require("../TOOLS/Paths") as typeof import("../TOOLS/Paths");
    const reg = JSON.parse(readFileSync(process.env.LIFEOS_GLANCE_CALLERS || lifeosPath("USER", "CONFIG", "assay-callers.json"), "utf8"));
    const v = (reg.callers ?? reg)?.[CALLER]?.thresholds?.earns_fable?.value;
    return typeof v === "number" && v > 0 && v < 1 ? v : DEFAULT_THRESHOLD;
  } catch { return DEFAULT_THRESHOLD; }
}

export interface RouteDeps {
  budget?: FableBudget;
  judge?: (state: string) => Promise<number | null>;
  texting?: boolean;
  /** The router mode holding Fable, or null, or a read of it; the live state by default (F40, R392). */
  mode?: string | null | (() => string | null);
  threshold?: number;
  swap?: number;
  fableModel?: string;
  record?: (v: Verdict) => void;
  now?: number;
}

/** The judged score for a state, or null on any failure, bounded by TIMEOUT_MS. */
async function liveJudge(state: string, session?: string): Promise<number | null> {
  try {
    const { ask } = await import("../ASSAY/Assay");
    const r = await Promise.race([
      ask(state, QUESTION, { caller: CALLER, session, timeoutMs: TIMEOUT_MS }),
      new Promise<null>((res) => setTimeout(() => res(null), TIMEOUT_MS + 100)),
    ]);
    const a: any = (r as any)?.answers?.earns_fable ?? (r as any)?.earns_fable;
    const n = typeof a?.noul === "number" ? a.noul : typeof a === "number" ? a : null;
    return n;
  } catch { return null; }
}

/** The per-prompt Fable line, or null. Never throws and never blocks past TIMEOUT_MS. */
export async function fableRouteLine(
  input: { prompt?: string; session_id?: string; transcript_path?: string },
  deps: RouteDeps = {},
): Promise<string | null> {
  try {
    if (!deps.record) clearVerdict(input.session_id);
    const budget = deps.budget ?? readFableBudget();
    const hold = (): string | null => (typeof deps.mode === "function" ? deps.mode() : deps.mode !== undefined ? deps.mode : fableHold());
    if (skipReason(input.prompt, budget, deps.texting ?? !!process.env.LIFEOS_TEXTING_SESSION, hold())) return null;
    const state = buildState(input.prompt!, lastAssistantText(input.transcript_path));
    const score = await (deps.judge ?? ((s: string) => liveJudge(s, input.session_id)))(state);
    if (score === null) return null;
    // A mode turned on while the judge was answering holds this prompt too: no verdict, no line.
    if (hold()) return null;
    const cut = deps.swap ?? swapCut();
    const swap = score >= cut;
    const model = deps.fableModel ?? (require("../TOOLS/models") as typeof import("../TOOLS/models")).CURRENT.fable;
    const v: Verdict = { at: deps.now ?? Date.now(), score, swap, model };
    (deps.record ?? ((x: Verdict) => writeVerdict(input.session_id, x)))(v);
    return routeLine(score, deps.threshold ?? threshold(), budget.room, cut);
  } catch { return null; }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const pi = args.indexOf("--prev");
  const prev = pi >= 0 ? args[pi + 1] : null;
  const prompt = (pi >= 0 ? args.filter((_, i) => i !== pi && i !== pi + 1) : args).join(" ");
  const t0 = performance.now();
  const score = await liveJudge(buildState(prompt, prev));
  const ms = Math.round(performance.now() - t0);
  console.log(`score ${score ?? "error"} · ${ms} ms · threshold ${threshold()}`);
  console.log(score === null ? "(no line)" : routeLine(score, threshold(), readFableBudget().room, swapCut()) ?? "(below threshold: no line)");
}
