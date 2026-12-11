/**
 * The Activity tab's model (Pulse ISA F41: ISC-763 to ISC-766). Pure functions only, so the tests drive them with
 * fixtures and the view stays a drawing of what these return.
 *
 *   events  /api/events/recent rows (tool-activity, tool-failure, subagent, voice), merged across polls
 *   ->      calls: one per tool call in the window, credited to its agent's lane, coloured by tool family
 *   ->      lanes: one per agent with a call in the window, grouped under the session that ran it
 *   ->      summary: agents active, calls a minute, failures, each counted from the calls in the window
 *
 * Colours: lanes and tool families are data series, so both take their colours from the theme's series palette
 * (src/lib/halo-series.ts), never a literal. Status (failed, now) uses the role tokens --flare and --hand.
 */

import { seriesColor } from "@/lib/halo-series";
import { actorOf, callSummary, isToolCall, outcomeOf, type ActivityEvent } from "@/lib/activity-attribution";

// ─── Tool families ───

export type Family = "shell" | "read" | "edit" | "search" | "web" | "agent" | "other";

export interface FamilySpec {
  id: Family;
  label: string;
  color: string;
}

/**
 * The seven families, each on its own series slot. Slot 1 (the halo white) is left for lanes, and "other" takes the
 * quiet ash slot so the named families carry the colour.
 */
export const FAMILIES: readonly FamilySpec[] = [
  { id: "shell", label: "Shell", color: seriesColor(1) },
  { id: "read", label: "Read", color: seriesColor(2) },
  { id: "edit", label: "Edit and write", color: seriesColor(3) },
  { id: "search", label: "Search", color: seriesColor(5) },
  { id: "web", label: "Web", color: seriesColor(4) },
  { id: "agent", label: "Agent spawn", color: seriesColor(6) },
  { id: "other", label: "Other", color: seriesColor(7) },
];

const FAMILY_BY_ID = new Map(FAMILIES.map((f) => [f.id, f]));
export const familySpec = (f: Family): FamilySpec => FAMILY_BY_ID.get(f) ?? FAMILIES[FAMILIES.length - 1];

const SHELL = new Set(["Bash", "BashOutput", "KillShell", "KillBash", "REPL", "PowerShell", "Monitor"]);
const READ = new Set(["Read", "NotebookRead", "LS", "ReadMcpResourceTool", "ListMcpResourcesTool"]);
const EDIT = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SEARCH = new Set(["Grep", "Glob", "ToolSearch", "LSP"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
const AGENT = new Set(["Agent", "Task", "Workflow"]);

/** The family a tool belongs to, by its name. An MCP tool that browses or fetches is web; anything unnamed is other. */
export function toolFamily(tool: string): Family {
  if (SHELL.has(tool)) return "shell";
  if (READ.has(tool)) return "read";
  if (EDIT.has(tool)) return "edit";
  if (SEARCH.has(tool)) return "search";
  if (WEB.has(tool)) return "web";
  if (AGENT.has(tool)) return "agent";
  if (/^mcp__/.test(tool) && /(browser|chrome|fetch|web|scrape|crawl)/i.test(tool)) return "web";
  return "other";
}

// ─── Secret masking ───

const MASK = "••••••";

/**
 * Secret-shaped text masked before it is drawn: vendor keys and tokens keep a short prefix so the kind still reads,
 * `key=value` pairs keep the key, and private key blocks go whole. Paths, ids and hashes are left alone.
 */
export function maskSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, `[private key ${MASK}]`)
    .replace(/\b(sk-ant-|sk-proj-|sk-|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|hf_|pk_live_|sk_live_|rk_live_|whsec_|npm_|pypi-)[A-Za-z0-9_\-]{8,}/g, (_m, p: string) => `${p}${MASK}`)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, `eyJ${MASK}`)
    .replace(/\b(Bearer|Basic|token)(\s+)[A-Za-z0-9._~+\/=-]{12,}/gi, (_m, k: string, s: string) => `${k}${s}${MASK}`)
    .replace(
      /\b([A-Za-z_]*(?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|auth|credential|private[_-]?key)[A-Za-z_]*)(["']?\s*[:=]\s*["']?)([^\s"'&,;]{6,})/gi,
      (_m, k: string, sep: string) => `${k}${sep}${MASK}`,
    )
    .replace(/\b(?=[A-Za-z0-9_\-]{32,}\b)(?=[A-Za-z0-9_\-]*[A-Z])(?=[A-Za-z0-9_\-]*[a-z])(?=[A-Za-z0-9_\-]*\d)[A-Za-z0-9_\-]{32,}\b/g, MASK);
}

