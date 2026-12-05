/**
 * Project progress across computers.
 *
 * Each computer turns its own agentsview sessions into one Evidence record: per project, how many sessions,
 * when, by which agent, which milestone IDs were confirmed and what they cost, and which RECEIPT blocks its sessions
 * wrote. Evidence is content-free: slugs, counts, session IDs, milestone IDs, statuses, dates, agent names and machine
 * IDs only, never a title, path, message text or a receipt's `did:` line.
 *
 * buildLedger merges every computer's Evidence with the projects' own PROJECT.md files. The step counts come
 * from the PROJECT.md Milestones ladder only; sessions never mark a step done. Flags run on the merged
 * evidence, so work on the same step from two computers is seen.
 *
 * Pure functions: no clock is read (the caller passes `today` and `cfg.now`) and nothing is written.
 */
import { computeFlags, dayOf, toolLabel, toolOf, type Flag, type FlagConfig } from "./flags.ts";
import { matchSession, type MatchOptions } from "./match.ts";
import { SYSTEM, UNASSIGNED, type Milestone, type Project } from "./projects.ts";
import type { SessionRow, SourceResult } from "./source.ts";

export interface LedgerConfig extends FlagConfig {
  /** Days of sessions kept in each project's `recent` list (the profile's brief_recent_days). */
  recent_days: number;
  /** ISO time stamped on evidence and ledger. */
  now: string;
  match: MatchOptions;
  /** Machine IDs the profile lists. One with no evidence is shown as not tracked and not reporting. */
  machines?: string[];
}

export interface RecentSession {
  id: string;
  agent: string;
  started_at: string | null;
  duration_seconds: number | null;
  cost_microdollars: number | null;
  milestones_confirmed: string[];
}

export interface ProjectEvidence {
  slug: string;
  /** null when this computer is not tracked: "not tracked", never 0. */
  sessions: number | null;
  last_activity: string | null;
  last_tool: string | null;
  milestones_seen: string[];
  cost_microdollars: number | null;
  cost_partial: boolean;
  recent: RecentSession[];
  /**
   * RECEIPT blocks naming this project, from any session on this computer (a receipt counts for the project it names,
   * whatever the session matched). Left out when there are none, so older evidence files still read the same.
   */
  receipts?: EvidenceReceipt[];
}

/** One receipt a session wrote: where to find it again, never its text. */
export interface EvidenceReceipt {
  session: string;
  milestone: string;
  status: string;
  date: string;
  agent: string;
}

/** A receipt no Change History row records yet: it waits for the user's review (SessionLedger receipts). */
export interface PendingReceipt extends EvidenceReceipt {
  machine: string;
}

/** What one computer contributes. */
export interface Evidence {
  machine: string;
  generated_at: string;
  /** "github" is the GitHub evidence record (sessions/github.ts): commits and pull requests, never cost. */
  source: "agentsview" | "github" | "not tracked" | "error";
  /** A fixed category (a SourceCode, or "unknown"); for version-mismatch also the two versions. Never free text. */
  source_reason?: string;
  since?: string;
  per_project: ProjectEvidence[];
  /** null when the source is not tracked. */
  unassigned: number | null;
  system: number | null;
}

/** The tracked metric for one project. */
export interface ProjectProgress {
  slug: string;
  status: string;
  steps_total: number;
  steps_done: number;
  steps_dropped: number;
  current_step: Milestone | null;
  next_step: Milestone | null;
  last_moved: { date: string; agent: string; machine: string | null } | null;
  flags: Flag[];
  evidence_by_machine: Record<string, { sessions: number | null; last_activity: string | null; source: string }>;
  cost_microdollars: number | null;
  cost_partial: boolean;
  /** Receipts from sessions that PROJECT.md does not record yet, oldest first. Only a reviewed receipt changes a step. */
  receipts_pending: PendingReceipt[];
}

export interface Ledger {
  generated_at: string;
  /** `reporting` is false for a profile machine with no evidence file; its generated_at is then null. */
  machines: Array<{ machine: string; source: string; generated_at: string | null; stale: boolean; reporting: boolean }>;
  projects: ProjectProgress[];
  /** null when no computer is tracked. */
  unassigned: number | null;
  system: number | null;
}

