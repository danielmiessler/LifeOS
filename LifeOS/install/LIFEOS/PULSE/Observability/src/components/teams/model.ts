/**
 * The Teams tab's data contract and the pure helpers that turn it into words.
 *
 * The shapes come from the Team track's one type file (LIFEOS/TOOLS/lib/TeamTypes.ts), imported as types only so
 * nothing from outside the dashboard is bundled. Everything here is pure: no React, no fetch, so the component test
 * can exercise it directly. Team ISA: LIFEOS/AGENTS/ISA.md (F2, F5) (maintainer-side; not in the public release).
 */

import { withAlpha } from "@/lib/themes";
import type {
  Decision,
  MemberState,
  MemberView,
  Race,
  RaceArm,
  TeamMessage,
  TeamView,
  VendorRun,
} from "../../../../../TOOLS/lib/TeamTypes";

export type { Decision, MemberState, MemberView, Race, RaceArm, TeamMessage, TeamView, VendorRun };

/** One criterion of the run's ISA. Optional on the wire: the tab draws a plain bar when the view lacks it. */
export interface CriterionItem {
  id: string;
  text: string;
  /** Closed: ticked and carrying an evidence stub. */
  checked: boolean;
  feature: string | null;
  /** Ticked in the ISA, with or without evidence. */
  ticked?: boolean;
}

export interface TeamAlert {
  kind: string;
  detail: string;
}

/**
 * Which kind of work a view draws. "team": an agent-team run (Team Development, `/api/teams`). "native": a regular
 * session and the agents it spawned (Development, `/api/dev`, Pulse ISA F26), drawn by the same components.
 */
export type Track = "team" | "native";

/** On a Native view a line is a brief (the session handing an agent its task) or a hand-back (the agent's result). */
export type MessageKind = "brief" | "handback";

/** A member as the wire carries it: a Native view's workflow lane agent names its workflow run (`wf_…`). */
export type MemberWire = MemberView & { workflow?: string };

export type MessageWire = TeamMessage & { kind?: MessageKind };

/** A Native view records an answer given in the terminal as `via: "terminal"`. */
export type DecisionWire = Omit<Decision, "via"> & { via: Decision["via"] | "terminal" };

/**
 * The view as the tab reads it. `alerts`, `criteria.items` and `recordHealth` arrived in later engineer builds and
 * stay optional here so an older daemon's view still draws. `run.track` says which tab's words apply.
 */
export type TeamViewWire = Omit<TeamView, "criteria" | "alerts" | "recordHealth" | "run" | "members" | "messages" | "decisions"> & {
  run: Omit<TeamView["run"], "track"> & { track: Track };
  members: MemberWire[];
  messages: MessageWire[];
  decisions: DecisionWire[];
  /** `ticked` is the IsaClaims count, served beside `checked` (closed with evidence) since 2026-11-17 (ISC-606). */
  criteria: { checked: number; total: number; ticked?: number; items?: CriterionItem[] } | null;
  alerts?: TeamAlert[];
  recordHealth?: { status: string; files: string[] };
};

/** True for a regular session's view (the Development tab); false for a team run. */
export function isNative(view: { run: { track: string } }): boolean {
  return view.run.track === "native";
}

/**
 * A race as `GET /api/teams/races` serves it: `Race` plus the scoring context (Team ISA ISC-39 to ISC-41).
 * Fields are optional here so a record from before scoring, or an older daemon, still draws.
 */
export type RaceArmWire = RaceArm & {
  /** Fresh tokens per raw model id; `{}` before scoring. */
  modelMix?: Record<string, number>;
  /** Roster names whose work ran outside Claude, so `tokens` leaves them out; `[]` means all counted. */
  uncounted?: string[];
  /** Team arm only: the lead's share of `tokens`. */
  leadTokens?: number | null;
  /** Files the arm wrote outside its worktree: the evidence behind `contaminated`. */
  outsideWrites?: string[];
  contaminated?: boolean | null;
};
export type RaceWire = Omit<Race, "arms"> & {
  arms: [RaceArmWire, RaceArmWire];
  /** ISO time the race was scored; null means waiting for a score. */
  scored?: string | null;
  /** Whether both arms ran at the same time; null until scored. */
  simultaneous?: boolean | null;
  /** Races of this same ask on disk, this one included. */
  askRaces?: number;
  checksHash?: string;
};

