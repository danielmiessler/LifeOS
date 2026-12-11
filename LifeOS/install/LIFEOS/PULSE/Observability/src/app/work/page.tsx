"use client";
import { countWord } from "@/lib/count-words";
import { useEffect, useState } from "react";
import { Briefcase, ExternalLink, RefreshCw, ChevronUp, ChevronDown, ChevronsUpDown, Inbox } from "lucide-react";
import { useApi, apiSend, ApiError } from "@/lib/api";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { own, sampleOf, type SampleTag } from "@/lib/samples";
import { isObserverTag } from "../../../../samples/overlay";
import ProjectsBoard, { type ProjectGroup } from "@/components/ProjectsBoard";
import { fmtClock } from "@/lib/time";
import WorkBoardView from "./WorkBoardView";
import { NextPanel, StateOfWork, InMotionLive, type Attention, type NowSession } from "./NowView";
import { PRIORITY_ACCENT, statusAccent, tint } from "./workPalette";
import { isOpen, statByKey, type StatDef } from "./workStats";
import { PageShell, PageHeader, Panel, PanelHeader, TabBar, EmptyState } from "@/components/ui/chrome";
import WeekRing from "./WeekRing";
import SetupNotice from "./SetupNotice";

interface AlgorithmSession {
  slug: string;
  task: string;
  phase: string;
  progress?: string;
  effort?: string;
}

interface WorkData {
  projects?: Array<{ name: string; path: string; url: string }>;
  currentFocus?: string;
  currentProject?: string;
  activeWorkstreams?: string;
  algorithmSessions?: AlgorithmSession[];
}

interface KanbanIssue {
  number: number;
  title: string;
  url: string;
  state: string;
  labels: string[];
  assignees: string[];
  ageHours: number;
  column: string;
  updatedAt: string;
  createdAt?: string;
  source?: string;
  principal_stated_goal?: string;
}

interface KanbanData {
  setup_required?: boolean;
  reason?: string;
  instructions?: string[];
  config?: { repo: string; columns: string[]; poll_interval_seconds: number };
  columns?: Record<string, KanbanIssue[]>;
  items?: KanbanIssue[];
  lastFetch?: string | null;
  stale?: boolean;
  stale_reason?: string;
  /** The shipped sample's tag while no work repo was ever bound (Pulse ISA F67). */
  sample?: SampleTag;
}

// ── Work items (GitHub Issues, polled from /api/work) ──────────────────────
// One fetch lives in WorkItemsPanel and feeds BOTH the List and Kanban views —
// they are two renderings of one dataset, never two fetches.

// A status reads in its board colour everywhere on the page (workPalette.statusAccent).

// Canonical kanban pipeline order — Status sort uses this, NOT alphabetical.
const STATUS_ORDER = ["Inbox", "Queued", "Ready", "In-Progress", "Blocked", "In-Review", "Complete", "Done"];

function statusRank(col: string): number {
  const i = STATUS_ORDER.indexOf(col);
  return i === -1 ? 99 : i;
}

function ageStr(h: number): string {
  if (h < 1) return "just now";
  if (h < 24) return h + "h";
  const d = Math.floor(h / 24);
  if (d < 7) return d + "d";
  return Math.floor(d / 7) + "w";
}

function cleanTitle(t: string): string {
  return t
    .replace(/\s*\[slug:[^\]]+\]\s*$/, "")
    .replace(/\s*\[goal:[^\]]+\]\s*$/, "")
    .trim();
}

// Priority: parse "Priority:P0".."Priority:P3" or bare "P0-…"; no priority → 4 (sinks below P3).
function priorityRank(labels: string[]): number {
  for (const l of labels) {
    const m = l.match(/^Priority:P([0-3])$/i) || l.match(/^P([0-3])\b/i);
    if (m) return parseInt(m[1], 10);
  }
  return 4;
}

function priorityLabel(labels: string[]): string | null {
  const r = priorityRank(labels);
  return r < 4 ? "P" + r : null;
}