export const MACHINE_RE = /^[A-Za-z0-9_-]+$/;
const SOURCES = ["agentsview", "github", "not tracked", "error"];
const CODES = [
  "binary-missing", "export-failed", "bad-export", "no-rows", "version-not-pinned", "version-unknown",
  "version-mismatch", "egress-enabled", "api-request-failed", "api-unreachable", "gh-missing", "gh-request-failed", "unknown",
];
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/;
const REASON_RE = new RegExp(`^(?:${CODES.join("|")})$|^version-mismatch: pinned [0-9A-Za-z.+-]{1,40}, running [0-9A-Za-z.+-]{1,40}$`);

/** The content-free reason kept in evidence: the category, plus the two versions for a mismatch. */
function reasonOf(rows: Exclude<SourceResult, { status: "ok" }>): string {
  const code = CODES.includes(rows.code as string) ? rows.code : "unknown";
  if (code !== "version-mismatch" || rows.status !== "error" || !rows.versions) return code;
  const v = (x: string) => (VERSION_RE.test(x) ? x : "unknown");
  return `version-mismatch: pinned ${v(rows.versions.pinned)}, running ${v(rows.versions.running)}`;
}

const sessionDay = (s: SessionRow): string => dayOf(s.last_activity_at) || dayOf(s.ended_at) || dayOf(s.started_at);
const dayNum = (d: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = Date.parse(d + "T00:00:00Z");
  return Number.isNaN(t) ? null : t / 86_400_000;
};
const gapDays = (a: string, b: string): number | null => {
  const x = dayNum(a);
  const y = dayNum(b);
  return x === null || y === null ? null : Math.abs(x - y);
};
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const receiptOrder = (a: EvidenceReceipt, b: EvidenceReceipt): number =>
  cmp(a.date, b.date) || cmp(a.milestone, b.milestone) || cmp(a.session, b.session) || cmp(a.status, b.status) || cmp(a.agent, b.agent);

/**
 * Whether PROJECT.md already records a receipt: a Change History row on its date, by its agent, written by the receipt
 * tool (`*(receipt)*`) for its milestone (`[ID] ...`, or no ID for `none`). The `did:` text is not compared, since
 * evidence never holds it; the preview in SessionLedger receipts still checks the exact row.
 */
export function receiptRecorded(p: Project, r: EvidenceReceipt): boolean {
  return p.change_history.some(
    (h) =>
      h.date === r.date &&
      h.agent === r.agent &&
      h.text.trimEnd().endsWith("*(receipt)*") &&
      (r.milestone === "none" ? !h.text.trimStart().startsWith("[") : h.text.trimStart().startsWith(`[${r.milestone}]`)),
  );
}
const labelOf = (agent: string): string => toolLabel(toolOf(agent));

function duration(s: SessionRow): number | null {
  const start = s.started_at ? Date.parse(s.started_at) : NaN;
  const endText = s.ended_at ?? s.last_activity_at;
  const end = endText ? Date.parse(endText) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return Math.round((end - start) / 1000);
}

const emptyProject = (slug: string, sessions: number | null = 0): ProjectEvidence => ({
  slug, sessions, last_activity: null, last_tool: null, milestones_seen: [], cost_microdollars: null, cost_partial: false, recent: [],
});

/**
 * One computer's evidence. Cost is null unless a matched session has a cost; `cost_partial` when some matched
 * sessions have one and some do not. A source that is not ok gives every project the empty record.
 */