/** One row of the run list. */
export interface RunSummary {
  id: string;
  title: string;
  ask: string;
  started: string;
  ended: string | null;
  members: number | null;
  messages: number | null;
  criteria: CriteriaCount | null;
  /** Roster colors in roster order, for the run picker's swatches. */
  colors: string[];
  /** Set when the list says outright whether the run is live (`/api/dev`); otherwise live means not ended. */
  live?: boolean;
  /** Agents working now, when the list carries member states (`/api/dev`). */
  working?: number;
  /** When the run last wrote anything, when the list says (`/api/dev`); the rest list orders by it. */
  lastActive?: string | null;
}

/** Whether a run in the list is live: the list's own word when it gives one, else not ended. */
export function summaryLive(r: Pick<RunSummary, "live" | "ended">): boolean {
  return typeof r.live === "boolean" ? r.live : r.ended === null;
}

/** When a run last moved, for ordering: its `lastActive` when the list gives one, else when it ended, else when it started. */
export function runRecency(r: Pick<RunSummary, "started" | "ended" | "lastActive">): number {
  return Date.parse(r.lastActive ?? r.ended ?? r.started) || 0;
}

/** The runs a tab's list is made of, in two parts (ISC-740, ISC-741, ISC-743, ISC-748). */
export interface RunSplit<R> {
  /** What the row draws, in the order given: live runs, plus the run on screen, never more than the cap. */
  drawn: R[];
  /** Every other run, live runs first, newest first within the live and within the finished: the collapsed list behind the one control, whose count is `rest.length`. */
  rest: R[];
  /** How many of `rest` are live (they lead it): the control says so (ISC-752). */
  restLive: number;
}

/**
 * Splits a run list into what the one row draws and what waits behind the collapsed control.
 *
 * `runs` is in the order the tab draws them (the Team tab: newest first; the Native tab: `orderDevRuns`, sessions with
 * agents first). The row draws the run on screen first, live or finished, then live runs in that order until it holds
 * `cap` entries (a cap under one reads as one, so the run on screen always has its place). A finished run is drawn
 * only as the run on screen; a live run past the cap waits behind the control too, ahead of the finished ones (ISC-748,
 * ISC-752), and `restLive` counts them. Nothing is dropped: `drawn` and
 * `rest` together hold every run once.
 */
export function splitRuns<R extends Pick<RunSummary, "id" | "started" | "ended" | "live" | "lastActive">>(runs: R[], active: string | null, cap: number): RunSplit<R> {
  const room = Math.max(1, Math.floor(cap) || 1);
  const keep = new Set<string>();
  if (active !== null && runs.some((r) => r.id === active)) keep.add(active);
  for (const r of runs) {
    if (keep.size >= room) break;
    if (summaryLive(r)) keep.add(r.id);
  }
  const rest = runs
    .filter((r) => !keep.has(r.id))
    .sort((a, b) => Number(summaryLive(b)) - Number(summaryLive(a)) || runRecency(b) - runRecency(a));
  return { drawn: runs.filter((r) => keep.has(r.id)), rest, restLive: rest.filter(summaryLive).length };
}

/**
 * The run a tab opens on while nothing on it is picked (ISC-742): the first live run of the list, else its first run.
 * `runs` is in the order the tab draws them, so on the Team tab that is the newest live run, else the newest run.
 */
export function defaultRun<R extends Pick<RunSummary, "ended" | "live">>(runs: R[]): R | null {
  return runs.find(summaryLive) ?? runs[0] ?? null;
}

function colorsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((m) => (isRecord(m) && typeof m.color === "string" ? [m.color] : []));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True when a value carries the parts of a TeamView the tab draws. */
export function isTeamView(v: unknown): v is TeamViewWire {
  if (!isRecord(v) || !isRecord(v.run) || !isRecord(v.totals)) return false;
  return (
    typeof v.run.id === "string" &&
    Array.isArray(v.run.roster) &&
    Array.isArray(v.members) &&
    Array.isArray(v.messages) &&
    Array.isArray(v.rooms) &&
    Array.isArray(v.decisions)
  );
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A list's criteria count: `checked` (closed with evidence), and `ticked` (the IsaClaims count) when the list carries it. */
export type CriteriaCount = { checked: number; total: number; ticked?: number };

export function criteriaOf(v: unknown): CriteriaCount | null {
  if (!isRecord(v)) return null;
  const checked = num(v.checked);
  const total = num(v.total);
  const ticked = num(v.ticked);
  if (checked === null || total === null) return null;
  return ticked === null ? { checked, total } : { checked, total, ticked };
}

/**
 * A picker chip's criteria count (ISC-606): ticked over total, the count every other surface of /agents shows for
 * the same ISA. A list from before `ticked` arrived has only `checked` to give.
 */
export function criteriaChip(c: CriteriaCount): string {
  return `${c.ticked ?? c.checked}/${c.total} criteria`;
}

/**
 * Read the run list from whatever `/api/teams` returns: `{ runs: [...] }` or a bare array, each item either a
 * summary or a whole TeamView. Items without an id are dropped. Order is kept (the API sends newest first);
 * when every item has a start time the list is re-sorted newest first so a misordered body still reads right.
 */
export function parseRunList(body: unknown): RunSummary[] {
  const raw: unknown[] = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.runs) ? body.runs : [];
  const out: RunSummary[] = [];
  for (const item of raw) {
    if (isTeamView(item)) {
      out.push({
        id: item.run.id,
        title: item.run.title,
        ask: item.run.ask,
        started: item.run.started,
        ended: item.run.ended,
        members: item.members.length,
        messages: item.messages.length,
        criteria: criteriaOf(item.criteria),
        colors: item.run.roster.map((r) => r.color),
      });
      continue;
    }
    if (!isRecord(item)) continue;
    const src = isRecord(item.run) ? item.run : item;
    if (typeof src.id !== "string" || !src.id) continue;
    out.push({
      id: src.id,
      title: typeof src.title === "string" && src.title ? src.title : humanizeSlug(src.id),
      ask: typeof src.ask === "string" ? src.ask : "",
      started: typeof src.started === "string" ? src.started : "",
      ended: typeof src.ended === "string" ? src.ended : null,
      members: num(item.members) ?? (Array.isArray(item.members) ? item.members.length : null),
      messages: num(item.messages) ?? (Array.isArray(item.messages) ? item.messages.length : null),
      criteria: criteriaOf(item.criteria),
      colors: colorsOf(item.members).length ? colorsOf(item.members) : colorsOf(src.roster),
    });
  }
  if (out.every((r) => r.started)) out.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  return out;
}

/** Read the race list from `{ races: [...] }` or a bare array; anything without two arms is dropped. */
export function parseRaceList(body: unknown): RaceWire[] {
  const raw: unknown[] = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.races) ? body.races : [];
  return raw.filter((r): r is RaceWire => isRecord(r) && typeof r.id === "string" && Array.isArray(r.arms) && r.arms.length === 2);
}

/* ── words ── */