// ─── Events in, calls out ───

/** One row of /api/events/recent, as the route serves it. Only the fields Activity reads are named. */
export interface RawEvent {
  timestamp?: string | number;
  session_id?: string;
  source?: string;
  type?: string;
  [key: string]: unknown;
}

export interface Call {
  id: string;
  at: number;
  tool: string;
  family: Family;
  /** One line of what the call did (its command, path, pattern or url), masked. */
  summary: string;
  failed: boolean;
  /** The failure text, masked; null for a call that succeeded. */
  error: string | null;
  laneKey: string;
  sessionId: string;
  kind: "main" | "subagent";
  agentId: string | null;
  agentName: string | null;
  agentType: string | null;
  /** The session's work title, carried by a main-session call when the route knows it. */
  sessionTitle: string | null;
  model: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function timeOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** djb2, base 36: a stable id for an event across polls. */
function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** A stable key for any event, so the same row from two polls is held once. */
export function eventKey(e: RawEvent): string {
  return hash([e.timestamp, e.session_id, e.source, e.type, e.tool_name, e.agent_id, e.subagent_id, e.tool_input_preview, e.message].map((v) => String(v ?? "")).join("|"));
}

const SUMMARY_MAX = 600;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The call's one line of input (its command, path, pattern or url); an empty input ("{}") is no line at all. */
function inputLine(preview: unknown): string {
  if (typeof preview !== "string" || /^\s*\{\s*\}\s*$/.test(preview)) return "";
  return callSummary({ tool_input_preview: preview }, SUMMARY_MAX);
}

/**
 * A tool call or failure becomes a Call credited to its actor (the session or subagent the route stamped, else the one
 * the hook's ids name); every other row (voice, a subagent start or stop) is null.
 */
export function toCall(e: RawEvent): Call | null {
  const ev = e as unknown as ActivityEvent;
  if (!isToolCall(ev)) return null;
  const tool = str(e.tool_name);
  const at = timeOf(e.timestamp);
  if (!tool || at === null) return null;
  const actor = actorOf({ ...ev, session_id: str(e.session_id) ?? "no-session" });
  if (!actor) return null;
  const failed = outcomeOf(ev) === "failed";
  const error = failed ? str(e.error) : null;
  return {
    id: eventKey(e),
    at,
    tool,
    family: toolFamily(tool),
    summary: clip(maskSecrets(inputLine(e.tool_input_preview)), SUMMARY_MAX),
    failed,
    error: failed ? clip(maskSecrets(error ?? "Failed"), SUMMARY_MAX) : null,
    laneKey: actor.key,
    sessionId: actor.sessionId,
    kind: actor.kind === "session" ? "main" : "subagent",
    agentId: actor.agentId,
    agentName: actor.kind === "subagent" ? actor.name : null,
    agentType: actor.agentType,
    sessionTitle: actor.kind === "session" ? actor.title : null,
    model: actor.model,
  };
}

/**
 * Fold a poll into what is held: new rows join, rows older than keepMs before now leave, and the newest maxRows stay.
 * The route returns only its latest rows, so holding them across polls is what lets a longer window fill.
 */
export function mergeEvents(held: ReadonlyMap<string, RawEvent>, incoming: readonly RawEvent[], now: number, keepMs: number, maxRows = 4000): Map<string, RawEvent> {
  const next = new Map(held);
  for (const e of incoming) next.set(eventKey(e), e);
  const rows = [...next.entries()].map(([k, e]) => [k, e, timeOf(e.timestamp) ?? 0] as const);
  // Pruned against the newest row held (never past now), so a quiet hour still keeps the last burst of work to show.
  const newest = rows.reduce((n, r) => Math.max(n, r[2]), 0);
  const cutoff = Math.min(now, newest || now) - keepMs;
  const kept = rows
    .filter(([, , t]) => t >= cutoff)
    .sort((a, b) => b[2] - a[2])
    .slice(0, maxRows);
  return new Map(kept.map(([k, e]) => [k, e]));
}

/** What the Activity tab holds across polls, and whether the poll it last folded in was the shipped sample. */
export interface Held {
  rows: Map<string, RawEvent>;
  sampled: boolean;
}

export const NOTHING_HELD: Held = { rows: new Map(), sampled: false };

/**
 * Fold one poll into what is held (Pulse ISA F67). A sampled poll is drawn exactly as it came and never merged: its rows
 * are the shipped sample, not activity to accumulate. The first poll after the sample leaves starts from nothing held, so
 * none of the sample's rows stays beside the reader's first real event.
 */
export function holdPoll(prev: Held, incoming: readonly RawEvent[], sampled: boolean, now: number, keepMs: number): Held {
  if (sampled) return { rows: new Map(incoming.map((e) => [eventKey(e), e] as const)), sampled: true };
  return { rows: mergeEvents(prev.sampled ? new Map() : prev.rows, incoming, now, keepMs), sampled: false };
}

// ─── Windows and the time axis ───

export type WindowId = "5m" | "15m" | "60m";
export const WINDOWS: readonly { id: WindowId; label: string; ms: number; tickMs: number }[] = [
  { id: "5m", label: "5 min", ms: 5 * 60_000, tickMs: 60_000 },
  { id: "15m", label: "15 min", ms: 15 * 60_000, tickMs: 3 * 60_000 },
  { id: "60m", label: "1 hour", ms: 60 * 60_000, tickMs: 10 * 60_000 },
];
export const windowSpec = (id: WindowId) => WINDOWS.find((w) => w.id === id) ?? WINDOWS[0];

/**
 * Where the windows end. Now, while any call falls inside the longest window; when nothing has happened for that long,
 * the newest call, so a quiet system shows its last burst of work (labelled with its time) instead of an empty chart.
 */
export function activityEnd(times: readonly number[], now: number): number {
  const longest = WINDOWS[WINDOWS.length - 1].ms;
  const newest = times.reduce((n, t) => (t <= now + CLOCK_SLACK_MS ? Math.max(n, t) : n), Number.NEGATIVE_INFINITY);
  return newest === Number.NEGATIVE_INFINITY || newest > now - longest ? now : newest;
}

/** The first window, shortest first, that holds any call; the shortest when none does. Opening view only. */
export function autoWindow(events: readonly RawEvent[], now: number): WindowId {
  const times = events.map(toCall).filter((c): c is Call => c !== null).map((c) => c.at);
  const end = activityEnd(times, now);
  for (const w of WINDOWS) if (times.some((t) => t > end - w.ms && t <= end + CLOCK_SLACK_MS)) return w.id;
  return WINDOWS[0].id;
}

/** A call stamped this far in the future (clock skew between writers) still counts as now. */
const CLOCK_SLACK_MS = 5_000;

export interface Tick {
  at: number;
  /** 0 at the window's left edge, 1 at now. */
  x: number;
  label: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
export const clockLabel = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const clockLabelSeconds = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/** How long ago, short: "now" under 15 s, then 40s, 3m, 2h. */
export function ago(t: number, now: number): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 15) return "now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/** Within this long of now a lane's last call reads as what it is doing now. */
export const NOW_MS = 15_000;

// ─── Lanes ───

export interface Lane {
  key: string;
  sessionId: string;
  kind: "main" | "subagent";
  name: string;
  /** A subagent's type (general-purpose, Explore, workflow-subagent); null for a main session. */
  agentType: string | null;
  model: string | null;
  /** Series slot, 0-based; the first eight lanes on screen never share one. */
  slot: number;
  color: string;
  calls: number;
  failures: number;
  families: Record<Family, number>;
  first: number;
  last: Call;
}

export interface SessionGroup {
  sessionId: string;
  title: string;
  lanes: Lane[];
  calls: number;
}

export interface Bucket {
  start: number;
  counts: Record<Family, number>;
  failures: number;
  total: number;
}

export interface Summary {
  /** Agents with a call in the window. */
  agents: number;
  sessions: number;
  calls: number;
  /** Calls in the window over the window's minutes. */
  perMinute: number;
  failures: number;
}

export interface ActivityModel {
  window: WindowId;
  windowMs: number;
  start: number;
  /** The window's right edge: now, or the newest call when nothing happened in the last hour (see activityEnd). */
  now: number;
  /** The wall clock the model was built at; equal to now while the system is live. */
  clock: number;
  live: boolean;
  /** Oldest first. */
  calls: Call[];
  groups: SessionGroup[];
  /** Every lane in drawing order (group by group, main session first). */
  lanes: Lane[];
  summary: Summary;
  families: { family: FamilySpec; count: number; failures: number }[];
  ticks: Tick[];
  buckets: Bucket[];
  /** The oldest call held, when it starts after the window does: the window is not full yet. */
  heldFrom: number | null;
}

const zeroFamilies = (): Record<Family, number> => ({ shell: 0, read: 0, edit: 0, search: 0, web: 0, agent: 0, other: 0 });

/**
 * Give each lane a series slot: a lane keeps the slot it had while no lane drawn above it holds that slot, a new
 * lane takes the lowest free one, and past the palette's eight the slots cycle. So the first eight lanes on screen
 * never share a colour, and a lane's colour does not change while it stays on screen.
 */
export function assignSlots(order: readonly string[], previous: ReadonlyMap<string, number> = new Map()): Map<string, number> {
  const size = 8;
  const out = new Map<string, number>();
  const taken = new Set<number>();
  const head = order.slice(0, size);
  for (const key of head) {
    const prev = previous.get(key);
    if (prev !== undefined && prev >= 0 && prev < size && !taken.has(prev)) {
      out.set(key, prev);
      taken.add(prev);
    }
  }
  for (const key of head) {
    if (out.has(key)) continue;
    let s = 0;
    while (taken.has(s)) s++;
    out.set(key, s);
    taken.add(s);
  }
  order.slice(size).forEach((key, i) => out.set(key, (size + i) % size));
  return out;
}

export interface BuildOptions {
  now: number;
  window: WindowId;
  /** Session id to title (from /api/dev); a session without one is named by its short id. */
  titles?: ReadonlyMap<string, string>;
  /** Slots from the previous build, so colours hold still between polls. */
  slots?: ReadonlyMap<string, number>;
  /** When each lane was first seen, so lanes hold their order between polls; defaults to its first call. */
  firstSeen?: ReadonlyMap<string, number>;
}

export function sessionTitle(sessionId: string, titles?: ReadonlyMap<string, string>): string {
  const t = titles?.get(sessionId);
  if (t) return t;
  if (sessionId === "no-session") return "Unnamed session";
  return `Session ${sessionId.slice(0, 8)}`;
}

const BUCKETS = 30;

export function buildActivity(events: readonly RawEvent[], opts: BuildOptions): ActivityModel {
  const spec = windowSpec(opts.window);
  const all = events.map(toCall).filter((c): c is Call => c !== null);
  const now = activityEnd(all.map((c) => c.at), opts.now);
  const start = now - spec.ms;
  // Session titles: the route's stamp on any main-session call held, else what the caller knows (/api/dev).
  const titles = new Map(opts.titles ?? []);
  for (const c of all) if (c.sessionTitle && !titles.has(c.sessionId)) titles.set(c.sessionId, c.sessionTitle);
  const seen = new Set<string>();
  const calls = all
    .filter((c) => c.at > start && c.at <= now + CLOCK_SLACK_MS)
    .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
    .map((c) => (c.at > now ? { ...c, at: now } : c))
    .sort((a, b) => a.at - b.at);

  // Lanes, one per agent with a call in the window.
  const byLane = new Map<string, Call[]>();
  for (const c of calls) {
    const list = byLane.get(c.laneKey);
    if (list) list.push(c);
    else byLane.set(c.laneKey, [c]);
  }
  // A subagent's name, model and session from any of its calls; names that repeat in one session get a short id.
  type Draft = Omit<Lane, "slot" | "color">;
  const drafts: Draft[] = [...byLane.entries()].map(([key, list]) => {
    const head = list[0];
    const kind = head.kind;
    const named = list.find((c) => c.agentName)?.agentName ?? null;
    const families = zeroFamilies();
    for (const c of list) families[c.family] += 1;
    return {
      key,
      sessionId: head.sessionId,
      kind,
      name: kind === "main" ? "Main session" : named ?? `${head.agentType ?? "Agent"} ${(head.agentId ?? "").slice(-6)}`,
      agentType: head.agentType,
      model: [...list].reverse().find((c) => c.model)?.model ?? null,
      calls: list.length,
      failures: list.filter((c) => c.failed).length,
      families,
      first: opts.firstSeen?.get(key) ?? head.at,
      last: list[list.length - 1],
    };
  });
  const nameCount = new Map<string, number>();
  for (const d of drafts) nameCount.set(`${d.sessionId}|${d.name}`, (nameCount.get(`${d.sessionId}|${d.name}`) ?? 0) + 1);
  for (const d of drafts) {
    if (d.kind === "subagent" && (nameCount.get(`${d.sessionId}|${d.name}`) ?? 0) > 1) {
      d.name = `${d.name} · ${(d.key.split(":").pop() ?? "").slice(-4)}`;
    }
  }

  // Sessions in the order they were first seen; in each, the main session first, then its subagents as they came.
  const bySession = new Map<string, Draft[]>();
  for (const d of drafts) {
    const list = bySession.get(d.sessionId);
    if (list) list.push(d);
    else bySession.set(d.sessionId, [d]);
  }
  const ordered = [...bySession.entries()]
    .map(([sessionId, list]) => ({
      sessionId,
      list: list.sort((a, b) => (a.kind === b.kind ? a.first - b.first || a.key.localeCompare(b.key) : a.kind === "main" ? -1 : 1)),
      first: Math.min(...list.map((d) => d.first)),
    }))
    .sort((a, b) => a.first - b.first || a.sessionId.localeCompare(b.sessionId));
  const order = ordered.flatMap((g) => g.list.map((d) => d.key));
  const slots = assignSlots(order, opts.slots);
  const lanes: Lane[] = [];
  const groups: SessionGroup[] = ordered.map((g) => {
    const gl = g.list.map((d) => {
      const slot = slots.get(d.key) ?? 0;
      const lane: Lane = { ...d, slot, color: seriesColor(slot) };
      lanes.push(lane);
      return lane;
    });
    return { sessionId: g.sessionId, title: sessionTitle(g.sessionId, titles), lanes: gl, calls: gl.reduce((n, l) => n + l.calls, 0) };
  });

  // Families, buckets, ticks.
  const famCount = new Map<Family, { count: number; failures: number }>();
  for (const c of calls) {
    const f = famCount.get(c.family) ?? { count: 0, failures: 0 };
    f.count += 1;
    if (c.failed) f.failures += 1;
    famCount.set(c.family, f);
  }
  const families = FAMILIES.map((family) => ({ family, count: famCount.get(family.id)?.count ?? 0, failures: famCount.get(family.id)?.failures ?? 0 }));

  const bucketMs = spec.ms / BUCKETS;
  const buckets: Bucket[] = Array.from({ length: BUCKETS }, (_, i) => ({ start: start + i * bucketMs, counts: zeroFamilies(), failures: 0, total: 0 }));
  for (const c of calls) {
    const i = Math.min(BUCKETS - 1, Math.max(0, Math.floor((c.at - start) / bucketMs)));
    buckets[i].counts[c.family] += 1;
    buckets[i].total += 1;
    if (c.failed) buckets[i].failures += 1;
  }

  const ticks: Tick[] = [];
  for (let t = Math.ceil(start / spec.tickMs) * spec.tickMs; t < now - spec.tickMs * 0.35; t += spec.tickMs) {
    ticks.push({ at: t, x: (t - start) / spec.ms, label: clockLabel(t) });
  }

  const oldestHeld = all.length ? Math.min(...all.map((c) => c.at)) : null;
  const minutes = spec.ms / 60_000;
  return {
    window: spec.id,
    windowMs: spec.ms,
    start,
    now,
    clock: opts.now,
    live: now === opts.now,
    calls,
    groups,
    lanes,
    summary: {
      agents: lanes.length,
      sessions: groups.length,
      calls: calls.length,
      perMinute: calls.length / minutes,
      failures: calls.filter((c) => c.failed).length,
    },
    families,
    ticks,
    buckets,
    heldFrom: oldestHeld !== null && oldestHeld > start + bucketMs ? oldestHeld : null,
  };
}

/** Calls a minute as drawn: one decimal under ten, whole above. */
export function fmtRate(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n < 10 ? n.toFixed(1).replace(/\.0$/, "") : String(Math.round(n));
}

/** Where a time sits across the window, 0 to 1. */
export const xOf = (t: number, m: Pick<ActivityModel, "start" | "windowMs">) => Math.min(1, Math.max(0, (t - m.start) / m.windowMs));

export type Selection = { kind: "call"; id: string } | { kind: "lane"; key: string } | null;
