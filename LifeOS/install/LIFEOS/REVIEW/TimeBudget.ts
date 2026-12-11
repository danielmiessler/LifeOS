/**
 * TimeBudget — every intent is held to a time budget (Review ISA F19, ISC-125..127).
 *
 * Review's daily run reads Replay's per-ask timing (LIFEOS/REPLAY/lib/timeline.ts buildTimeline: ask-to-done is the
 * time from a human ask, the `turn` row's asked_at, to the later of its last `turn-end` row and its last background
 * `task-done`, null while a task it launched is still open) for the last 7 days, and attributes each ask to the intent
 * that served it. Attribution comes from the session transcript: the first Skill tool call between the ask and its done
 * time names the skill (a typed slash command arrives as the same Skill call), and a Read of one of that skill's
 * `Intents/<Name>.md` files after it in the same window names the intent (`Skill/Intent`); with no such read the ask is
 * attributed to the skill. The Replay rows cannot do it alone: a `tool-call` row for Skill carries no skill name. Asks no
 * skill served stay unattributed and are counted, so the coverage is stated, never implied.
 *
 * An intent's budget is the frontmatter `budget:` (minutes) of its intent file, else of its skill's SKILL.md (or command
 * file), else its skill's class default in LIFEOS/USER/REVIEW/time-budgets.json. Each attributed intent lands in one of
 * three lists: over budget, within budget, or unbudgeted (never skipped). One over budget is named with its slowest step
 * (the tool call, by the program doing the work for Bash, with the most summed harness time across its asks) and that
 * step's share of its time. The decision it files asks for that step to be made faster and keeps every gate (ISC-127).
 * Code only, no model calls.
 *
 * @version 1.1.0.0
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { invariant } from "../TOOLS/Invariant";
import { scan, utcDate } from "../REPLAY/lib/record";
import { buildTimeline, TIMELINE_STREAMS } from "../REPLAY/lib/timeline";
import { claimKey, readJson, reviewPath, type Rec } from "./Store";

const DAY = 86_400_000;
export const BUDGET_WINDOW_DAYS = 7;
/** A skill is filed as a decision only when timed on at least this many asks; one slow ask is a report line, not a call (F21, ISC-252). */
export const MIN_TIMED_ASKS = 3;

export interface BudgetConfig { defaults_minutes: Record<string, number>; classes: Record<string, string[]> }
export interface Budget { minutes: number; source: string }

/** One finished ask: when it was asked, how long to done, the skill that served it, and summed tool time per step. */
export interface TimedAsk { session: string; asked_at: string; ask_to_done_ms: number; intent: string | null; steps: Record<string, number> }

export interface IntentTiming {
  intent: string; asks: number; p50_ms: number; budget: Budget | null;
  slowest: { step: string; ms: number; share: number } | null;
}
export interface BudgetReport {
  window_days: number; asks_timed: number; asks_attributed: number; coverage: number; attribution: string;
  over: IntentTiming[]; within: IntentTiming[]; unbudgeted: IntentTiming[];
}

export const budgetsPath = (): string => reviewPath("time-budgets.json");

/** The budgets file, validated. A missing or malformed file is an error the daily run reports, never a silent default. */
export function loadBudgetConfig(path = budgetsPath()): { ok: true; cfg: BudgetConfig } | { ok: false; why: string } {
  if (!existsSync(path)) return { ok: false, why: `missing: ${path}` };
  const raw = readJson<unknown>(path, null) as Partial<BudgetConfig> | null;
  if (!raw || typeof raw !== "object") return { ok: false, why: `not JSON: ${path}` };
  const d = raw.defaults_minutes, c = raw.classes;
  if (!d || typeof d !== "object" || !Object.values(d).every((m) => typeof m === "number" && m > 0)) return { ok: false, why: "defaults_minutes must map each class to minutes above 0" };
  if (!c || typeof c !== "object" || !Object.entries(c).every(([k, v]) => k in d && Array.isArray(v) && v.every((s) => typeof s === "string"))) return { ok: false, why: "classes must map a class named in defaults_minutes to a list of skill names" };
  return { ok: true, cfg: { defaults_minutes: d, classes: c } };
}

/** A skill name without its plugin or directory prefix: `pr-review-toolkit:review-pr` → `review-pr`. */
export const bareIntent = (intent: string): string => intent.slice(intent.lastIndexOf(":") + 1);