function propValue(labels: string[]): string | null {
  for (const l of labels) {
    const m = l.match(/^Property:(.+)$/i);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

// The canonical Type:* on an issue. Prefers a real type over the generic
// Type:queue when an issue still carries both.
function typeValue(labels: string[]): string | null {
  const types = labels
    .map((l) => { const m = l.match(/^Type:(.+)$/i); return m ? m[1].toLowerCase() : null; })
    .filter(Boolean) as string[];
  if (types.length === 0) return null;
  return types.find((t) => t !== "queue") ?? types[0];
}

function relativeUpdated(iso: string): string {
  if (!iso) return "";
  const diff = Date.now() - Date.parse(iso);
  if (Number.isNaN(diff)) return "";
  const m = Math.floor(diff / 60000);
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h";
  const d = Math.floor(h / 24);
  if (d < 7) return d + "d";
  return Math.floor(d / 7) + "w";
}

// Internal sync-marker labels hidden from Kanban chips. A set (not a single
// literal) so a marker rename can't leak the chip onto every card — `pai-sync`
// is the retired name of the sync label, still hidden on issues that carry it.
const HIDDEN_LABELS = new Set(["pai-sync", "lifeos-sync"]);

// ── Kanban view (presentational — data comes from the panel) ───────────────

type SortKey = "updated" | "priority" | "status" | "age" | "title" | "number";
type SortDir = 1 | -1;

// First-click direction per key — one click always does the obvious thing.
const SORT_FIRST_DIR: Record<SortKey, SortDir> = {
  updated: -1, // newest first
  priority: 1, // P0 first
  status: 1, // pipeline order Inbox→Complete
  age: -1, // oldest first
  title: 1, // A→Z
  number: -1, // highest # first
};

function compareBy(a: KanbanIssue, b: KanbanIssue, key: SortKey): number {
  switch (key) {
    case "updated": return (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0);
    case "priority": return priorityRank(a.labels || []) - priorityRank(b.labels || []);
    case "status": return statusRank(a.column) - statusRank(b.column);
    case "age": return (a.ageHours || 0) - (b.ageHours || 0);
    case "title": return cleanTitle(a.title).localeCompare(cleanTitle(b.title), undefined, { sensitivity: "base", numeric: true });
    case "number": return a.number - b.number;
  }
}

const SORT_STORAGE_KEY = "pulse.work.list.sort";

function SortHeader({
  label,
  col,
  active,
  dir,
  onSort,
  align,
}: {
  label: string;
  col: SortKey;
  active: boolean;
  dir: SortDir;
  onSort: (k: SortKey) => void;
  align?: "left" | "right";
}) {
  return (
    <button
      onClick={() => onSort(col)}
      className={`inline-flex items-center gap-1 w-full p-0 bg-transparent border-0 cursor-pointer font-sans text-[12.5px] font-semibold ${active ? "text-halo" : "text-pewter hover:text-ash"}`}
      style={{ justifyContent: align === "right" ? "flex-end" : "flex-start" }}
    >
      {label}
      {active ? (
        dir === -1 ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />
      ) : (
        <ChevronsUpDown className="w-3 h-3" style={{ opacity: 0.4 }} />
      )}
    </button>
  );
}

const LIST_GRID = "12px 28px 52px minmax(190px, 1fr) 96px 104px 96px 52px 66px 20px";
const LIST_MIN_W = "min-w-[860px]";
const TH = "font-sans text-[12.5px] font-semibold text-pewter";
const TEXT_BTN = "inline-flex items-center gap-1.5 font-sans text-[13px] font-semibold text-ash hover:text-halo cursor-pointer";

/** The listed issues by status as one bar of segments, each in its board colour. */
function StatusSplit({ items }: { items: KanbanIssue[] }) {
  const counts = STATUS_ORDER.map((s) => [s, items.filter((i) => i.column === s).length] as const).filter(([, n]) => n > 0);
  if (counts.length === 0) return null;
  const total = items.length;
  const label = counts.map(([s, n]) => `${s} ${n}`).join(", ");
  return (
    <div className="mb-3" data-status-split>
      <div className="flex h-[8px] rounded-full overflow-hidden gap-px" style={{ background: "var(--lead)" }} role="img" aria-label={label} title={label}>
        {counts.map(([s, n]) => <span key={s} data-segment={s} title={`${s} ${n}`} style={{ width: `${(n / total) * 100}%`, background: statusAccent(s) }} />)}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12px] text-ash">
        {counts.map(([s, n]) => (
          <span key={s} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: statusAccent(s) }} />
            {s} <span className="text-halo">{n}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function WorkList({ data, stat, onClearStat }: { data: KanbanData; stat?: StatDef | null; onClearStat?: () => void }) {
  const [sortKey, setSortKey] = useState<SortKey>("updated");
  const [sortDir, setSortDir] = useState<SortDir>(-1);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [typeFilter, setTypeFilter] = useState<string>("all");

  // Restore persisted sort once on mount.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SORT_STORAGE_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p.key === "string") setSortKey(p.key);
        if (p && (p.dir === 1 || p.dir === -1)) setSortDir(p.dir);
      }
    } catch {
      /* ignore */
    }
  }, []);

  const onSort = (k: SortKey) => {
    if (k === sortKey) {
      setSortDir((d) => {
        const nd = (d === 1 ? -1 : 1) as SortDir;
        try { localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify({ key: k, dir: nd })); } catch { /* ignore */ }
        return nd;
      });
    } else {
      const nd = SORT_FIRST_DIR[k];
      setSortKey(k);
      setSortDir(nd);
      try { localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify({ key: k, dir: nd })); } catch { /* ignore */ }
    }
  };

  const everyItem = data.items ?? [];
  // A State of work number opens Backlog on exactly the open issues it counted.
  const allItems = stat ? everyItem.filter((i) => isOpen(i) && stat.test(i.labels || [])) : everyItem;
  const typesPresent = Array.from(
    new Set(allItems.map((i) => typeValue(i.labels || [])).filter(Boolean) as string[]),
  ).sort();
  const typeCount = (t: string) => allItems.filter((i) => typeValue(i.labels || []) === t).length;
  const items = typeFilter === "all" ? allItems : allItems.filter((i) => typeValue(i.labels || []) === typeFilter);
  const sorted = items.slice().sort((a, b) => {
    const c = compareBy(a, b, sortKey) * sortDir;
    if (c !== 0) return c;
    return a.number - b.number; // stable tiebreak so re-sorts don't jitter
  });

  if (allItems.length === 0) {
    return (
      <Panel>
        <EmptyState icon={Inbox} title="No work items. You're clear." />
      </Panel>
    );
  }

  return (
    <Panel>
      <PanelHeader title="Backlog" meta={countWord(allItems.length, "issue")} />
      {/* Filter toolbar */}
      <div className="flex items-center gap-x-3 gap-y-2 pb-3 flex-wrap">
        <span className={TH}>Type</span>
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          className="bg-surface-1 text-bone border border-line-2 hover:border-line-3 rounded-sm px-2 py-[3px] text-[13px] cursor-pointer [&>option]:bg-[color:var(--navy)]"
        >
          <option value="all">all ({allItems.length})</option>
          {typesPresent.map((t) => (
            <option key={t} value={t}>{t} ({typeCount(t)})</option>
          ))}
        </select>
        {typeFilter !== "all" && (
          <button
            onClick={() => setTypeFilter("all")}
            className={TEXT_BTN}
          >
            clear
          </button>
        )}
        {stat && (
          <button onClick={onClearStat} className="inline-flex items-center gap-1.5 font-sans text-[13px] font-bold text-hand cursor-pointer border-b-2 border-[color:var(--hand)] pb-0.5" data-backlog-filter={stat.key}>
            {stat.label} · <span className="font-mono font-normal">{allItems.length}</span> ✕
          </button>
        )}
        <span className="flex-1" />
        <span className="text-[12px] font-mono text-pewter">{sorted.length} shown</span>
      </div>
      <StatusSplit items={items} />
      <div className="overflow-x-auto -mx-1 px-1">
      <div className={LIST_MIN_W}>
      {/* Header row */}
      <div
        className="grid items-center px-3 py-2 border-b border-line-2"
        style={{ gridTemplateColumns: LIST_GRID, gap: 10 }}
      >
        <span />
        <SortHeader label="P" col="priority" active={sortKey === "priority"} dir={sortDir} onSort={onSort} />
        <SortHeader label="#" col="number" active={sortKey === "number"} dir={sortDir} onSort={onSort} align="right" />
        <SortHeader label="Title" col="title" active={sortKey === "title"} dir={sortDir} onSort={onSort} />
        <span className={TH}>Type</span>
        <SortHeader label="Status" col="status" active={sortKey === "status"} dir={sortDir} onSort={onSort} />
        <span className={TH}>Property</span>
        <SortHeader label="Age" col="age" active={sortKey === "age"} dir={sortDir} onSort={onSort} align="right" />
        <SortHeader label="Updated" col="updated" active={sortKey === "updated"} dir={sortDir} onSort={onSort} align="right" />
        <span />
      </div>

      {/* Rows */}
      <div>
        {sorted.length === 0 && (
          <div className="text-pewter text-center text-[13px] px-4 py-6">
            No {typeFilter} items match.
          </div>
        )}
        {sorted.map((it) => {
          const isClosed = it.state === "CLOSED";
          const color = statusAccent(it.column);
          const prio = priorityLabel(it.labels || []);
          const prop = propValue(it.labels || []);
          const tv = typeValue(it.labels || []);
          const isExpanded = expanded === it.number;
          const hasGoal = !!it.principal_stated_goal;
          return (
            <div key={it.number}>
              <div
                onClick={() => setExpanded(isExpanded ? null : it.number)}
                style={{
                  display: "grid",
                  gridTemplateColumns: LIST_GRID,
                  gap: 10,
                  alignItems: "center",
                  padding: "4px 12px",
                  minHeight: 30,
                  borderBottom: "1px solid var(--line-1)",
                  borderLeft: hasGoal ? "2px solid var(--money)" : "2px solid transparent",
                  cursor: "pointer",
                  opacity: isClosed ? 0.55 : 1,
                  background: isExpanded ? "var(--surface-3)" : undefined,
                }}
                className="work-row transition-colors hover:bg-surface-1"
                data-backlog-row={it.number}
              >
                {/* status dot */}
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    background: isClosed ? "transparent" : color,
                    border: isClosed ? `2px solid ${color}` : "none",
                    boxSizing: "border-box",
                  }}
                />
                {/* priority square */}
                <span style={{ display: "inline-flex", justifyContent: "center" }}>
                  {prio ? (
                    <span
                      data-priority={prio}
                      className="font-mono text-[12.5px] font-semibold rounded-sm px-1 leading-[18px]"
                      style={{ color: PRIORITY_ACCENT[prio.toLowerCase()], backgroundColor: tint(PRIORITY_ACCENT[prio.toLowerCase()]!, 16) }}
                    >
                      {prio}
                    </span>
                  ) : null}
                </span>
                {/* number */}
                <span className="text-pewter font-mono text-[12.5px] text-right">
                  #{it.number}
                </span>
                {/* title */}
                <span className={`truncate min-w-0 text-[14px] ${isExpanded ? "font-bold text-halo" : "font-medium text-bone"}`} title={cleanTitle(it.title)} data-sensitive>
                  {cleanTitle(it.title)}
                </span>
                {/* type pill */}
                <span style={{ display: "flex", minWidth: 0 }}>
                  {tv ? (
                    <span className="truncate font-sans text-[12.5px] font-semibold text-ash" title={tv}>
                      {tv}
                    </span>
                  ) : null}
                </span>
                {/* status pill */}
                <span className="min-w-0 flex">
                  <span className="truncate font-sans text-[12px] font-semibold rounded-full px-2 leading-[18px]" title={it.column} style={{ color, backgroundColor: tint(color, 14), boxShadow: `inset 0 0 0 1px ${tint(color, 28)}` }}>
                    {it.column}
                  </span>
                </span>
                {/* property */}
                <span className="truncate text-[12.5px] text-pewter" title={prop ?? undefined}>
                  {prop ?? ""}
                </span>
                {/* age */}
                <span className="font-mono text-[12.5px] text-ash text-right">
                  {ageStr(it.ageHours)}
                </span>
                {/* updated */}
                <span className="font-mono text-[12.5px] text-ash text-right">
                  {relativeUpdated(it.updatedAt)}
                </span>
                {/* open in github */}
                <a
                  href={it.url}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="text-pewter hover:text-halo transition-colors"
                  style={{ display: "inline-flex", justifyContent: "center" }}
                  aria-label="Open in GitHub"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>

              {/* Expanded detail — leads with the principal-stated goal (the "why"). */}
              {isExpanded && (
                <div className="border-b border-line-1 bg-surface-1" style={{ padding: "12px 16px 14px 26px" }}>
                  {it.principal_stated_goal && (
                    <p className="text-[14px] text-bone mb-2" data-sensitive>
                      🎯 why: {it.principal_stated_goal}
                    </p>
                  )}
                  <p className="text-[15px] font-semibold text-halo mb-2 leading-snug" data-sensitive>{cleanTitle(it.title)}</p>
                  {(it.labels || []).filter((l) => !HIDDEN_LABELS.has(l)).length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", columnGap: 14, rowGap: 2, marginBottom: 8 }}>
                      {(it.labels || []).filter((l) => !HIDDEN_LABELS.has(l)).map((l) => (
                        <span key={l} className="font-mono text-[12px] text-ash">{l}</span>
                      ))}
                    </div>
                  )}
                  <div className="font-mono text-[12px] text-pewter" style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center" }}>
                    <span>state: {it.state}</span>
                    {it.assignees && it.assignees.length > 0 && <span>@{it.assignees.join(" @")}</span>}
                    {it.source && <span>source: {it.source}</span>}
                    <span>age {ageStr(it.ageHours)}</span>
                    <a href={it.url} target="_blank" rel="noreferrer" className="font-sans text-[13px] font-semibold text-ash hover:text-halo" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <ExternalLink className="w-3 h-3" /> Open in GitHub
                    </a>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      </div>
      </div>
    </Panel>
  );
}

// ── The page: Now · Backlog · Projects (Pulse ISA F19) ───────────────────────
// Now leads with what to do next (Prioritize), then the state of the work, what
// is moving, and the dispatch board. Backlog is the full issue list, opened
// pre-filtered from any State of work number. Projects holds Live Apps, Apple
// Apps (Pulse ISA F48), TELOS and Retired. There is no focus banner and no tab bar inside another.

type TopTab = "now" | "backlog" | "projects";

// Old deep links (?tab=sessions, ?tab=telos …) land on their new home.
function routeTab(t: string | null): { tab: TopTab; group?: string } {
  if (t === "backlog") return { tab: "backlog" };
  if (t === "projects") return { tab: "projects" };
  if (t === "live" || t === "apps" || t === "telos" || t === "retired") return { tab: "projects", group: t };
  return { tab: "now" };
}

function WorkMeta({ data, onRefresh, refreshing }: { data: KanbanData | null; onRefresh: () => void; refreshing: boolean }) {
  if (!data || data.setup_required) return null;
  // A sample has no repo to name or refresh: the line is its mark and the step that makes the work the reader's.
  if (data.sample) return <SampleMark sample={data.sample} />;
  // The open count lives on the Backlog tab, so this line carries only where the data came from.
  return (
    <span className="flex items-center gap-2">
      <span className="text-[12.5px] text-pewter font-mono hidden sm:inline">
        <span data-sensitive>{data.config?.repo}</span> · poll {data.config?.poll_interval_seconds}s
        {data.lastFetch && ` · fetched ${fmtClock(data.lastFetch)}`}
      </span>
      <button onClick={onRefresh} disabled={refreshing} className={`${TEXT_BTN} bg-transparent border-0 border-b border-line-2 hover:border-line-3 rounded-none px-0 pb-0.5 disabled:opacity-60`}>
        <RefreshCw className="w-3.5 h-3.5" style={{ animation: refreshing ? "spin 1s linear infinite" : undefined }} />
        {refreshing ? "Refreshing" : "Refresh"}
      </button>
    </span>
  );
}

// Notices keep the section's hairline and colour it: amber for a warning, flare for a failure.
const WARN_RULE = "border-t-[color:var(--warn)]";
const ERR_RULE = "border-t-[color:var(--flare)]";

function ProjectsTab({ groups, group, onGroup, quiet, loadError, sample }: { groups: ProjectGroup[]; group: string | null; onGroup: (g: string) => void; quiet: string[]; loadError?: boolean; sample?: SampleTag | null }) {
  const active = groups.find((g) => g.key === group) ?? groups[0];
  return (
    <div className="flex flex-col gap-8">
      {/* A projects file never set up draws the shipped sample projects under their mark (Pulse ISA F67). */}
      {sample && <div className="min-w-0"><SampleMark sample={sample} /></div>}
      {quiet.length > 0 && (
        <Panel>
          <PanelHeader title="Quiet 14d+" meta={`${countWord(quiet.length, "project")} with no commits`} />
          <p className="flex flex-wrap gap-1.5" data-sensitive>
            {quiet.map((q) => (
              <span key={q} className="font-mono text-[12.5px] leading-[20px] px-2 rounded-full text-ash" style={{ backgroundColor: tint("var(--warn)", 10), boxShadow: `inset 0 0 0 1px ${tint("var(--warn)", 26)}` }}>{q}</span>
            ))}
          </p>
        </Panel>
      )}
      {/* Group selector: a plain row of words (not a second tab bar); the shown group is underlined in halo. */}
      <div className="flex gap-x-6 gap-y-2 flex-wrap">
        {groups.map((g) => {
          const on = g.key === active?.key;
          return (
            <button key={g.key} onClick={() => onGroup(g.key)} aria-pressed={on} className={`inline-flex items-baseline gap-1.5 pb-1 border-b-2 cursor-pointer font-sans transition-colors ${on ? "text-[15px] font-bold text-halo border-[color:var(--halo)]" : "text-[14px] font-semibold text-ash border-transparent hover:text-halo"}`}>
              {g.label} <span className="font-mono text-[12px] font-normal text-pewter ml-1">{g.count}</span>
            </button>
          );
        })}
      </div>
      {active ? <ProjectsBoard group={active} /> : <p className="text-[14px] text-pewter">{loadError ? "Projects could not be read just now. They will show here when the page can reach Pulse again." : "No project sources."}</p>}
    </div>
  );
}

export default function WorkPage() {
  const { data: lifeWork, error: lifeWorkError } = useApi<WorkData>("/api/life/work");
  const { data: projects, error: projectsError } = useApi<{ groups?: ProjectGroup[] }>("/api/projects");
  const { data: workData, error: workError, refetch: reloadWork } = useApi<KanbanData & { attention?: Attention | null }>("/api/work", { refetchInterval: 60_000 });
  const [tab, setTab] = useState<TopTab>("now");
  const [group, setGroup] = useState<string | null>(null);
  const [statKey, setStatKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = routeTab(q.get("tab"));
    setTab(r.tab);
    if (r.group) setGroup(r.group);
    const st = q.get("stat");
    if (r.tab === "backlog" && statByKey(st)) setStatKey(st);
  }, []);

  const go = (t: TopTab, opts: { stat?: string | null; group?: string } = {}) => {
    setTab(t);
    setStatKey(opts.stat ?? null);
    if (opts.group) setGroup(opts.group);
    const u = new URL(window.location.href);
    u.searchParams.delete("card");
    if (t === "now") u.searchParams.delete("tab"); else u.searchParams.set("tab", t);
    if (opts.stat) u.searchParams.set("stat", opts.stat); else u.searchParams.delete("stat");
    window.history.replaceState(null, "", u.toString());
    if (t !== "now") window.scrollTo({ top: 0 });
  };

  const refresh = async () => {
    setRefreshing(true);
    try { await apiSend("/api/work/refresh", "POST"); await reloadWork(); } catch { /* keep current data */ } finally { setRefreshing(false); }
  };

  const work = workData ?? null;
  const groups = projects?.groups ?? [];
  // Each source samples on its own (F67): the tab counts are the reader's own only, never a sample's.
  const projectsSample = sampleOf(projects);
  const ownWork = own(work);
  // /api/life/work is another source's answer (/life samples it): this page draws only the reader's own focus and sessions.
  const ownLife = own(lifeWork);
  const sessions: NowSession[] = ownLife?.algorithmSessions ?? [];
  const groupErrors = groups.filter((g) => g.error).map((g) => `${g.source}: ${g.error}`);
  const projectCount = (own(projects)?.groups ?? []).reduce((n, g) => n + (g.count ?? 0), 0);
  const openCount = (ownWork?.items ?? []).filter(isOpen).length;
  const lifeError = lifeWorkError && !(lifeWorkError instanceof ApiError) ? String(lifeWorkError) : null;
  const showEmptyGuide = !!lifeWork && sessions.length === 0 && projectCount === 0 && !ownLife?.currentFocus && groupErrors.length === 0 && !!work?.setup_required;

  return (
    <PageShell>
      {/* One header row: title, tabs and the fetch line share it, so Next starts right under the nav. */}
      <PageHeader
        title="Work"
        icon={Briefcase}
        actions={<WorkMeta data={work} onRefresh={refresh} refreshing={refreshing} />}
        tabs={
          <TabBar<TopTab>
            className="border-b-0"
            active={tab}
            onChange={(t) => go(t)}
            tabs={[
              { id: "now", label: "Now" },
              { id: "backlog", label: "Backlog", hint: openCount || undefined },
              { id: "projects", label: "Projects", hint: projectCount || undefined },
            ]}
          />
        }
      />
      {lifeError && <Panel className={ERR_RULE}><p className="text-[14px] text-flare">Failed to load work sessions: {lifeError}</p></Panel>}
      {groupErrors.length > 0 && (
        <Panel className={ERR_RULE}>
          <h2 className="text-[15px] font-bold text-flare mb-1">Projects source degraded</h2>
          {groupErrors.map((e) => <p key={e} className="font-mono text-[12.5px] text-flare">{e}</p>)}
        </Panel>
      )}
      {showEmptyGuide && (
        <EmptyStateGuide
          section="Work Hub"
          description="Active tasks, projects, and team work. Wire it up to GitHub Issues, Linear, or another PM tool to populate."
          hideInterview
          daPromptExample="set up my work hub against my project tracker"
        />
      )}

      {work?.stale && (
        <Panel className={WARN_RULE}>
          <p className="text-[14px] text-warn">⚠ Stale data — {work.stale_reason || "gh fetch failed; showing cached snapshot"}</p>
        </Panel>
      )}
      {workError && <Panel className={ERR_RULE}><p className="text-[14px] text-flare">Failed to load /api/work — {String(workError)}</p></Panel>}

      {tab === "now" && (
        <div className="flex flex-col gap-6">
          {/* The move reads first on every width: Next is the page's answer, and beside it from xl the state of the
              work, so both sit above the fold at 1440 (ISC-557). The regions keep their order in the DOM:
              next, state, motion, dispatch (ISC-549). */}
          <div className="grid gap-6 items-stretch xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <NextPanel />
            {work?.setup_required ? <SetupNotice data={work} /> : work ? (
              // Sized to its content beside the taller Next, so the card ends where its Gaps end (no stretched empty floor).
              <StateOfWork className="xl:self-start" items={work.items ?? []} attention={work.attention} onStat={(k) => go("backlog", { stat: k })} onProjects={() => go("projects")} sample={work.sample ?? null} />
            ) : <Panel variant="crystal"><p className="text-[14px] text-pewter">Loading work items…</p></Panel>}
          </div>
          {/* Then how the week moved and what is moving now. */}
          <div className="grid gap-6 items-stretch lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
            {work && !work.setup_required && (
              <div {...sampledScope(work.sample)} className="contents">
                <Panel variant="crystal" className="min-w-0">
                  <WeekRing items={work.items ?? []} sample={work.sample ?? null} />
                </Panel>
              </div>
            )}
            {lifeWork && <InMotionLive sessions={sessions} focus={ownLife?.currentFocus} sampleable={!!sampleOf(lifeWork)} observed={isObserverTag(sampleOf(lifeWork))} className={work && !work.setup_required ? "" : "lg:col-span-2"} />}
          </div>
          <section data-region="dispatch">
            <Panel variant="crystal">
              <PanelHeader title="Dispatch" meta="cards agents can take" />
              <WorkBoardView onBacklog={() => go("backlog")} />
            </Panel>
          </section>
        </div>
      )}

      {tab === "backlog" && (
        work?.setup_required ? <SetupNotice data={work} /> : work ? (
          <WorkList data={work} stat={statByKey(statKey)} onClearStat={() => go("backlog")} />
        ) : <div className="text-[14px] text-pewter">Loading work items…</div>
      )}

      {tab === "projects" && (
        <ProjectsTab groups={groups} group={group} onGroup={setGroup} quiet={ownWork?.attention?.stale_projects ?? []} loadError={!!projectsError} sample={projectsSample} />
      )}
    </PageShell>
  );
}