export function buildEvidence(machine: string, rows: SourceResult, projects: Project[], today: string, cfg: LedgerConfig): Evidence {
  const base = { machine, generated_at: cfg.now };
  if (rows.status !== "ok") {
    return {
      ...base,
      source: rows.status,
      source_reason: reasonOf(rows),
      ...(rows.status === "not tracked" ? { since: rows.since } : {}),
      per_project: projects.map((p) => emptyProject(p.slug, null)),
      unassigned: null,
      system: null,
    };
  }
  const by = new Map(projects.map((p) => [p.slug, { e: emptyProject(p.slug), costed: 0, lastId: "", seen: new Set<string>() }]));
  let unassigned = 0;
  let system = 0;
  const receipts = new Map<string, EvidenceReceipt[]>();
  for (const r of rows.rows) {
    for (const rc of r.receipts_seen ?? []) {
      if (!by.has(rc.project)) continue;
      const list = receipts.get(rc.project) ?? [];
      const item: EvidenceReceipt = { session: r.id, milestone: rc.milestone, status: rc.status, date: rc.date, agent: rc.agent };
      if (!list.some((x) => JSON.stringify(x) === JSON.stringify(item))) list.push(item);
      receipts.set(rc.project, list);
    }
    const m = matchSession(r, projects, cfg.match);
    if (m.project === SYSTEM) {
      system++;
      continue;
    }
    const slot = by.get(m.project);
    if (m.project === UNASSIGNED || !slot) {
      unassigned++;
      continue;
    }
    const e = slot.e;
    e.sessions = (e.sessions ?? 0) + 1;
    for (const id of m.milestones_confirmed) slot.seen.add(id);
    const day = sessionDay(r);
    if (day && (e.last_activity === null || day > e.last_activity || (day === e.last_activity && r.id > slot.lastId))) {
      e.last_activity = day;
      e.last_tool = labelOf(r.agent);
      slot.lastId = r.id;
    }
    if (r.cost_microdollars !== null) {
      slot.costed++;
      e.cost_microdollars = (e.cost_microdollars ?? 0) + r.cost_microdollars;
    }
    const gap = day ? gapDays(day, today) : null;
    if (gap !== null && gap < cfg.recent_days) {
      e.recent.push({
        id: r.id,
        agent: labelOf(r.agent),
        started_at: r.started_at,
        duration_seconds: duration(r),
        cost_microdollars: r.cost_microdollars,
        milestones_confirmed: [...m.milestones_confirmed],
      });
    }
  }
  const per_project = [...by.values()].map(({ e, costed, seen }) => {
    e.cost_partial = costed > 0 && costed < (e.sessions ?? 0);
    e.milestones_seen = [...seen].sort();
    e.recent.sort((a, b) => cmp(b.started_at ?? "", a.started_at ?? "") || cmp(a.id, b.id));
    const own = receipts.get(e.slug);
    if (own?.length) e.receipts = own.sort(receiptOrder);
    return e;
  });
  return { ...base, source: "agentsview", per_project, unassigned, system };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isStrOrNull = (v: unknown) => v === null || typeof v === "string";
const isNumOrNull = (v: unknown) => v === null || isNum(v);
const isStrList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** An Evidence record read back from disk, or null when the text is not one. */
export function parseEvidence(text: string): Evidence | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  if (typeof v.machine !== "string" || !MACHINE_RE.test(v.machine)) return null;
  if (typeof v.generated_at !== "string" || !SOURCES.includes(v.source as string)) return null;
  if (v.source_reason !== undefined && (typeof v.source_reason !== "string" || !REASON_RE.test(v.source_reason))) return null;
  if (v.since !== undefined && typeof v.since !== "string") return null;
  if (!isNumOrNull(v.unassigned) || !isNumOrNull(v.system) || !Array.isArray(v.per_project)) return null;
  for (const p of v.per_project) {
    if (!isObj(p) || typeof p.slug !== "string" || !isNumOrNull(p.sessions) || !isStrOrNull(p.last_activity) || !isStrOrNull(p.last_tool)) return null;
    if (!isStrList(p.milestones_seen) || !Array.isArray(p.recent) || typeof p.cost_partial !== "boolean") return null;
    if (!isNumOrNull(p.cost_microdollars)) return null;
    for (const r of p.recent) {
      if (!isObj(r) || typeof r.id !== "string" || typeof r.agent !== "string" || !isStrList(r.milestones_confirmed)) return null;
      if (!isStrOrNull(r.started_at) || !isNumOrNull(r.duration_seconds) || !isNumOrNull(r.cost_microdollars)) return null;
    }
    if (p.receipts !== undefined) {
      if (!Array.isArray(p.receipts)) return null;
      for (const r of p.receipts)
        if (!isObj(r) || !["session", "milestone", "status", "date", "agent"].every((k) => typeof r[k] === "string")) return null;
    }
  }
  return v as unknown as Evidence;
}

