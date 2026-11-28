/**
 * Session ledger and the local Pulse "Sessions" page.
 *
 * `buildLedger` turns the session source plus the parsed PROJECT.md files into a content-free ledger: slugs,
 * counts, milestone IDs, dates, flags and summed cost. No session title, path or message text enters it.
 * `renderPage` draws one self-contained HTML file from the ledger. Session titles reach the page only through
 * the in-memory `recent` list (see `recentSessions`); they are never written to the ledger JSON.
 *
 * Missing data reads "not tracked", never 0. Pure functions: nothing here touches the filesystem.
 */
import { computeFlags, dayOf, toolOf, type Flag, type FlagConfig } from "./flags.ts";
import { matchSession, type MatchOptions } from "./match.ts";
import { KNOWN_AGENTS, SYSTEM, UNASSIGNED, type Milestone, type Project } from "./projects.ts";
import type { SessionRow, SourceResult } from "./source.ts";

export interface LedgerProject {
  slug: string;
  sessions: number;
  /** YYYY-MM-DD of the newest matched session, or null. */
  last_activity: string | null;
  last_tool: string | null;
  /** Sum of the known costs of matched sessions; null unless at least one has a cost. */
  cost_microdollars: number | null;
  /** True when some, but not all, matched sessions have a cost. */
  cost_partial: boolean;
  cost_7d_microdollars: number | null;
  cost_7d_partial: boolean;
  cost_30d_microdollars: number | null;
  cost_30d_partial: boolean;
  flags: Flag[];
  milestones: Milestone[];
  /** From PROJECT.md only. */
  ladder_state: Project["ladder_state"];
  updated: string | null;
}

export interface LedgerSource {
  tool: string;
  sessions: number;
  newest: string | null;
}

export interface Ledger {
  generated_at: string;
  source: "agentsview" | "not tracked" | "error";
  source_reason?: string;
  /** When the source became unavailable, for a not tracked page. */
  source_since?: string;
  projects: LedgerProject[];
  unassigned: number;
  system: number;
  sources: LedgerSource[];
}

export interface LedgerConfig extends FlagConfig {
  match: MatchOptions;
  /** Days of sessions listed on the page (profile `brief_recent_days`). */
  recent_days: number;
  /** ISO time stamped into the ledger; defaults to the current time. */
  now?: string;
}

export interface SessionView {
  id: string;
  agent: string;
  project: string;
  title: string | null;
  started_at: string | null;
  ended_at: string | null;
  cost_microdollars: number | null;
}

const TOOL_LABELS: Record<string, string> = {
  claude_code: "Claude Code", codex: "Codex", antigravity: "Antigravity", chatgpt: "ChatGPT", claude_ai: "Claude.ai", hermes: "Hermes",
};
const toolLabel = (tool: string): string => TOOL_LABELS[tool] ?? tool;

const rowDay = (s: SessionRow): string => dayOf(s.last_activity_at) || dayOf(s.ended_at) || dayOf(s.started_at);
const rowStamp = (s: SessionRow): string => s.last_activity_at || s.ended_at || s.started_at || "";

function daysBetween(a: string, b: string): number | null {
  const x = Date.parse(a + "T00:00:00Z");
  const y = Date.parse(b + "T00:00:00Z");
  return Number.isNaN(x) || Number.isNaN(y) ? null : Math.round((x - y) / 86_400_000);
}

/** Sum of known costs; null when none is known; partial when some are missing. */
function sumCosts(rows: SessionRow[]): { sum: number | null; partial: boolean } {
  const known = rows.filter((r) => typeof r.cost_microdollars === "number");
  if (!known.length) return { sum: null, partial: false };
  return { sum: known.reduce((n, r) => n + (r.cost_microdollars as number), 0), partial: known.length < rows.length };
}

function newest(rows: SessionRow[]): SessionRow | null {
  let best: SessionRow | null = null;
  for (const r of rows) if (rowDay(r) && (best === null || rowStamp(r) > rowStamp(best) || (rowStamp(r) === rowStamp(best) && r.id < best.id))) best = r;
  return best;
}