/** "tr_20310101-1200-orchard-map" → "Orchard Map"; "data-contract" → "Data Contract". Never shows a raw slug. */
export function humanizeSlug(slug: string): string {
  const core = slug.replace(/^(tr|rc)_\d{8}-\d{4}-/, "");
  const words = core.split(/[-_\s]+/).filter(Boolean);
  if (words.length === 0) return "Untitled";
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** A roster name as a label: "lead" → "Lead", "engineer" → "Engineer", "ux-writer" → "Ux Writer". */
export function memberLabel(name: string): string {
  return humanizeSlug(name);
}

/**
 * A member's name as drawn on a view of this track (ISC-613). A regular session is one session doing its own work
 * that sometimes hands a piece to an agent, not a lead with workers: its main session (id "lead" on the wire, kept
 * as the id) is drawn as "Session". On a team the lead stays the lead.
 */
export function nameLabel(name: string, track: Track): string {
  return track === "native" && name === "lead" ? "Session" : memberLabel(name);
}

const STATE_LABEL: Record<MemberState, string> = {
  "not-started": "Not started",
  working: "Working",
  idle: "Idle",
  stalled: "Stalled",
  done: "Done",
};

export function stateLabel(state: MemberState): string {
  return STATE_LABEL[state] ?? humanizeSlug(state);
}

/**
 * A model id as people say it: "claude-opus-5-5" → "Opus 5.5", "claude-sonnet-5-5[1m]" → "Sonnet 5.5",
 * "gpt-5.2-codex" → "GPT 5.2 Codex". Unknown shapes are title-cased, never shown raw.
 */
export function modelLabel(model: string | null): string {
  if (!model) return "Not known";
  const bare = model.replace(/\[.*?\]$/, "").replace(/^(anthropic\/|us\.anthropic\.)/, "");
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(bare);
  if (claude) {
    const family = claude[1].charAt(0).toUpperCase() + claude[1].slice(1);
    const minor = claude[3] && claude[3].length <= 2 ? `.${claude[3]}` : "";
    return `${family} ${claude[2]}${minor}`;
  }
  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/.exec(bare);
  if (gpt) return `GPT ${gpt[1]}${gpt[2] ? ` ${humanizeSlug(gpt[2])}` : ""}`;
  return humanizeSlug(bare);
}

/** 0 → "0", 950 → "950", 12_400 → "12.4K", 3_200_000 → "3.2M". */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "")}M`;
}

/** The colour a vendor run's verdict reads in: success is ok, an error or timeout a warning, anything else neutral. */
export function verdictTone(verdict: string): string {
  if (verdict === "success") return "var(--ok)";
  if (verdict === "error" || verdict === "timeout") return "var(--flare)";
  return "var(--ash)";
}

/** 45_000 → "45s", 754_000 → "12m 34s", 7_380_000 → "2h 3m". */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** Time since an ISO stamp, short: "now", "40s ago", "12m ago", "3h ago", "2d ago". */
export function fmtAgo(iso: string | null, now: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 5) return "now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** Clock time of an ISO stamp, 24-hour, in the viewer's zone. */
export function fmtClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A tool name as a phrase: "Bash" → "Bash", "SendMessage" → "Send Message", "mcp__x__read_page" → "Read Page". */
export function toolLabel(name: string): string {
  const last = name.includes("__") ? name.split("__").pop() ?? name : name;
  return humanizeSlug(last.replace(/([a-z])([A-Z])/g, "$1 $2"));
}

/* ── message text → segments with criteria and file chips ── */

export type Segment =
  | { kind: "text"; text: string }
  | { kind: "criterion"; text: string }
  | { kind: "file"; text: string; path: string }
  | { kind: "code"; text: string };

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Split a message's full text into plain runs plus chips for criterion ids (ISC-12), the files the message
 * references (matched by full path or basename) and `inline code`. Concatenating every segment's text gives
 * back the original text exactly, so nothing the agent wrote is lost.
 */
export function segmentText(text: string, files: string[]): Segment[] {
  const fileKeys = new Map<string, string>();
  for (const f of files) {
    fileKeys.set(f, f);
    const b = basename(f);
    if (b.length >= 4 && !fileKeys.has(b)) fileKeys.set(b, f);
  }
  const fileAlts = [...fileKeys.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
  const parts = ["`[^`\\n]+`", "\\bISC-\\d+\\b"];
  if (fileAlts.length) parts.push(fileAlts.join("|"));
  const re = new RegExp(parts.join("|"), "g");
  const out: Segment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    const tok = m[0];
    if (tok.startsWith("`")) out.push({ kind: "code", text: tok });
    else if (/^ISC-\d+$/.test(tok)) out.push({ kind: "criterion", text: tok });
    else out.push({ kind: "file", text: tok, path: fileKeys.get(tok) ?? tok });
    last = at + tok.length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/* ── links between members ── */

export interface Link {
  /** Sorted pair key, "designer|lead". */
  key: string;
  a: string;
  b: string;
  /** Messages a → b and b → a. */
  ab: number;
  ba: number;
  last: string | null;
}

/** Every pair of members that exchanged at least one message, with counts per direction. */
export function linksOf(messages: TeamMessage[]): Link[] {
  const map = new Map<string, Link>();
  for (const m of messages) {
    if (!m.from || !m.to || m.from === m.to) continue;
    const [a, b] = [m.from, m.to].sort();
    const key = `${a}|${b}`;
    const link = map.get(key) ?? { key, a, b, ab: 0, ba: 0, last: null };
    if (m.from === a) link.ab += 1;
    else link.ba += 1;
    if (!link.last || Date.parse(m.at) > Date.parse(link.last)) link.last = m.at;
    map.set(key, link);
  }
  return [...map.values()];
}

/** Criterion ids the team talked about, with who mentioned each and how often, most-mentioned first. */
export function criteriaTalk(messages: TeamMessage[]): Array<{ id: string; count: number; by: string[] }> {
  const map = new Map<string, { id: string; count: number; by: Set<string> }>();
  for (const m of messages) {
    const ids = new Set([...(m.refs?.criteria ?? []), ...(m.text.match(/\bISC-\d+\b/g) ?? [])]);
    for (const id of ids) {
      const row = map.get(id) ?? { id, count: 0, by: new Set<string>() };
      row.count += 1;
      row.by.add(m.from);
      map.set(id, row);
    }
  }
  const idNum = (id: string) => Number(id.replace(/\D/g, "")) || 0;
  return [...map.values()]
    .map((r) => ({ id: r.id, count: r.count, by: [...r.by] }))
    .sort((x, y) => y.count - x.count || idNum(x.id) - idNum(y.id));
}

/** The color of a roster name, or the dashboard's muted ink when the name is not on the roster. */
export function colorOf(view: Pick<TeamView, "run">, name: string): string {
  return view.run.roster.find((r) => r.name === name)?.color ?? "var(--ash)";
}

/** Any CSS colour (a hex or a theme var) with an alpha, for tints. */
export function alpha(color: string, a: number): string {
  return withAlpha(color, a);
}

/** The plain sentence a teams route refused with (`{ error }`), else the error's own message. */
export function errorText(e: Error): string {
  const body = (e as Error & { body?: unknown }).body;
  if (typeof body === "string" && body.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error) return parsed.error;
    } catch {
      // Not JSON after all: fall through to the error's own message.
    }
  }
  return e.message;
}

