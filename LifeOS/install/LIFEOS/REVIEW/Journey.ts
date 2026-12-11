/**
 * Journey — where every complaint the principal made stands (Review ISA F22, ISC-255..264).
 *
 * One stage per complaint, computed from its Errata status and links and the Upgrades record it points to. Nothing
 * here sets a stage by hand: the only writers are linkSessionCommits (a candidate link, ISC-257) and setVerdict (the
 * principal's own tap, ISC-259). A candidate link never sets `fixed` (ISC-258). Nothing here reads or writes a Review
 * decision (ISC-261): complaints reach the decision slots only as an Upgrades record.
 *
 * The population is the principal's own complaints, corrections, bugs and requested changes (source `principal`).
 * Rows code wrote (job incidents, `detected` rows, backfill) never count (ISC-262). The same words filed the same day
 * through two doors (the prompt hook and /er, say) are one complaint: the earliest row stands for them.
 *
 * @version 1.1.0.0
 */
import { invariant } from "../TOOLS/Invariant";
import { dayKey, principalTimezone } from "../TOOLS/lib/Timezone";
import { addUpgrade, getUpgrade, type UpgradeInput } from "../TOOLS/Upgrades";
import { ErrataStore } from "../ERRATA/Store";
import type { Erratum, Kind } from "../ERRATA/Schema";

export type Stage = "new" | "answered" | "queued" | "working" | "applied" | "fixed" | "not-fixed" | "unanswered" | "closed";

/** Stage order as a person reads the path, with the words each one is shown under. */
export const STAGES: readonly Stage[] = ["new", "answered", "queued", "working", "applied", "fixed", "not-fixed", "unanswered", "closed"];
export const STAGE_LABEL: Record<Stage, string> = {
  new: "New", answered: "Followed up in session", queued: "Queued", working: "In work", applied: "Applied",
  fixed: "Fixed", "not-fixed": "Not fixed", unanswered: "Unanswered", closed: "Closed without a fix",
};

export interface ComplaintRow {
  id: string;
  ts: string;
  kind: string;
  channel: string;
  frustration: number | null;
  /** The principal's own words, whitespace collapsed, clipped to 200 characters. */
  text: string;
  stage: Stage;
  /** First 12 characters of the candidate commit, when the session committed after the complaint. */
  commit: string | null;
  upgrade_id: string | null;
  upgrade_status: string | null;
  /** The Work card that carries its fix, when one is linked. */
  issue: string | null;
  verdict: "fixed" | "not-fixed" | null;
}

export interface AngerDay { day: string; complaints: number; angry: number; score: number }

export interface Journey {
  as_of: string;
  window_days: number;
  /** The window's first and last instants (ISC-815), so a page can name the range it shows. */
  since?: string;
  until?: string;
  total: number;
  totals: Record<Stage, number>;
  /** Share of complaints with any answer: every stage but new, unanswered and not-fixed. Null when total is 0. */
  answered_rate: number | null;
  /** Share proven or confirmed fixed. Null when total is 0. */
  fixed_rate: number | null;
  anger: AngerDay[];
  rows: ComplaintRow[];
}

/**
 * The window: `days` back from now, or `since`/`until` (ISC-815). `until` past now reads as now. A complaint's stage always
 * reads against `now`, never the window's end, so a window that ends last week still shows today's stage.
 */
export interface JourneyOpts { days?: number; limit?: number; now?: Date; since?: Date; until?: Date }

/** The instant a calendar day (YYYY-MM-DD) starts in a zone. Pure. */
export function zonedDayStart(day: string, tz: string = principalTimezone()): number {
  const [y, m, d] = day.split("-").map(Number);
  invariant(Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d), `zonedDayStart takes YYYY-MM-DD, got ${day}`);
  const utc = Date.UTC(y!, m! - 1, d!);
  const offset = (ms: number): number => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
    const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(ms / 1000) * 1000;
  };
  // Twice, so a day that starts on the far side of a clock change still lands on its own midnight.
  const first = utc - offset(utc);
  return utc - offset(first);
}

