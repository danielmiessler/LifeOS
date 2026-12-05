/**
 * Overlap flags per project: parallel work, repeat start, state drift.
 * Pure functions over a project and its matched sessions. Nothing is written and no
 * clock is read: every rule compares UTC calendar dates found in the data.
 * Port of the reference implementation's overlap rules.
 *
 * Known differences from the reference (accepted, the session source is content-free):
 *  - no "suggested" milestone evidence: only milestone IDs seen in the session count;
 *  - the reference reads the first prompt; a session row has none, so the title stands in.
 *
 * Mapping from a session row: tool comes from `agent`; the day of a session is its
 * `last_activity_at` (else `ended_at`, else `started_at`); the prompt text used by
 * the repeat rule is the `title`; confirmed milestones are `milestone_ids_seen` that
 * exist in the project's ladder.
 */
import type { Project } from "./projects.ts";
import type { SessionRow } from "./source.ts";

export type FlagKind = "parallel_work" | "repeat_start" | "state_drift";
export interface Flag {
  project: string;
  kind: FlagKind;
  detail: string;
}
export interface FlagConfig {
  parallel_days: number;
  repeat_days: number;
  drift_days: number;
}

const REPEAT_JACCARD = 0.5;
const MIN_PROMPT_WORDS = 4;
const STOP_WORDS = new Set(
  ("the and for with this that from into onto your you are was were has have had not but " +
    "can will all any out our new use using used get got set add make made run its per via " +
    "then than them they his her she him who what when where how why too also just now").split(" "),
);
const AGENT_TOOL: Record<string, string> = {
  "Claude Code": "claude_code", Codex: "codex", Antigravity: "antigravity", ChatGPT: "chatgpt", "Claude.ai": "claude_ai",
};
const TOOL_LABELS: Record<string, string> = {
  claude_code: "Claude Code", codex: "Codex", antigravity: "Antigravity", chatgpt: "ChatGPT", claude_ai: "Claude.ai", github: "GitHub",
};
const SESSION_TOOL: Record<string, string> = {
  claude: "claude_code", claude_code: "claude_code", "claude-code": "claude_code", "claude code": "claude_code",
  codex: "codex", antigravity: "antigravity", chatgpt: "chatgpt", claude_ai: "claude_ai", "claude.ai": "claude_ai", github: "github",
};
const TAG_RE = /\[(M-[A-Z]{2,4}-\d{2,})\]/g;

/** Tool id for a session row's agent name; unknown agents keep their lower-cased name. */
export function toolOf(agent: string): string {
  const a = (agent ?? "").trim().toLowerCase();
  return SESSION_TOOL[a] ?? a;
}
/** Display name for a tool id; unknown tools keep their id. */
export const toolLabel = (tool: string): string => TOOL_LABELS[tool] ?? tool;

/** YYYY-MM-DD (UTC) for a timestamp, or "". Offset-less timestamps count as UTC. */
export function dayOf(ts: string | null | undefined): string {
  if (!ts) return "";
  let t = ts.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) t = t.replace(" ", "T") + "Z";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

const toDay = (s: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(s + "T00:00:00Z");
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) return null;
  return t / 86_400_000;
};
function gap(a: string, b: string): number | null {
  const da = toDay(a);
  const db = toDay(b);
  return da === null || db === null ? null : Math.abs(da - db);
}

function words(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const w of (text ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []) if (w.length >= 3 && !STOP_WORDS.has(w)) out.add(w);
  return out;
}

interface Ev {
  tool: string;
  id: string;
  date: string;
  milestone?: string;
}
interface Item {
  type: FlagKind;
  message: string;
  date: string;
}

const sessionDay = (s: SessionRow): string => dayOf(s.last_activity_at) || dayOf(s.ended_at) || dayOf(s.started_at);
const rowTool = (agent: string): string => AGENT_TOOL[agent] ?? agent;
const plural = (n: number) => (n === 1 ? "" : "s");
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function parallel(project: Project, mine: SessionRow[], cfg: FlagConfig): Item[] {
  const out: Item[] = [];
  const own = new Set(project.milestones.map((m) => m.id));
  for (const m of project.milestones) {
    const items: Ev[] = [];
    for (const s of mine) {
      const day = sessionDay(s);
      if ((s.milestone_ids_seen ?? []).includes(m.id) && own.has(m.id) && day)
        items.push({ tool: toolOf(s.agent), id: s.id, date: day, milestone: m.id });
    }
    for (const r of project.change_history) {
      // An Operator row is a person, not a tool, so it never pairs with a tool.
      const tags = [...r.text.matchAll(TAG_RE)].map((x) => x[1]);
      if (tags.includes(m.id) && r.agent !== "Operator" && toDay(r.date) !== null)
        items.push({ tool: rowTool(r.agent), id: "change-history:" + r.date, date: r.date, milestone: m.id });
    }
    const best = new Map<string, { rank: [number, number, string, string]; pair: [Ev, Ev]; gap: number }>();
    for (let i = 0; i < items.length; i++)
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        if (a.tool === b.tool) continue;
        const g = gap(a.date, b.date);
        if (g === null || g > cfg.parallel_days) continue;
        const pair = ([a, b] as [Ev, Ev]).sort((x, y) => cmp(x.tool, y.tool) || cmp(x.date, y.date) || cmp(x.id, y.id));
        const key = [a.tool, b.tool].sort().join("\u0000");
        const newest = a.date > b.date ? a.date : b.date;
        const rank: [number, number, string, string] = [g, -toDay(newest)!, pair[0].id, pair[1].id];
        const cur = best.get(key);
        if (!cur || rankLess(rank, cur.rank)) best.set(key, { rank, pair, gap: g });
      }
    for (const { pair, gap: g } of best.values()) {
      const newest = pair[0].date > pair[1].date ? pair[0].date : pair[1].date;
      out.push({
        type: "parallel_work",
        date: newest,
        message:
          `${toolLabel(pair[0].tool)} and ${toolLabel(pair[1].tool)} both have evidence on ${m.id} ` +
          `within ${g} day${plural(g)} (${pair[0].date}, ${pair[1].date}).`,
      });
    }
  }
  return out;
}