/* ── the stage fold ── */

/** The stage shows at most this many cards, the lead's included; the rest fold behind a count (Pulse ISA ISC-594). */
export const STAGE_CARDS = 12;

type StageMember = Pick<MemberView, "name" | "role" | "state" | "lastActive" | "started">;

const busy = (m: StageMember) => m.state === "working" || m.state === "stalled";
const lastSeen = (m: StageMember) => Date.parse(m.lastActive ?? m.started ?? "") || 0;

/**
 * Split the members into the lead, the crew drawn as cards and the crew folded behind a count. Nothing folds while
 * the crew fits. Past the cap, agents that are working or stalled are kept first, then the most recently active.
 * The kept cards read busy first, then in spawn order, so a poll that moves a timestamp never reshuffles them.
 * The folded agents come back most recently active first.
 */
export function foldStage<M extends StageMember>(members: M[], cap: number = STAGE_CARDS): { lead: M | null; shown: M[]; folded: M[] } {
  const lead = members.find((m) => m.role === "lead") ?? null;
  const crew = members.filter((m) => m !== lead);
  const room = Math.max(0, cap - (lead ? 1 : 0));
  if (crew.length <= room) return { lead, shown: crew, folded: [] };
  const ranked = crew
    .map((m, i) => ({ m, i }))
    .sort((a, b) => Number(busy(b.m)) - Number(busy(a.m)) || lastSeen(b.m) - lastSeen(a.m) || a.i - b.i);
  const kept = new Set(ranked.slice(0, room).map((x) => x.m));
  const shown = [...crew.filter((m) => kept.has(m) && busy(m)), ...crew.filter((m) => kept.has(m) && !busy(m))];
  return { lead, shown, folded: ranked.slice(room).map((x) => x.m) };
}

/**
 * The members that get a lane of their own on the tape: the lead and the stage's cards, plus a followed agent from
 * the fold (ISC-603), so following one always shows its line. Undefined when nothing folds: every member has a lane.
 */
export function tapeLanes<M extends StageMember>(members: M[], focus: string | null): string[] | undefined {
  const { lead, shown, folded } = foldStage(members);
  if (folded.length === 0) return undefined;
  const lanes = [...(lead ? [lead.name] : []), ...shown.map((m) => m.name)];
  if (focus && folded.some((m) => m.name === focus)) lanes.push(focus);
  return lanes;
}

/**
 * Split each label into a head that may truncate and a tail that never does, the tail being the fewest last words
 * that no other label ends with (ISC-604). "Review group A" beside "Review group B" keeps "A" and "B" visible.
 * "Lane A 1" beside "Lane B 1" keeps "A 1" and "B 1". Equal labels fall back to a position mark.
 */
export function foldLabelParts(labels: string[]): Array<{ head: string; tail: string }> {
  const words = labels.map((l) => l.split(/\s+/).filter(Boolean));
  const tailOf = (i: number, k: number) => words[i].slice(-k).join(" ");
  return labels.map((label, i) => {
    for (let k = 1; k <= words[i].length; k++) {
      const tail = tailOf(i, k);
      if (labels.every((_, j) => j === i || tailOf(j, k) !== tail)) return { head: words[i].slice(0, -k).join(" "), tail };
    }
    return { head: label, tail: `#${i + 1}` };
  });
}

/** Folded agents grouped by the workflow run they belong to (agents spawned directly come first, as "Direct"). */
export function groupByWorkflow<M extends { workflow?: string }>(members: M[]): Array<{ workflow: string | null; members: M[] }> {
  const groups = new Map<string | null, M[]>();
  for (const m of members) {
    const key = m.workflow ?? null;
    const g = groups.get(key);
    if (g) g.push(m);
    else groups.set(key, [m]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : 0))
    .map(([workflow, ms]) => ({ workflow, members: ms }));
}

/** Arm label for a race column. */
export function trackLabel(track: RaceArm["track"]): string {
  return track === "team" ? "Team track" : "Native track";
}