/** A commit the record holds: when it landed, the session that made it, and its full sha. */
export interface SessionCommit { ts: string; session: string; sha: string }

/** What Journey reads and writes through; every field defaults to the live store. Tests pass temp stores. */
export interface JourneyDeps {
  store?: ErrataStore;
  /** The status of an Upgrades record, or null when there is none by that id. */
  upgradeStatus?: (id: string) => string | null;
  /** Replay commit rows written on or after a UTC day (YYYY-MM-DD). */
  commits?: (fromDay: string) => SessionCommit[];
  /** The zone the anger series is cut in; the principal's by default. */
  tz?: string;
}

/** The kinds that are the principal telling us something is wrong or must change. */
export const COMPLAINT_KINDS: ReadonlySet<Kind> = new Set<Kind>(["complaint", "correction", "bug", "feature-request"]);
export const DEFAULT_DAYS = 30;
export const DEFAULT_LIMIT = 200;
/** A complaint younger than this with no answer yet is new, not unanswered. */
export const NEW_HOURS = 48;
/** How far back linkSessionCommits looks for complaints without a commit. */
export const LINK_DAYS = 14;
export const VERDICT_FIXED = "verdict:fixed";
export const VERDICT_NOT_FIXED = "verdict:not-fixed";
/** Stages that carry no answer: nothing reached the complaint yet, or the principal said the fix did not hold. */
const UNANSWERED: ReadonlySet<Stage> = new Set<Stage>(["new", "unanswered", "not-fixed"]);
const DAY_MS = 86_400_000;
const SHA_RE = /^[0-9a-f]{40}$/;

const isComplaint = (e: Erratum): boolean => e.source === "principal" && COMPLAINT_KINDS.has(e.kind);

/** A standing directive with no change after this long gets its Upgrades record (ISC-268). */
export const DIRECTIVE_WAIT_HOURS = 48;
/** How far back the directive promotion looks: an older one has already had its chance. */
export const DIRECTIVE_DAYS = 14;

/**
 * Files one Upgrades record for each standing directive still unanswered after DIRECTIVE_WAIT_HOURS: no commit link,
 * no record, no fix, no tap. The record answers the directive's own row, so a proof on it can close the row, and the
 * row gains the record as links.upgrade_id. Directives that work in their own session already followed never reach
 * the queue (ISC-268). Same-day copies are read merged, so a copy's commit link counts.
 */
export function promoteDirectives(opts: { now?: Date; dryRun?: boolean } = {}, deps: JourneyDeps & { addUpgrade?: (i: UpgradeInput) => { created: boolean; id: string; reason?: string } } = {}): { filed: number; checked: number } {
  const now = (opts.now ?? new Date()).getTime();
  const store = deps.store ?? new ErrataStore();
  const add = deps.addUpgrade ?? addUpgrade;
  const rows = complaintPopulation(store.all(), deps.tz).filter((e) => {
    const age = now - Date.parse(e.ts);
    return (e.tags ?? []).includes("directive") && age >= DIRECTIVE_WAIT_HOURS * 3_600_000 && age <= DIRECTIVE_DAYS * DAY_MS
      && !e.links?.commit && !e.links?.upgrade_id && verdictOf(e) === null && !["fixed", "wontfix", "duplicate"].includes(e.status);
  });
  let filed = 0;
  for (const e of rows) {
    if (opts.dryRun) { filed++; continue; }
    const sid = e.context?.session_id;
    const res = add({
      claim: rowText(e.complaint, 900),
      source: "directive",
      current_state: `Stated by the principal on ${e.ts.slice(0, 10)}; no change followed in its session within ${DIRECTIVE_WAIT_HOURS} hours.`,
      confidence: 0.9,
      ...(sid ? { session_id: sid, evidence: [`session:${sid}`] } : {}),
      answers: [e.id],
    });
    if (!res.created) continue;
    filed++;
    const links = { ...e.links, upgrade_id: res.id };
    invariant(Object.keys(e.links ?? {}).every((k) => (links as Record<string, unknown>)[k] === (e.links as Record<string, unknown>)[k]), `promoteDirectives keeps every other link on ${e.id}`);
    store.patch(e.id, { links });
  }
  return { filed, checked: rows.length };
}