/** The `budget:` minutes in a markdown file's frontmatter, or null. Read-only. */
export function frontmatterBudget(path: string): number | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  const m = fm ? /^budget:\s*(\d+(?:\.\d+)?)\s*$/m.exec(fm) : null;
  return m ? Number(m[1]) : null;
}

/** Frontmatter first, then the class default; null when neither names the skill. Pure given its frontmatter reader. */
/** An attributed intent `Skill/Intent`, or a bare skill: the skill part and the intent part. */
export function splitIntent(intent: string): { skill: string; intent?: string } {
  const i = intent.indexOf("/");
  return i < 0 ? { skill: bareIntent(intent) } : { skill: bareIntent(intent.slice(0, i)), intent: intent.slice(i + 1) };
}

/**
 * The budget for an attributed intent: its own frontmatter `budget:` first (the intent file, then its skill's SKILL.md,
 * as the reader finds them), then its skill's class default; null when none names it. Pure given its reader.
 */
export function budgetFor(intent: string, cfg: BudgetConfig, frontmatter: (intent: string) => Budget | null): Budget | null {
  const fm = frontmatter(intent);
  if (fm && fm.minutes > 0) return fm;
  const { skill } = splitIntent(intent);
  for (const [cls, skills] of Object.entries(cfg.classes))
    if (skills.includes(skill)) return { minutes: cfg.defaults_minutes[cls]!, source: `class ${cls} default` };
  return null;
}

/** The frontmatter reader against a config root: skills/<S>/Intents/<I>.md, then skills/<S>/SKILL.md, then commands/<s>.md. */
export const skillFrontmatter = (root: string) => (intent: string): Budget | null => {
  const { skill, intent: name } = splitIntent(intent);
  const tries: Array<[string, string]> = [
    ...(name ? [[join(root, "skills", skill, "Intents", `${name}.md`), "intent frontmatter budget"] as [string, string]] : []),
    [join(root, "skills", skill, "SKILL.md"), "skill frontmatter budget"],
    [join(root, "commands", `${skill}.md`), "command frontmatter budget"],
  ];
  for (const [path, source] of tries) { const m = frontmatterBudget(path); if (m !== null && m > 0) return { minutes: m, source }; }
  return null;
};

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * Every attributed skill with finished asks in the window lands in exactly one list: over budget, within budget, or
 * unbudgeted (ISC-125, ISC-126). Pure.
 */