function emptyProject(p: Project): LedgerProject {
  return {
    slug: p.slug, sessions: 0, last_activity: null, last_tool: null,
    cost_microdollars: null, cost_partial: false,
    cost_7d_microdollars: null, cost_7d_partial: false, cost_30d_microdollars: null, cost_30d_partial: false,
    flags: [], milestones: p.milestones, ladder_state: p.ladder_state, updated: p.updated,
  };
}

export function buildLedger(source: SourceResult, projects: Project[], today: string, cfg: LedgerConfig): Ledger {
  const generated_at = cfg.now ?? new Date().toISOString();
  const base = { generated_at, projects: projects.map(emptyProject), unassigned: 0, system: 0, sources: [] as LedgerSource[] };
  if (source.status === "not tracked") return { ...base, source: "not tracked", source_reason: source.reason, source_since: source.since };
  if (source.status === "error") return { ...base, source: "error", source_reason: source.reason };

  const byProject = new Map<string, SessionRow[]>();
  let unassigned = 0;
  let system = 0;
  for (const r of source.rows) {
    const m = matchSession(r, projects, cfg.match).project;
    if (m === UNASSIGNED) unassigned++;
    else if (m === SYSTEM) system++;
    else byProject.set(m, [...(byProject.get(m) ?? []), r]);
  }

  const window = (rows: SessionRow[], days: number) =>
    sumCosts(rows.filter((r) => {
      const d = daysBetween(today, rowDay(r));
      return d !== null && d < days;
    }));

  const out = projects.map((p): LedgerProject => {
    const mine = byProject.get(p.slug) ?? [];
    const last = newest(mine);
    const all = sumCosts(mine);
    const w7 = window(mine, 7);
    const w30 = window(mine, 30);
    return {
      slug: p.slug,
      sessions: mine.length,
      last_activity: last ? rowDay(last) : null,
      last_tool: last ? toolOf(last.agent) : null,
      cost_microdollars: all.sum,
      cost_partial: all.partial,
      cost_7d_microdollars: w7.sum,
      cost_7d_partial: w7.partial,
      cost_30d_microdollars: w30.sum,
      cost_30d_partial: w30.partial,
      flags: computeFlags(p, mine, today, cfg),
      milestones: p.milestones,
      ladder_state: p.ladder_state,
      updated: p.updated,
    };
  });

  const tools = new Set<string>(KNOWN_AGENTS.filter((a) => a !== "Operator").map(toolOf));
  for (const r of source.rows) tools.add(toolOf(r.agent));
  const sources = [...tools].sort().map((tool): LedgerSource => {
    const mine = source.rows.filter((r) => toolOf(r.agent) === tool);
    const n = newest(mine);
    return { tool, sessions: mine.length, newest: n ? rowDay(n) : null };
  });

  return { generated_at, source: "agentsview", projects: out, unassigned, system, sources };
}

/**
 * The sessions of the last `recent_days`, newest first, with their titles. Built in memory for the page only;
 * never write it to STATE.
 */
export function recentSessions(source: SourceResult, projects: Project[], today: string, cfg: LedgerConfig): SessionView[] {
  if (source.status !== "ok") return [];
  return source.rows
    .filter((r) => {
      const d = daysBetween(today, rowDay(r));
      return d !== null && d < cfg.recent_days;
    })
    .sort((a, b) => (rowStamp(a) < rowStamp(b) ? 1 : rowStamp(a) > rowStamp(b) ? -1 : a.id < b.id ? -1 : 1))
    .map((r) => ({
      id: r.id,
      agent: r.agent,
      project: matchSession(r, projects, cfg.match).project,
      title: r.title,
      started_at: r.started_at,
      ended_at: r.ended_at,
      cost_microdollars: r.cost_microdollars,
    }));
}

// --- rendering ---------------------------------------------------------------------------------------------

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A free-text reason, safe to show: HTML-escaped and with any URL removed so the page has no stray links. */
const reasonText = (s: string): string => esc(s.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "[address]"));