function steps(p: Project): Pick<ProjectProgress, "steps_total" | "steps_done" | "steps_dropped" | "current_step" | "next_step"> {
  if (p.ladder_state !== "ok") return { steps_total: 0, steps_done: 0, steps_dropped: 0, current_step: null, next_step: null };
  const ms = p.milestones;
  const current = ms.find((m) => m.status === "doing") ?? ms.find((m) => m.status === "todo") ?? null;
  const next = ms.find((m) => m.status === "todo" && m !== current) ?? null;
  return {
    steps_total: ms.filter((m) => m.status !== "dropped").length,
    steps_done: ms.filter((m) => m.status === "done").length,
    steps_dropped: ms.filter((m) => m.status === "dropped").length,
    current_step: current,
    next_step: next,
  };
}

/** Session-like rows rebuilt from evidence, so the Task 8 flag rules can run on every computer's work. */
function evidenceRows(machine: string, pe: ProjectEvidence): SessionRow[] {
  const row = (id: string, agent: string, started: string | null, last: string | null, ms: string[]): SessionRow => ({
    id, agent, project: "", machine, git_branch: null, started_at: started, ended_at: null, last_activity_at: last,
    parent_session_id: null, is_automated: false, message_count: 0, cost_microdollars: null, input_tokens: null,
    output_tokens: null, title: null, cwd: null, touched_paths: [], written_paths: [], milestone_ids_seen: ms, receipts_seen: [],
  });
  const out = pe.recent.map((r) => row(`${machine}:${r.id}`, r.agent, r.started_at, null, r.milestones_confirmed));
  // The newest session may be older than the recent window; it still counts for state drift.
  if (pe.last_activity) out.push(row(`${machine}:last`, pe.last_tool ?? "", null, pe.last_activity, []));
  return out;
}

/**
 * Two computers with evidence on the same step within parallel_days. A step that Task 8's rules already flag as
 * parallel work (`covered`) gets no second flag: one fact, one flag.
 */
function machineParallel(p: Project, per: Map<string, ProjectEvidence>, cfg: FlagConfig, covered: Set<string>): { date: string; flag: Flag }[] {
  if (p.status === "archived") return [];
  const out: { date: string; flag: Flag }[] = [];
  const machines = [...per.keys()].sort();
  for (const m of p.milestones) {
    if (covered.has(m.id)) continue;
    const days = new Map<string, string[]>();
    for (const mc of machines) {
      const ds = per.get(mc)!.recent.filter((r) => r.milestones_confirmed.includes(m.id)).map((r) => dayOf(r.started_at)).filter(Boolean);
      if (ds.length) days.set(mc, [...new Set(ds)].sort());
    }
    const have = [...days.keys()];
    for (let i = 0; i < have.length; i++)
      for (let j = i + 1; j < have.length; j++) {
        let best: { g: number; a: string; b: string } | null = null;
        for (const a of days.get(have[i]!)!)
          for (const b of days.get(have[j]!)!) {
            const g = gapDays(a, b);
            if (g === null || g > cfg.parallel_days) continue;
            const newest = a > b ? a : b;
            if (!best || g < best.g || (g === best.g && newest > (best.a > best.b ? best.a : best.b))) best = { g, a, b };
          }
        if (!best) continue;
        const [d1, d2] = [best.a, best.b].sort();
        out.push({
          date: d2!,
          flag: {
            project: p.slug,
            kind: "parallel_work",
            detail: `Computers ${have[i]} and ${have[j]} both have evidence on ${m.id} within ${best.g} day${best.g === 1 ? "" : "s"} (${d1}, ${d2}).`,
          },
        });
      }
  }
  return out;
}

function lastMoved(p: Project, per: Map<string, ProjectEvidence>): ProjectProgress["last_moved"] {
  let best: Project["change_history"][number] | null = null;
  for (const r of p.change_history) if (dayNum(r.date) !== null && (best === null || r.date >= best.date)) best = r;
  if (!best) return null;
  const tool = toolOf(best.agent);
  const machines = [...per].filter(
    ([, pe]) =>
      pe.recent.some((s) => dayOf(s.started_at) === best!.date && toolOf(s.agent) === tool) ||
      (pe.last_activity === best!.date && pe.last_tool !== null && toolOf(pe.last_tool) === tool),
  );
  return { date: best.date, agent: best.agent, machine: machines.length === 1 ? machines[0]![0] : null };
}