export function budgetReport(asks: TimedAsk[], budgetOf: (intent: string) => Budget | null, now: Date, days = BUDGET_WINDOW_DAYS): BudgetReport {
  const since = now.getTime() - days * DAY;
  const timed = asks.filter((a) => Date.parse(a.asked_at) >= since && Date.parse(a.asked_at) <= now.getTime());
  const byIntent = new Map<string, TimedAsk[]>();
  for (const a of timed) if (a.intent) byIntent.set(a.intent, [...(byIntent.get(a.intent) ?? []), a]);
  const over: IntentTiming[] = [], within: IntentTiming[] = [], unbudgeted: IntentTiming[] = [];
  for (const [intent, list] of byIntent) {
    const total = list.reduce((s, a) => s + a.ask_to_done_ms, 0);
    const steps = new Map<string, number>();
    for (const a of list) for (const [k, ms] of Object.entries(a.steps)) steps.set(k, (steps.get(k) ?? 0) + ms);
    const top = [...steps].sort((a, b) => b[1] - a[1])[0];
    const it: IntentTiming = {
      intent, asks: list.length, p50_ms: median(list.map((a) => a.ask_to_done_ms)), budget: budgetOf(intent),
      slowest: top && total > 0 ? { step: top[0], ms: top[1], share: Math.round((100 * top[1]) / total) / 100 } : null,
    };
    (it.budget === null ? unbudgeted : it.p50_ms > it.budget.minutes * 60_000 ? over : within).push(it);
  }
  const ratio = (i: IntentTiming) => i.p50_ms / ((i.budget?.minutes ?? 1) * 60_000);
  over.sort((a, b) => ratio(b) - ratio(a));
  within.sort((a, b) => a.intent.localeCompare(b.intent));
  unbudgeted.sort((a, b) => b.asks - a.asks || a.intent.localeCompare(b.intent));
  const attributed = timed.filter((a) => a.intent).length;
  invariant(over.length + within.length + unbudgeted.length === byIntent.size, "every attributed skill lands in one budget list");
  return {
    window_days: days, asks_timed: timed.length, asks_attributed: attributed, coverage: timed.length ? Math.round((100 * attributed) / timed.length) / 100 : 0,
    attribution: "the session transcript's Skill tool calls and intent-file reads between each ask and its done time", over, within, unbudgeted,
  };
}

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 6_000) / 10} min`);

/** One line per skill, for the daily output. Pure. */
export function budgetLines(r: BudgetReport): string[] {
  const line = (i: IntentTiming) => `${i.intent}: p50 ${minutes(i.p50_ms)} over ${i.asks} ask${i.asks === 1 ? "" : "s"}${i.budget ? ` (budget ${i.budget.minutes} min, ${i.budget.source})` : ""}${i.slowest ? `; slowest step ${i.slowest.step}, ${Math.round(i.slowest.share * 100)}% of its time` : ""}`;
  return [
    `time budgets (${r.window_days}d): ${r.asks_timed} finished asks, ${r.asks_attributed} attributed to a skill (${Math.round(r.coverage * 100)}%, from ${r.attribution})`,
    ...r.over.map((i) => `  OVER       ${line(i)}`),
    ...r.unbudgeted.map((i) => `  UNBUDGETED ${line(i)}`),
    ...r.within.map((i) => `  within     ${line(i)}`),
  ];
}

/**
 * The decision an over-budget skill files: make its slowest step faster. It names the step and its measured share, and
 * keeps every gate and check that step runs, so a time finding can never become a proposal to remove one (ISC-127).
 */
export function timeBudgetRec(i: IntentTiming, now: Date): Rec {
  invariant(i.budget !== null && i.p50_ms > i.budget.minutes * 60_000, `a time-budget decision is filed only for a skill over its budget: ${i.intent}`);
  const step = i.slowest ? `${i.slowest.step} (${Math.round(i.slowest.share * 100)}% of its time)` : "no tool step (the time is the model's own turns)";
  const title = `${i.intent} takes ${minutes(i.p50_ms)} at the median against a ${i.budget!.minutes} min budget; its slowest step is ${step}`;
  return {
    id: `rv-${now.toISOString().slice(0, 10).replace(/-/g, "")}-tb-${randomBytes(2).toString("hex")}`,
    kind: "time-budget", status: "open", created: now.toISOString(), fix_type: "tool", title,
    change: `Over the last ${BUDGET_WINDOW_DAYS} days ${i.asks} ask${i.asks === 1 ? "" : "s"} served by ${i.intent} took ${minutes(i.p50_ms)} from ask to done at the median, against a budget of ${i.budget!.minutes} min (${i.budget!.source}). The slowest step is ${step}, from summed harness durations (parallel calls can overlap). Make that step itself faster: cache, narrow or parallelize what it does. Keep every gate and check it runs exactly as strong as it is.`,
    target: (({ skill, intent }) => `skills/${skill}${intent ? `/Intents/${intent}.md` : ""}`)(splitIntent(i.intent)), evidence: [`time-budget:${i.intent}`], generators: ["review-time-budget"], key: claimKey(`time budget ${i.intent}`) || `time-budget:${i.intent}`,
  };
}

// ── Attribution (pure) ──────────────────────────────────────────────────────

/** A Skill tool call, or (with `intent`) a read of one of a skill's intent files. */
export interface SkillCall { ts: string; skill: string; intent?: string }

/**
 * What served an ask: the first Skill call in [asked_at, done], refined to `Skill/Intent` when an intent file of that
 * skill was read after it in the same window; null when no skill was called. Pure.
 */
export function intentOf(askedAt: string, doneAt: string, calls: SkillCall[]): string | null {
  const a = Date.parse(askedAt), d = Date.parse(doneAt);
  const inside = calls.filter((c) => { const t = Date.parse(c.ts); return t >= a && t <= d; }).sort((x, y) => x.ts.localeCompare(y.ts));
  const first = inside.find((c) => !c.intent);
  if (!first) return null;
  const read = inside.find((c) => c.intent && c.ts >= first.ts && c.skill === bareIntent(first.skill));
  return read ? `${first.skill}/${read.intent}` : first.skill;
}

const INTENT_FILE = /\/skills\/([A-Za-z0-9_-]+)\/Intents\/([A-Za-z0-9_-]+)\.md$/;

/** The Skill tool calls and intent-file reads in one transcript's text, with their times. Pure over the text. */
export function skillCalls(transcript: string): SkillCall[] {
  const out: SkillCall[] = [];
  for (const line of transcript.split("\n")) {
    if (!line.includes('"name":"Skill"') && !line.includes("/Intents/")) continue;
    let j: { timestamp?: string; message?: { content?: unknown } };
    try { j = JSON.parse(line); } catch { continue; }
    if (!j.timestamp) continue;
    const content = Array.isArray(j.message?.content) ? (j.message!.content as Array<{ type?: string; name?: string; input?: { skill?: unknown; file_path?: unknown } }>) : [];
    for (const b of content) {
      if (b.type !== "tool_use") continue;
      if (b.name === "Skill" && typeof b.input?.skill === "string") out.push({ ts: j.timestamp, skill: b.input.skill });
      const m = b.name === "Read" && typeof b.input?.file_path === "string" ? INTENT_FILE.exec(b.input.file_path) : null;
      if (m) out.push({ ts: j.timestamp, skill: m[1]!, intent: m[2]! });
    }
  }
  return out;
}

/** Shell words that set up a command rather than do its work (`cd x && bun …` is a bun step). */
const SETUP_BINS = new Set(["cd", "export", "set", "source", "env", "time", "timeout", "nohup"]);

/** The step a tool-call row counts under: the tool, and for Bash its first program that does the work. */
export const stepOf = (d: { tool?: unknown; bins?: unknown }): string => {
  const bin = Array.isArray(d.bins) ? (d.bins as unknown[]).find((b): b is string => typeof b === "string" && !SETUP_BINS.has(b)) : undefined;
  return `${String(d.tool ?? "?")}${bin ? ` ${bin}` : ""}`;
};

// ── Live read ───────────────────────────────────────────────────────────────

/**
 * The last `days` of finished asks from the local Replay record, each attributed through its transcript. Read-only:
 * transcripts are read only for sessions with a finished ask in the window.
 */
export function loadTimedAsks(now: Date, days = BUDGET_WINDOW_DAYS): TimedAsk[] {
  const since = now.getTime() - days * DAY;
  const { rows } = scan({ streams: ["turn", ...TIMELINE_STREAMS], fromDate: utcDate(since - DAY) });
  const sessions = new Map<string, typeof rows>();
  for (const r of rows) if (r.session) sessions.set(r.session, [...(sessions.get(r.session) ?? []), r]);
  const out: TimedAsk[] = [];
  for (const [session, srows] of sessions) {
    const tl = buildTimeline(session, srows);
    const done = tl.asks.filter((a) => a.ask_to_done_ms !== null && a.done_at && Date.parse(a.asked_at) >= since);
    if (!done.length) continue;
    const path = srows.map((r) => (r.stream === "turn" ? (r.data as { transcript_path?: unknown } | null)?.transcript_path : null)).find((p): p is string => typeof p === "string");
    let calls: SkillCall[] = [];
    if (path) { try { calls = skillCalls(readFileSync(path, "utf8")); } catch { /* transcript gone: its asks stay unattributed */ } }
    const starts = tl.asks.map((a) => Date.parse(a.asked_at));
    const stepsByAsk = tl.asks.map(() => ({} as Record<string, number>));
    for (const r of srows) {
      if (r.stream !== "tool-call") continue;
      const d = (r.data ?? {}) as { ms?: unknown; tool?: unknown; bins?: unknown };
      if (typeof d.ms !== "number") continue;
      const t = Date.parse(r.ts);
      let k = -1;
      for (let i = 0; i < starts.length && starts[i]! <= t; i++) k = i;
      if (k < 0) continue;
      const key = stepOf(d);
      stepsByAsk[k]![key] = (stepsByAsk[k]![key] ?? 0) + d.ms;
    }
    for (const a of done) out.push({ session, asked_at: a.asked_at, ask_to_done_ms: a.ask_to_done_ms!, intent: intentOf(a.asked_at, a.done_at!, calls), steps: stepsByAsk[a.n - 1]! });
  }
  return out;
}