const NOT_TRACKED = "not tracked";

function money(micro: number | null, partial: boolean): string {
  if (micro === null) return NOT_TRACKED;
  return `$${(micro / 1_000_000).toFixed(2)}${partial ? " (partial)" : ""}`;
}

function duration(start: string | null, end: string | null): string {
  if (!start || !end) return NOT_TRACKED;
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return NOT_TRACKED;
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

const ACTIONS: Record<string, string> = {
  parallel_work: "Pick one tool to carry this milestone and stop the other; then send a receipt.",
  repeat_start: "Continue the earlier session instead of starting again, or send a receipt if it is done.",
  state_drift: "Paste the assistant's RECEIPT block and run the receipt command under Actions.",
};

function ladderText(p: LedgerProject): string {
  if (p.ladder_state === "fill-in") return "ladder not written yet";
  if (p.ladder_state !== "ok") return "ladder unreadable";
  const live = p.milestones.filter((m) => m.status !== "dropped");
  return `${live.filter((m) => m.status === "done").length} of ${live.length} done`;
}

function currentMilestone(p: LedgerProject): string {
  const m = p.milestones.find((x) => x.status === "doing") ?? p.milestones.find((x) => x.status === "todo") ?? p.milestones.find((x) => x.status === "blocked");
  return m ? `${m.id} ${m.title}` : "none open";
}

const CSS = `
:root{--bg:#f6f5f2;--fg:#1d1d1b;--muted:#63625c;--card:#fff;--line:#dedcd4;--accent:#2a5bd7;--warn:#b4531a}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#171716;--fg:#ecebe6;--muted:#a3a29a;--card:#212120;--line:#38372f;--accent:#7ea2ff;--warn:#f0a066}}
:root[data-theme="dark"]{--bg:#171716;--fg:#ecebe6;--muted:#a3a29a;--card:#212120;--line:#38372f;--accent:#7ea2ff;--warn:#f0a066}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1000px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:32px 0 8px}
.sub{color:var(--muted);margin:0 0 16px}
.banner{border:1px solid var(--warn);color:var(--warn);border-radius:8px;padding:10px 14px;margin:12px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin:8px 0}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;background:var(--card);border:1px solid var(--line);border-radius:8px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}
td.wrap{white-space:normal}
th{color:var(--muted);font-weight:600;font-size:13px}
tr:last-child td{border-bottom:0}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:1px 6px;user-select:all}
a{color:var(--accent)}
.muted{color:var(--muted)}
`;

/**
 * One self-contained HTML file: no script, no external request. Links go only to `<agentsviewUrl>/sessions/<id>`.
 * `opts.toolPath` is shown once so the commands under Actions can be run; it is a local path, never a link.
 */
export function renderPage(l: Ledger, opts: { agentsviewUrl: string; recent?: SessionView[]; toolPath?: string }): string {
  const base = opts.agentsviewUrl.replace(/\/+$/, "");
  const ok = l.source === "agentsview";
  const recent = opts.recent ?? [];

  const flags = l.projects.flatMap((p) => p.flags);
  let needs: string;
  if (flags.length) {
    needs = flags
      .map((f) => `<div class="card"><strong>${esc(f.project)}</strong> <span class="muted">${esc(f.kind.replaceAll("_", " "))}</span><br>${esc(f.detail)}<br><em>${esc(ACTIONS[f.kind] ?? "Review this project.")}</em></div>`)
      .join("\n");
  } else if (ok) {
    needs = `<div class="card">Nothing needs you.</div>`;
  } else {
    needs = `<div class="card">Nothing needs you from PROJECT.md alone; the session checks did not run.</div>`;
  }

  const banner = ok
    ? ""
    : l.source === "not tracked"
      ? `<div class="banner">Sessions unavailable since ${esc(l.source_since ?? "unknown")}. ${reasonText(l.source_reason ?? "")} Project state below comes from PROJECT.md only.</div>`
      : `<div class="banner">Session data could not be read: ${reasonText(l.source_reason ?? "unknown error")}. Project state below comes from PROJECT.md only.</div>`;

  const projectRows = l.projects
    .map((p) => {
      const last = !ok ? NOT_TRACKED : p.last_activity ? `${esc(toolLabel(p.last_tool ?? ""))}, ${esc(p.last_activity)}` : "no sessions";
      const spend = (v: number | null, partial: boolean) => (ok ? money(v, partial) : NOT_TRACKED);
      return `<tr><td><strong>${esc(p.slug)}</strong></td><td>${esc(ladderText(p))}</td><td>${esc(currentMilestone(p))}</td><td>${last}</td><td>${ok ? p.flags.length : "not checked"}</td><td>${esc(spend(p.cost_7d_microdollars, p.cost_7d_partial))}</td><td>${esc(spend(p.cost_30d_microdollars, p.cost_30d_partial))}</td></tr>`;
    })
    .join("\n");

  let sessions: string;
  if (!ok) sessions = `<div class="card">Sessions unavailable since ${esc(l.source_since ?? "unknown")}.</div>`;
  else if (!recent.length) sessions = `<div class="card">No sessions in the last days listed.</div>`;
  else {
    sessions =
      `<div class="scroll"><table><thead><tr><th>Tool</th><th>Project</th><th>Title</th><th>Duration</th><th>Cost</th></tr></thead><tbody>\n` +
      recent
        .map((s) => {
          const title = s.title && s.title.trim() ? esc(s.title) : "untitled";
          const href = `${base}/sessions/${encodeURIComponent(s.id)}`;
          return `<tr><td>${esc(s.agent)}</td><td>${esc(s.project)}</td><td class="wrap"><a href="${esc(href)}">${title}</a></td><td>${esc(duration(s.started_at, s.ended_at))}</td><td>${esc(money(s.cost_microdollars, false))}</td></tr>`;
        })
        .join("\n") +
      `\n</tbody></table></div>`;
  }

  const tool = opts.toolPath ? `<code>bun ${esc(opts.toolPath)}</code>` : "<code>SessionLedger</code>";
  const actions =
    `<p class="muted">Run these with ${tool}. Receipts are applied from the command line because this page is a static file.</p>\n` +
    l.projects
      .map(
        (p) =>
          `<div class="card"><strong>${esc(p.slug)}</strong><br>` +
          `<code>SessionLedger brief ${esc(p.slug)}</code><br>` +
          `<code>SessionLedger receipt --file receipt.txt</code> <span class="muted">previews and prints the hash</span><br>` +
          `<code>SessionLedger receipt --file receipt.txt --apply --sha &lt;hash from the preview&gt;</code></div>`,
      )
      .join("\n");

  const sources = !ok
    ? `<div class="card">Unavailable.</div>`
    : `<div class="scroll"><table><thead><tr><th>Tool</th><th>Newest session</th><th>Sessions</th></tr></thead><tbody>\n` +
      l.sources.map((s) => `<tr><td>${esc(toolLabel(s.tool))}</td><td>${s.newest ? esc(s.newest) : "no sessions"}</td><td>${s.sessions}</td></tr>`).join("\n") +
      `\n</tbody></table></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sessions</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>Sessions</h1>
<p class="sub">Generated ${esc(l.generated_at)}. Source: ${esc(l.source)}.</p>
${banner}
<h2>Needs you</h2>
${needs}
<h2>Projects</h2>
<div class="scroll"><table><thead><tr><th>Project</th><th>Ladder</th><th>Current milestone</th><th>Last tool and date</th><th>Flags</th><th>Spend 7 days</th><th>Spend 30 days</th></tr></thead><tbody>
${projectRows}
</tbody></table></div>
<p class="muted">Unassigned sessions: ${ok ? l.unassigned : NOT_TRACKED}. System sessions: ${ok ? l.system : NOT_TRACKED}.</p>
<h2>Sessions</h2>
${sessions}
<h2>Actions</h2>
${actions}
<h2>Sources</h2>
${sources}
</main>
</body>
</html>
`;
}