/** Longest row text the page shows. */
export const ROW_TEXT_MAX = 200;

/**
 * A complaint as one row line: paste wrappers gone, whitespace collapsed, and a long one cut at the last word that
 * fits with an ellipsis, never mid-word (ISC-267). Pure.
 */
export function rowText(complaint: string, max = ROW_TEXT_MAX): string {
  const t = complaint.replace(/<\/?pasted_content[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "") + "…";
}

/** Status order for a fold: a later copy whose status is further along carries the group. */
const STATUS_RANK: Record<string, number> = { new: 0, enriched: 1, triaged: 2, wontfix: 3, duplicate: 3, fixed: 4 };
const rankOf = (s: string | undefined): number => STATUS_RANK[s ?? ""] ?? 0;

/**
 * The principal's complaints, one row per complaint: the same words the same day through a second door fold onto the
 * first, keeping its id so a tap patches it. The fold merges, never drops (ISC-265): the group keeps every link any
 * copy carries (the first copy's value wins a key both hold), every tag in time order, the highest frustration, and the
 * status furthest along. The input rows are never mutated. Pure.
 */
export function complaintPopulation(rows: Erratum[], tz = principalTimezone()): Erratum[] {
  const byKey = new Map<string, Erratum>();
  const out: Erratum[] = [];
  for (const e of [...rows].filter(isComplaint).sort((a, b) => a.ts.localeCompare(b.ts))) {
    const key = `${dayKey(e.ts, tz) ?? e.ts.slice(0, 10)}|${e.complaint.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 500)}`;
    const first = byKey.get(key);
    if (!first) {
      const copy: Erratum = { ...e, links: { ...(e.links ?? {}) }, tags: [...(e.tags ?? [])] };
      byKey.set(key, copy);
      out.push(copy);
      continue;
    }
    first.links = { ...(e.links ?? {}), ...first.links };
    for (const t of e.tags ?? []) if (!first.tags.includes(t)) first.tags.push(t);
    if (typeof e.frustration === "number" && (typeof first.frustration !== "number" || e.frustration > first.frustration)) first.frustration = e.frustration;
    if (rankOf(e.status) > rankOf(first.status)) first.status = e.status;
  }
  return out;
}

/** The latest verdict the principal tapped on this complaint, from its tags. */
export function verdictOf(e: Pick<Erratum, "tags">): "fixed" | "not-fixed" | null {
  for (let i = (e.tags ?? []).length - 1; i >= 0; i--) {
    if (e.tags[i] === VERDICT_FIXED) return "fixed";
    if (e.tags[i] === VERDICT_NOT_FIXED) return "not-fixed";
  }
  return null;
}

/**
 * The one stage of a complaint (ISC-255). In order: the principal's not-fixed verdict; fixed status; a closing status;
 * the Upgrades record it points to (applied or verified, accepted, recommended; an expired or rejected record is no
 * answer); a candidate commit from its own session; under NEW_HOURS old; otherwise unanswered. Pure.
 */
export function stageOf(e: Erratum, upgradeStatus: string | null, now: Date): Stage {
  if (verdictOf(e) === "not-fixed") return "not-fixed";
  if (e.status === "fixed") return "fixed";
  if (e.status === "wontfix" || e.status === "duplicate") return "closed";
  if (upgradeStatus === "applied" || upgradeStatus === "verified") return "applied";
  if (upgradeStatus === "accepted") return "working";
  if (upgradeStatus === "recommended") return "queued";
  if (e.links?.commit) return "answered";
  if (now.getTime() - Date.parse(e.ts) < NEW_HOURS * 3_600_000) return "new";
  return "unanswered";
}

const liveUpgradeStatus = (id: string): string | null => getUpgrade(id)?.status ?? null;

/** Where every complaint in the window stands, its totals, and the anger series. Reads only. */
export function journey(opts: JourneyOpts = {}, deps: JourneyDeps = {}): Journey {
  const now = opts.now ?? new Date();
  const days = opts.days ?? DEFAULT_DAYS, limit = opts.limit ?? DEFAULT_LIMIT;
  const tz = deps.tz ?? principalTimezone();
  const store = deps.store ?? new ErrataStore();
  const statusOf = deps.upgradeStatus ?? liveUpgradeStatus;
  const cache = new Map<string, string | null>();
  const upgrade = (id: string | undefined): string | null => {
    if (!id) return null;
    if (!cache.has(id)) cache.set(id, statusOf(id));
    return cache.get(id)!;
  };
  const end = Math.min(opts.until?.getTime() ?? now.getTime(), now.getTime());
  const from = opts.since ? opts.since.getTime() : end - days * DAY_MS;
  invariant(Number.isFinite(from) && Number.isFinite(end) && from <= end, "journey's window starts before it ends");
  const windowDays = opts.since ? Math.max(1, Math.round((end - from) / DAY_MS)) : days;
  const inWindow = complaintPopulation(store.all(), tz).filter((e) => { const t = Date.parse(e.ts); return t >= from && t <= end; });
  const totals = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>;
  const rows: ComplaintRow[] = inWindow.map((e) => {
    const upgradeId = e.links?.upgrade_id ?? null;
    const upgradeStatus = upgrade(upgradeId ?? undefined);
    const stage = stageOf(e, upgradeStatus, now);
    totals[stage]++;
    return {
      id: e.id, ts: e.ts, kind: e.kind, channel: e.channel, frustration: e.frustration,
      // Strip the harness wrapper from pasted dictation before displaying the user's words.
      text: rowText(e.complaint), stage,
      commit: e.links?.commit ?? null, upgrade_id: upgradeId, upgrade_status: upgradeStatus, issue: e.links?.issue ?? null, verdict: verdictOf(e),
    };
  });
  const byDay = new Map<string, AngerDay>();
  for (const e of inWindow) {
    const day = dayKey(e.ts, tz);
    if (!day) continue;
    const d = byDay.get(day) ?? { day, complaints: 0, angry: 0, score: 0 };
    d.complaints++;
    if ((e.frustration ?? 0) >= 2) d.angry++;
    d.score += e.frustration ?? 0;
    byDay.set(day, d);
  }
  // Oldest day first, with every day of the window present: a day with no complaint is a zero row, so the series
  // reads left to right as time and a quiet day shows as quiet.
  const anger: AngerDay[] = [];
  for (let t = from; t <= end; t += DAY_MS) {
    const day = dayKey(new Date(t).toISOString(), tz);
    if (day && anger.at(-1)?.day !== day) anger.push(byDay.get(day) ?? { day, complaints: 0, angry: 0, score: 0 });
  }
  const today = dayKey(new Date(end).toISOString(), tz);
  if (today && anger.at(-1)?.day !== today) anger.push(byDay.get(today) ?? { day: today, complaints: 0, angry: 0, score: 0 });
  const total = rows.length;
  const answered = rows.filter((r) => !UNANSWERED.has(r.stage)).length;
  return {
    as_of: now.toISOString(), window_days: windowDays, since: new Date(from).toISOString(), until: new Date(end).toISOString(), total, totals,
    answered_rate: total ? answered / total : null,
    fixed_rate: total ? totals.fixed / total : null,
    anger: total ? anger : [],
    rows: rows.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, Math.max(0, limit)),
  };
}