function rankLess(a: [number, number, string, string], b: [number, number, string, string]): boolean {
  return (a[0] - b[0] || a[1] - b[1] || cmp(a[2], b[2]) || cmp(a[3], b[3])) < 0;
}

/**
 * Two-decimal formatting as Python prints it. toFixed rounds by the exact binary value,
 * as Python does, except on an exact tie (a multiple of 1/8 that is not of 1/4), where
 * Python rounds half to even and toFixed rounds up.
 */
function fixed2(x: number): string {
  const e = x * 8;
  if (Number.isInteger(e) && Math.abs(e) % 2 === 1) {
    const scaled = x * 100; // exact: x is k/8
    const lo = Math.floor(scaled);
    return ((lo % 2 === 0 ? lo : lo + 1) / 100).toFixed(2);
  }
  return x.toFixed(2);
}

function repeat(mine: SessionRow[], cfg: FlagConfig): Item[] {
  const rows: { day: string; s: SessionRow; tool: string; w: Set<string> }[] = [];
  for (const s of mine) {
    const day = dayOf(s.started_at) || sessionDay(s);
    const w = words(s.title);
    if (day && w.size >= MIN_PROMPT_WORDS) rows.push({ day, s, tool: toolOf(s.agent), w });
  }
  rows.sort((a, b) => cmp(a.day, b.day) || cmp(a.tool, b.tool) || cmp(a.s.id, b.s.id));
  const out: Item[] = [];
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i]!;
    for (const b of rows.slice(i + 1)) {
      const g = gap(a.day, b.day);
      if (g === null) continue;
      if (g > cfg.repeat_days) break;
      if (a.tool === b.tool) continue;
      let inter = 0;
      for (const w of a.w) if (b.w.has(w)) inter++;
      const union = a.w.size + b.w.size - inter;
      const score = union ? inter / union : 0;
      if (score < REPEAT_JACCARD) continue;
      out.push({
        type: "repeat_start",
        date: a.day > b.day ? a.day : b.day,
        message:
          `${toolLabel(a.tool)} and ${toolLabel(b.tool)} started similar work on ${a.day} and ${b.day} ` +
          `(prompt overlap ${fixed2(score)}).`,
      });
    }
  }
  return out;
}

function drift(mine: SessionRow[], project: Project, cfg: FlagConfig): Item[] {
  const dated = mine.map((s) => ({ d: sessionDay(s), s })).filter((r) => r.d);
  if (!dated.length) return [];
  const key = (r: { d: string; s: SessionRow }) => [r.d, toolOf(r.s.agent), r.s.id] as const;
  const newest = dated.reduce((x, y) => {
    const kx = key(x);
    const ky = key(y);
    return (cmp(ky[0], kx[0]) || cmp(ky[1], kx[1]) || cmp(ky[2], kx[2])) > 0 ? y : x;
  });
  const rows = project.change_history.filter((r) => toDay(r.date) !== null);
  if (!rows.length)
    return [{ type: "state_drift", date: newest.d, message: `Sessions through ${newest.d} exist but Change History has no rows.` }];
  const last = rows.reduce((x, y) => (y.date > x.date ? y : x));
  const g = gap(newest.d, last.date);
  if (g === null || newest.d <= last.date || g < cfg.drift_days) return [];
  return [{
    type: "state_drift",
    date: newest.d,
    message: `Sessions through ${newest.d} are ${g} days newer than the last Change History row (${last.date}).`,
  }];
}

/**
 * Flags for one project, newest first. `sessions` are the sessions already matched to
 * this project. Archived projects give none. `today` is accepted for call-site
 * symmetry; no rule reads it (every rule compares dates found in the data).
 */
export function computeFlags(project: Project, sessions: SessionRow[], today: string, cfg: FlagConfig): Flag[] {
  void today;
  if (project.status === "archived") return [];
  const items = [...parallel(project, sessions, cfg), ...repeat(sessions, cfg), ...drift(sessions, project, cfg)];
  items.sort((a, b) => cmp(a.type, b.type) || cmp(a.message, b.message));
  items.sort((a, b) => cmp(b.date, a.date));
  return items.map((f) => ({ project: project.slug, kind: f.type, detail: f.message }));
}