/** Merge every computer's evidence with the projects. A project's cost is null unless some computer knows it. */
export function buildLedger(evidence: Evidence[], projects: Project[], today: string, cfg: LedgerConfig): Ledger {
  const sorted = [...evidence].sort((a, b) => cmp(a.machine, b.machine));
  const reported = new Set(sorted.map((e) => e.machine));
  const silent = [...new Set(cfg.machines ?? [])].filter((m) => !reported.has(m));
  const machines: Ledger["machines"] = [
    ...sorted.map((e) => {
      const gap = gapDays(dayOf(e.generated_at), today);
      return { machine: e.machine, source: e.source, generated_at: e.generated_at, stale: gap === null || gap > cfg.drift_days, reporting: true };
    }),
    ...silent.map((m) => ({ machine: m, source: "not tracked", generated_at: null, stale: false, reporting: false })),
  ].sort((a, b) => cmp(a.machine, b.machine));
  // Sessions drive flags, cost and last-moved; GitHub items only add counts and step evidence.
  const tracked = sorted.filter((e) => e.source === "agentsview");
  const github = sorted.filter((e) => e.source === "github");
  // The github pseudo-machine never supplies cost, so it never makes a cost partial, even when it is not tracked.
  const untracked = sorted.filter((e) => e.source !== "agentsview" && e.source !== "github" && e.machine !== "github").length + silent.length;
  const out: ProjectProgress[] = [];
  for (const p of projects) {
    const per = new Map<string, ProjectEvidence>();
    for (const e of tracked) per.set(e.machine, e.per_project.find((x) => x.slug === p.slug) ?? emptyProject(p.slug));
    const evidence_by_machine: ProjectProgress["evidence_by_machine"] = {};
    for (const m of machines) {
      const pe = per.get(m.machine) ?? (m.source === "github" ? github.find((e) => e.machine === m.machine)?.per_project.find((x) => x.slug === p.slug) : undefined);
      const counted = m.source === "agentsview" || m.source === "github";
      evidence_by_machine[m.machine] = { sessions: counted ? (pe?.sessions ?? 0) : null, last_activity: pe?.last_activity ?? null, source: m.source };
    }
    const known = [...per.values()].filter((pe) => pe.cost_microdollars !== null);
    const cost = known.length ? known.reduce((a, pe) => a + pe.cost_microdollars!, 0) : null;
    const partial =
      cost !== null &&
      (known.some((pe) => pe.cost_partial) || [...per.values()].some((pe) => (pe.sessions ?? 0) > 0 && pe.cost_microdollars === null) || untracked > 0);

    const rows = [...per].flatMap(([m, pe]) => evidenceRows(m, pe));
    const own = computeFlags(p, rows, today, cfg);
    const covered = new Set(p.milestones.filter((m) => own.some((f) => f.kind === "parallel_work" && f.detail.includes(` on ${m.id} `))).map((m) => m.id));
    const flags = [...own.map((flag) => ({ flag, date: "" })), ...machineParallel(p, per, cfg, covered)];
    // computeFlags is already newest first; machine flags are placed by their newest date, ties after.
    const merged = flags.filter((f) => f.date === "").map((f) => f.flag);
    for (const f of flags.filter((x) => x.date !== "").sort((a, b) => cmp(b.date, a.date))) merged.push(f.flag);

    const pending: PendingReceipt[] = [];
    for (const [machine, pe] of per)
      for (const r of pe.receipts ?? []) if (!receiptRecorded(p, r)) pending.push({ machine, ...r });
    pending.sort((a, b) => receiptOrder(a, b) || cmp(a.machine, b.machine));

    out.push({
      slug: p.slug,
      status: p.status,
      ...steps(p),
      last_moved: lastMoved(p, per),
      flags: merged,
      evidence_by_machine,
      cost_microdollars: cost,
      cost_partial: partial,
      receipts_pending: pending,
    });
  }
  return {
    generated_at: cfg.now,
    machines,
    projects: out,
    unassigned: tracked.length ? tracked.reduce((a, e) => a + (e.unassigned ?? 0), 0) : null,
    system: tracked.length ? tracked.reduce((a, e) => a + (e.system ?? 0), 0) : null,
  };
}