/**
 * The principal's own tap on a complaint (ISC-259). Fixed patches the erratum to `fixed` and tags it verdict:fixed;
 * Not fixed tags it verdict:not-fixed and, when it read fixed, reopens it to `triaged`, so the next read shows it
 * not fixed. One verdict tag is kept: the newest replaces any older one. Refuses any id that is not a principal row.
 * Who may call this is the caller's to check (the HTTP door).
 */
export function setVerdict(id: string, fixed: boolean, deps: JourneyDeps = {}): { ok: boolean; reason?: string } {
  const store = deps.store ?? new ErrataStore();
  const e = store.get(id);
  if (!e) return { ok: false, reason: "not_found" };
  if (e.source !== "principal") return { ok: false, reason: "not_a_principal_row" };
  if (!COMPLAINT_KINDS.has(e.kind)) return { ok: false, reason: "not_a_complaint" };
  const tags = [...(e.tags ?? []).filter((t) => t !== VERDICT_FIXED && t !== VERDICT_NOT_FIXED), fixed ? VERDICT_FIXED : VERDICT_NOT_FIXED];
  const patch: { tags: string[]; status?: "fixed" | "triaged" } = { tags };
  if (fixed) patch.status = "fixed";
  else if (e.status === "fixed") patch.status = "triaged";
  invariant(e.source === "principal", `setVerdict writes only principal rows (${id})`);
  invariant(tags.filter((t) => t.startsWith("verdict:")).length === 1, `setVerdict leaves exactly one verdict tag on ${id}`);
  invariant(fixed ? patch.status === "fixed" : patch.status !== "fixed", `setVerdict status follows the tap on ${id}`);
  store.patch(id, patch);
  return { ok: true };
}

/** Commit rows from the record (Replay `commit` stream, written by CommitOwn recordCommit) on or after a UTC day. */
export function replayCommits(fromDay: string): SessionCommit[] {
  const { scan } = require("../REPLAY/index") as typeof import("../REPLAY/index");
  const out: SessionCommit[] = [];
  for (const r of scan({ streams: ["commit"], fromDate: fromDay }).rows) {
    const sha = (r.data as { commit_sha1?: unknown } | null)?.commit_sha1;
    if (r.stream === "commit" && typeof r.session === "string" && r.session && typeof sha === "string" && SHA_RE.test(sha)) out.push({ ts: r.ts, session: r.session, sha });
  }
  return out;
}

/**
 * A candidate answer for each complaint (ISC-257): for every principal complaint of the last LINK_DAYS days with a
 * session id and no links.commit, the first commit row from the same session with a later timestamp becomes
 * links.commit (its first 12 characters). Status never changes (ISC-258). dryRun counts what it would link.
 */
export function linkSessionCommits(opts: { now?: Date; dryRun?: boolean } = {}, deps: JourneyDeps = {}): { linked: number; checked: number } {
  const now = opts.now ?? new Date();
  const store = deps.store ?? new ErrataStore();
  const from = now.getTime() - LINK_DAYS * DAY_MS;
  const candidates = store.all().filter((e) => isComplaint(e) && !e.links?.commit && typeof e.context?.session_id === "string" && e.context.session_id && Date.parse(e.ts) >= from);
  if (!candidates.length) return { linked: 0, checked: 0 };
  const commits = (deps.commits ?? replayCommits)(new Date(from).toISOString().slice(0, 10))
    .filter((c) => SHA_RE.test(c.sha) && Number.isFinite(Date.parse(c.ts)))
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const bySession = new Map<string, SessionCommit[]>();
  for (const c of commits) bySession.set(c.session, [...(bySession.get(c.session) ?? []), c]);
  let linked = 0;
  for (const e of candidates) {
    const after = Date.parse(e.ts);
    const hit = bySession.get(e.context.session_id!)?.find((c) => Date.parse(c.ts) > after);
    if (!hit) continue;
    linked++;
    if (opts.dryRun) continue;
    const commit = hit.sha.slice(0, 12);
    const links = { ...e.links, commit };
    invariant(/^[0-9a-f]{12}$/.test(commit), `linkSessionCommits writes a 12-character sha on ${e.id}`);
    invariant(Object.keys(e.links ?? {}).every((k) => k === "commit" || (links as Record<string, unknown>)[k] === (e.links as Record<string, unknown>)[k]), `linkSessionCommits keeps every other link on ${e.id}`);
    store.patch(e.id, { links });
  }
  return { linked, checked: candidates.length };
}
