#!/usr/bin/env bun
/**
 * MemoryVitals — whether the memory of the principal, the assistant and the people around them is alive.
 *
 * It answers three questions from records on disk and nothing else:
 *   cadence   how often each of the five memories is updated
 *   health    whether the parts that keep them are running
 *   learning  whether what is said in a conversation is heard, kept, grounded, used and acted on
 *
 * The verdict is the worst of the three, never an average, and a learning stage with no measurement reads
 * "Not measured" and holds the verdict at watch or worse: a memory that is written faithfully and never learns
 * must not read green.
 *
 * It reports counts, dates and states only. `collect` reduces every source to numbers before `assess` sees it, so
 * no entry, proposal, episode, message, name, handle, session id or path can reach the output.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/MemoryVitals.ts            the read in plain words
 *   bun LIFEOS/TOOLS/MemoryVitals.ts --json     the same as JSON (what Pulse /memory/health draws)
 *
 * Reads: the Cortex ledger, the two hot-memory files and their entry ages, the proposal queue, reviewer runs, the
 * memory self-check log, the source-check state, Memento episodes, the People store and its dossier summary, and the
 * commit dates of the identity files and the contact list. Writes nothing.
 * Criteria: the Pulse ISA, F59 (ISC-1151..1156).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getMemoryDir } from "./Paths";
import { MAX_ENTRIES, parseMemoryContent } from "./MemoryWriter";
import { CONTACTS_PATH, DA_IDENTITY_PATH, DA_MEMORY_PATH, PENDING_PROPOSALS_PATH, PRINCIPAL_IDENTITY_PATH, PRINCIPAL_MEMORY_PATH } from "./MemoryTypes";
import { DEFAULT_STORE_PATH, readStore } from "./MemoryEntryMeta";
import { PATHS as VERIFY_PATHS, TARGET_FILES, liveStatus, readState, type Target } from "./MemoryVerify";
import { DEFAULT_CORTEX_THRESHOLDS } from "./CortexHealth";
import { eventsPath } from "./lib/CortexLedgerCore";
import { isTerminalStatus, loadProposalQueue } from "../PULSE/lib/memory-proposals";
import { listEpisodes, mementoDir } from "../MEMENTO/lib";
import { readContacts, readRuns } from "../PEOPLE/store";
import { sourceFreshness } from "../PEOPLE/query";
import { coverage } from "../PEOPLE/Profiles";
import { dossierSummary } from "../PEOPLE/DossierStore";
import { DUE_DAYS } from "../PEOPLE/Dossier";

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const STRIP_DAYS = 30;

/** Where each line between healthy, watch and wrong sits. One table, so the page and the tests read the same limits. */
export const LIMITS = {
  hotWatchDays: 7, hotBadDays: 21,
  identityWatchDays: 30, identityBadDays: 90,
  peopleWatchHours: 3, peopleBadHours: 48,
  conversationWatchHours: 24, conversationBadHours: 72,
  /** Heard looks at conversations that ended between these many days ago, so a review has had a day to happen. */
  heardFromDays: 1, heardToDays: 8, heardBadShare: 0.5, heardWatchShare: 0.8,
  decisionBadDays: 14,
  reviewerOkShare: 0.95, reviewerWatchShare: 0.8, reviewerWatchHours: 24, reviewerBadDays: 7,
  lagWatchHours: 6, lagBadHours: 24,
  selfCheckStaleHours: 24,
  groundedWatchShare: 0.5, verifyStaleDays: 14,
} as const;

export type State = "ok" | "watch" | "bad" | "unknown";
export interface Check { key: string; name: string; state: State; readout: string; detail: string }
export interface Answer { key: "cadence" | "health" | "learning"; question: string; state: State; line: string; checks: Check[] }
export interface MemoryRow { key: string; title: string; holds: string; state: State; last: string | null; week: number; month: number; days: number[]; unit: string; note: string }
export interface Stage { key: string; title: string; asks: string; state: State; measured: boolean; readout: string; detail: string; share: number | null; facts: Array<{ k: string; v: string }> }
export interface Vitals {
  available: true;
  generated_at: string;
  state: State;
  line: string;
  counts: Record<State, number>;
  answers: Answer[];
  memories: MemoryRow[];
  loop: Stage[];
}

// ── inputs: numbers only ───────────────────────────────────────────────────────────────────────────────────────────

export interface HotIn { writes: number[]; entries: number | null; cap: number; medianAgeDays: number | null }
export interface Inputs {
  now: number;
  hot: { principal: HotIn; assistant: HotIn };
  identity: { changes: number[]; last: number | null; source: "commits" | "files" | "none" };
  people: {
    available: boolean; records: number; ownWords: number; listWritten: number; listLanded: number; active: number; current: number;
    topKnown: number; topOf: number; refreshed: number[]; lastSync: number | null; sources: number; staleSources: number;
    skippedSources: number;
    dossiers: { total: number; newest: number | null; quiet: number; stuck: number };
  };
  conversations: { ended: number[]; week: Record<string, number>; lagHours: number | null };
  heard: { total: number; reviewed: number; failed: number; changed: number; uncounted: number };
  reviewer: { runs: number; ok: number; lastOk: number | null };
  proposals: { available: boolean; waiting: number[]; relationship: number; decided: number[]; limit: number };
  grounding: { available: boolean; live: number; checked: number; supported: number; noEvidence: number; contradicted: number; outdated: number; errors: number; lastChecked: number | null };
  selfCheck: { ts: number | null; critical: number; warn: number; ok: number; withheld: number };
}

export interface VitalsPaths {
  ledger: string; proposals: string; reviewerRuns: string; healthLog: string; verifyState: string; metaStore: string;
  principalMemory: string; assistantMemory: string; identityFiles: string[]; contactList: string;
}

export function livePaths(): VitalsPaths {
  const obs = join(getMemoryDir(), "OBSERVABILITY");
  return {
    ledger: eventsPath(), proposals: PENDING_PROPOSALS_PATH, reviewerRuns: join(obs, "reviewer-runs.jsonl"), healthLog: join(obs, "memory-health.jsonl"),
    verifyState: VERIFY_PATHS.state, metaStore: DEFAULT_STORE_PATH, principalMemory: PRINCIPAL_MEMORY_PATH, assistantMemory: DA_MEMORY_PATH,
    identityFiles: [PRINCIPAL_IDENTITY_PATH, DA_IDENTITY_PATH], contactList: CONTACTS_PATH,
  };
}

// ── reading ────────────────────────────────────────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const ms = (v: unknown): number => (typeof v === "string" || typeof v === "number" ? new Date(v).getTime() : NaN);
const finite = (xs: number[]): number[] => xs.filter((x) => Number.isFinite(x));
/** A stored count as a whole number, or 0: a value that is not a count is never shown. */
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const fileSize = (p: string): number => { try { return statSync(p).size; } catch { return 0; } };
/** The conversation channels the page may name; anything else is counted as "other". */
const CHANNELS = new Set(["terminal", "text", "call", "note"]);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function jsonl(path: string, keep?: (line: string) => boolean): Row[] {
  if (!existsSync(path)) return [];
  const out: Row[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line || (keep && !keep(line))) continue;
    try { const r = JSON.parse(line); if (r && typeof r === "object") out.push(r as Row); } catch { /* a torn line is skipped */ }
  }
  return out;
}

/** The last complete JSON row of a log that is too large to read whole. */
function lastRow(path: string, tailBytes = 512 * 1024): Row | null {
  if (!existsSync(path)) return null;
  const size = statSync(path).size;
  const len = Math.min(size, tailBytes);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  const lines = buf.toString("utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { try { const r = JSON.parse(lines[i]!); if (r && typeof r === "object") return r as Row; } catch { /* the first line of a tail is usually cut */ } }
  return null;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}

/**
 * When the given files changed, from the repository that holds them: each commit that touched one over the strip
 * window, plus the file date of any that carries a change not committed yet. A file date alone is not a change (a
 * tool can rewrite a file as it was), so it counts only when the repository says the content differs. Null when no
 * repository holds the files.
 */
function commitTimes(files: string[], now: number): number[] | null {
  const real: string[] = [];
  for (const f of files) { try { real.push(realpathSync(f)); } catch { /* absent on a fresh install */ } }
  if (!real.length) return null;
  const git = (...args: string[]): string | null => {
    try {
      const p = Bun.spawnSync(["git", "-C", dirname(real[0]!), ...args, "--", ...real], { stdout: "pipe", stderr: "ignore", timeout: 8_000 });
      return p.exitCode === 0 ? new TextDecoder().decode(p.stdout) : null;
    } catch { return null; }
  };
  const log = git("log", "--since=" + new Date(now - (STRIP_DAYS + 1) * DAY).toISOString(), "--format=%aI");
  if (log === null) return null;
  const times = finite(log.split("\n").filter(Boolean).map((l) => Date.parse(l)));
  const dirty = git("status", "--porcelain");
  if (dirty) for (const f of real) { if (dirty.includes(f.split("/").pop()!)) { try { times.push(statSync(f).mtimeMs); } catch { /* gone */ } } }
  return times;
}

function readHot(path: string, label: string, ledgerRows: Row[], metaFiles: Record<string, Record<string, { first_seen?: string }>>, now: number): { hot: HotIn; entries: string[] } {
  const base = path.split("/").pop()!;
  let entries: string[] | null = null;
  try { if (existsSync(path)) entries = parseMemoryContent(readFileSync(path, "utf8")).entries; } catch { entries = null; }
  const writes = finite(ledgerRows.filter((r) => typeof r.file === "string" && (r.file as string).endsWith(base) && !r.rejected).map((r) => ms(r.ts)));
  const metaKey = Object.keys(metaFiles).find((k) => k === label || k.endsWith(base));
  const ages = metaKey ? finite(Object.values(metaFiles[metaKey]!).map((m) => (now - ms(m.first_seen)) / DAY)) : [];
  const mid = median(ages);
  return { hot: { writes, entries: entries ? entries.length : null, cap: MAX_ENTRIES, medianAgeDays: mid === null ? null : Math.round(mid) }, entries: entries ?? [] };
}

/** Every source reduced to numbers. Text read here (entries, session ids) is used to count and join, and never returned. */
export function collect(now: number = Date.now(), paths: VitalsPaths = livePaths()): Inputs {
  const ledgerRows = jsonl(paths.ledger, (l) => l.includes('"memory/set"')).filter((r) => r.kind === "memory/set");
  let metaFiles: Record<string, Record<string, { first_seen?: string }>> = {};
  try { metaFiles = readStore(paths.metaStore).files ?? {}; } catch { /* no ages yet */ }
  const principal = readHot(paths.principalMemory, TARGET_FILES.principal, ledgerRows, metaFiles, now);
  const assistant = readHot(paths.assistantMemory, TARGET_FILES.assistant, ledgerRows, metaFiles, now);

  // identity files and the contact list: commit dates where a repository holds them, file dates otherwise
  const idFiles = [...paths.identityFiles, paths.contactList];
  const mtimes = finite(idFiles.map((f) => { try { return statSync(f).mtimeMs; } catch { return NaN; } }));
  const commits = commitTimes(idFiles, now);
  // With a repository the last change is its newest commit or uncommitted edit; a file older than the window still
  // has a date, so the file dates stand in when the window holds no commit.
  const idTimes = commits ?? mtimes;
  const idLast = Math.max(-Infinity, ...(idTimes.length ? idTimes : mtimes));
  const identity: Inputs["identity"] = { changes: idTimes, last: Number.isFinite(idLast) ? idLast : null, source: commits ? "commits" : mtimes.length ? "files" : "none" };

  // people
  let people: Inputs["people"] = { available: false, records: 0, ownWords: 0, listWritten: 0, listLanded: 0, active: 0, current: 0, topKnown: 0, topOf: 0, refreshed: [], lastSync: null, sources: 0, staleSources: 0, skippedSources: 0, dossiers: { total: 0, newest: null, quiet: 0, stuck: 0 } };
  try {
    const records = readContacts();
    const runs = readRuns();
    const d = dossierSummary(now, DUE_DAYS);
    const dossiers = { total: d.total, newest: d.newest ? Date.parse(d.newest) : null, quiet: d.quiet, stuck: d.stuck };
    if (records.length || runs.length || d.total) {
      const cov = coverage(records, new Date(now).toISOString(), paths.contactList);
      const fresh = sourceFreshness(now, runs);
      const ran = fresh.filter((s) => s.lastOk || s.lastStatus);
      const synced = finite(runs.filter((r) => r.sources?.merge?.status === "ok").map((r) => Date.parse(r.at)));
      // Expected states are not failures: `skipped` means the source is not configured,
      // `blocked` is Apple Contacts under the launchd job (DOCUMENTATION/Setup/People.md).
      // Only a failed source, or a synced-then-stale one, counts as stale (#3447).
      const staleSources = ran.filter((s) =>
        s.lastStatus === "failed" || (s.stale && (!s.lastStatus || s.lastStatus === "ok")),
      ).length;
      const skippedSources = ran.filter((s) => s.lastStatus === "skipped" || s.lastStatus === "blocked").length;
      people = {
        available: true, records: records.length, ownWords: records.filter((r) => !!r.relationship?.trim()).length,
        listWritten: cov.curated.written, listLanded: cov.curated.landed, active: cov.profiles.active, current: cov.profiles.current,
        topKnown: cov.top25.known, topOf: cov.top25.of, refreshed: finite(records.map((r) => (r.summary_updated ? Date.parse(r.summary_updated) : NaN))),
        lastSync: synced.length ? Math.max(...synced) : null, sources: ran.length, staleSources, skippedSources, dossiers,
      };
    }
  } catch { /* the People store is unreadable: it reads as no record, never as healthy */ }

  // conversations, and which of them a memory review read
  const runRows = jsonl(paths.reviewerRuns);
  const bySession = new Map<string, Row[]>();
  for (const r of runRows) { const id = String(r.transcript ?? "").match(UUID)?.[0]; if (id) bySession.set(id, [...(bySession.get(id) ?? []), r]); }
  const finished = (r: Row) => r.ok === true && !r.skipped;
  const conversations: Inputs["conversations"] = { ended: [], week: {}, lagHours: null };
  const heard: Inputs["heard"] = { total: 0, reviewed: 0, failed: 0, changed: 0, uncounted: 0 };
  try {
    const root = mementoDir();
    const lags: number[] = [];
    for (const s of listEpisodes(root)) {
      const ended = Date.parse(s.episode.ended);
      if (!Number.isFinite(ended)) continue;
      conversations.ended.push(ended);
      const age = now - ended;
      if (age >= 0 && age < 7 * DAY) {
        // Only a channel this tool knows is named: a stored value is never echoed as a label.
        const ch = CHANNELS.has(s.episode.channel) ? s.episode.channel : "other";
        conversations.week[ch] = (conversations.week[ch] ?? 0) + 1;
        try { lags.push(Math.max(0, statSync(join(root, s.path)).mtimeMs - ended) / HOUR); } catch { /* moved under us */ }
      }
      if (age < LIMITS.heardFromDays * DAY || age >= LIMITS.heardToDays * DAY) continue;
      const sessions = s.episode.raw.filter((p) => p.startsWith("session:")).map((p) => p.slice("session:".length));
      if (s.episode.channel !== "terminal" || !sessions.length) { heard.uncounted++; continue; }
      const rs = sessions.flatMap((id) => bySession.get(id) ?? []);
      heard.total++;
      if (rs.some(finished)) {
        heard.reviewed++;
        if (rs.some((r) => finished(r) && Number((r.dispatch_summary as { total?: number } | undefined)?.total ?? 0) > 0)) heard.changed++;
      } else if (rs.some((r) => r.ok === false && !r.skipped)) heard.failed++;
    }
    const mid = median(lags);
    conversations.lagHours = mid === null ? null : Math.round(mid * 10) / 10;
  } catch {
    // One unreadable file must not leave a partial count that reads as healthy: the whole reading becomes no record.
    conversations.ended = []; conversations.week = {}; conversations.lagHours = null;
    Object.assign(heard, { total: 0, reviewed: 0, failed: 0, changed: 0, uncounted: 0 });
  }

  const week = runRows.filter((r) => { const t = ms(r.ts); return now - t < 7 * DAY && now - t >= 0 && !r.skipped; });
  const okTimes = finite(runRows.filter(finished).map((r) => ms(r.ts)));
  const reviewer: Inputs["reviewer"] = { runs: week.length, ok: week.filter((r) => r.ok === true).length, lastOk: okTimes.length ? Math.max(...okTimes) : null };

  // proposals: lasting changes that wait for a decision
  const queue = existsSync(paths.proposals) ? loadProposalQueue(paths.proposals) : [];
  const open = queue.filter((p) => !isTerminalStatus(p.status));
  const proposals: Inputs["proposals"] = {
    // A queue file with content but no row that parses is unreadable, never an empty queue.
    available: existsSync(paths.proposals) && (queue.length > 0 || fileSize(paths.proposals) === 0),
    // A waiting row with no usable date still waits: it is counted as waiting from now.
    waiting: open.map((p) => { const t = Date.parse(p.ts); return Number.isFinite(t) ? t : now; }),
    relationship: open.filter((p) => p.target_kind === "identity" || p.target_kind === "contacts").length,
    decided: finite(queue.filter((p) => isTerminalStatus(p.status) && p.status !== "auto-applied").map((p) => Date.parse(String((p as unknown as Row).resolved_at ?? p.ts)))),
    limit: DEFAULT_CORTEX_THRESHOLDS.proposalBacklog,
  };

  // grounding: verdicts on the entries in memory now
  const targets: Target[] = [...principal.entries.map((entry) => ({ file: TARGET_FILES.principal, entry })), ...assistant.entries.map((entry) => ({ file: TARGET_FILES.assistant, entry }))];
  const live = liveStatus(targets, readState(paths.verifyState));
  const v = live.by_verdict;
  const grounding: Inputs["grounding"] = {
    available: existsSync(paths.verifyState), live: live.live, checked: live.checked, supported: v.supported ?? 0, noEvidence: v["no-evidence"] ?? 0,
    contradicted: v.contradicted ?? 0, outdated: v.outdated ?? 0, errors: v.error ?? 0, lastChecked: live.last_checked ? Date.parse(live.last_checked) : null,
  };

  const h = lastRow(paths.healthLog);
  const counts = (h?.counts ?? {}) as { critical?: number; warn?: number; ok?: number };
  const selfCheck: Inputs["selfCheck"] = { ts: h && Number.isFinite(ms(h.ts)) ? ms(h.ts) : null, critical: count(counts.critical), warn: count(counts.warn), ok: count(counts.ok), withheld: count((h?.withheld_at_load as { total?: unknown } | undefined)?.total) };

  return { now, hot: { principal: principal.hot, assistant: assistant.hot }, identity, people, conversations, heard, reviewer, proposals, grounding, selfCheck };
}

// ── judging ────────────────────────────────────────────────────────────────────────────────────────────────────────

const RANK: Record<State, number> = { ok: 0, unknown: 1, watch: 2, bad: 3 };
const worst = (states: State[]): State => states.reduce<State>((w, s) => (RANK[s] > RANK[w] ? s : w), "ok");
/** An answer with a check that has no reading is never healthy: it reads watch. */
const answerState = (states: State[]): State => { const w = worst(states); return w === "unknown" ? "watch" : w; };
const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, one: string, many = one + "s") => n(x) + " " + (x === 1 ? one : many);
const pct = (share: number) => Math.round(share * 100) + "%";

export function ago(elapsed: number | null): string {
  if (elapsed === null || !Number.isFinite(elapsed)) return "no record";
  const m = Math.max(0, elapsed) / 60_000;
  if (m < 60) return Math.max(1, Math.round(m)) + " min ago";
  if (m < 48 * 60) return Math.round(m / 60) + " h ago";
  return Math.round(m / 1440) + " d ago";
}

function ageState(last: number | null, now: number, watch: number, bad: number): State {
  if (last === null) return "unknown";
  const age = now - last;
  return age > bad ? "bad" : age > watch ? "watch" : "ok";
}

/** Counts per rolling day, oldest first; the last cell is the most recent 24 hours. */
export function strip(times: number[], now: number, days = STRIP_DAYS): number[] {
  const out = new Array<number>(days).fill(0);
  for (const t of times) { const i = Math.floor((now - t) / DAY); if (i >= 0 && i < days) out[days - 1 - i]!++; }
  return out;
}
const within = (times: number[], now: number, days: number) => times.filter((t) => now - t >= 0 && now - t < days * DAY).length;
const latest = (times: number[]): number | null => (times.length ? Math.max(...times) : null);
const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

function memories(i: Inputs): MemoryRow[] {
  const now = i.now;
  const talked = within(i.conversations.ended, now, LIMITS.hotWatchDays) > 0;
  const hot = (key: string, title: string, holds: string, h: HotIn): MemoryRow => {
    const last = latest(h.writes);
    let state = ageState(last, now, LIMITS.hotWatchDays * DAY, LIMITS.hotBadDays * DAY);
    // A quiet week with no conversations has nothing to learn from, so it is not behind.
    if (state !== "unknown" && !talked) state = "ok";
    const note = h.entries === null ? "The memory file is not there yet" : n(h.entries) + " of " + n(h.cap) + " entries" + (h.medianAgeDays === null ? "" : " · a typical entry is " + plural(h.medianAgeDays, "day") + " old");
    return { key, title, holds, state, last: iso(last), week: within(h.writes, now, 7), month: within(h.writes, now, STRIP_DAYS), days: strip(h.writes, now), unit: "writes", note };
  };
  const p = i.people;
  const peopleTimes = [...p.refreshed, ...(p.dossiers.newest ? [p.dossiers.newest] : [])];
  const convLast = latest(i.conversations.ended);
  const weekTotal = Object.values(i.conversations.week).reduce((a, b) => a + b, 0);
  return [
    hot("principal", "What I know about you", "Working memory about you: preferences, roles and facts", i.hot.principal),
    hot("assistant", "What I know about myself", "Working memory about how I work and what I got wrong", i.hot.assistant),
    {
      key: "identity", title: "Who we are", holds: "The two identity files and the contact list", unit: "changes",
      state: i.identity.source === "none" ? "unknown" : ageState(i.identity.last, now, LIMITS.identityWatchDays * DAY, LIMITS.identityBadDays * DAY),
      last: iso(i.identity.last), week: within(i.identity.changes, now, 7), month: within(i.identity.changes, now, STRIP_DAYS), days: strip(i.identity.changes, now),
      note: i.identity.source === "commits" ? "Counted from the commit history" : i.identity.source === "files" ? "Counted from file dates; no commit history found" : "No identity files yet",
    },
    {
      key: "people", title: "The people around us", holds: "The people map and the dossiers", unit: "profiles refreshed",
      state: !p.available ? "unknown" : ageState(p.lastSync, now, LIMITS.peopleWatchHours * HOUR, LIMITS.peopleBadHours * HOUR),
      last: iso(p.available ? p.lastSync ?? latest(peopleTimes) : null), week: within(p.refreshed, now, 7), month: within(p.refreshed, now, STRIP_DAYS), days: strip(p.refreshed, now),
      note: !p.available ? "No people map yet" : n(p.records) + " people · " + n(p.ownWords) + " in your own words · " + plural(p.dossiers.total, "dossier"),
    },
    {
      key: "conversations", title: "What we talked about", holds: "A short memory of every conversation", unit: "conversations",
      state: ageState(convLast, now, LIMITS.conversationWatchHours * HOUR, LIMITS.conversationBadHours * HOUR),
      last: iso(convLast), week: weekTotal, month: within(i.conversations.ended, now, STRIP_DAYS), days: strip(i.conversations.ended, now),
      note: convLast === null ? "No conversations remembered yet" : Object.entries(i.conversations.week).sort((a, b) => b[1] - a[1]).map(([k, v]) => n(v) + " " + k).join(" · ") || "None this week",
    },
  ];
}

function healthChecks(i: Inputs): Check[] {
  const now = i.now, s = i.selfCheck, r = i.reviewer, p = i.people;
  const stale = s.ts !== null && now - s.ts > LIMITS.selfCheckStaleHours * HOUR;
  const share = r.runs ? r.ok / r.runs : null;
  const d = p.dossiers;
  const lag = i.conversations.lagHours;
  return [
    { key: "self-check", name: "Memory self-check", state: s.ts === null ? "unknown" : s.critical > 0 ? "bad" : s.warn > 0 || stale ? "watch" : "ok",
      readout: s.ts === null ? "No record" : n(s.ok) + " ok · " + n(s.warn) + " warn · " + n(s.critical) + " critical",
      detail: "The standing check of the memory files, their ledger and the reviewer. It last ran " + ago(s.ts === null ? null : now - s.ts) + "." },
    { key: "held-back", name: "Entries held back at load", state: s.ts === null ? "unknown" : s.withheld > 0 ? "watch" : "ok", readout: s.ts === null ? "No record" : n(s.withheld),
      detail: "Entries the loader held back instead of putting them in front of a session. Any held back is worth a look." },
    { key: "reviews-finished", name: "Reviews that finished", state: share === null ? "unknown" : share >= LIMITS.reviewerOkShare ? "ok" : share >= LIMITS.reviewerWatchShare ? "watch" : "bad",
      readout: share === null ? "None this week" : n(r.ok) + " of " + n(r.runs),
      detail: "Memory reviews in the last 7 days that ran to the end. Healthy is " + pct(LIMITS.reviewerOkShare) + " or more." },
    { key: "last-review", name: "Last finished review", state: r.lastOk === null ? "unknown" : now - r.lastOk > LIMITS.reviewerBadDays * DAY ? "bad" : now - r.lastOk > LIMITS.reviewerWatchHours * HOUR ? "watch" : "ok",
      readout: ago(r.lastOk === null ? null : now - r.lastOk), detail: "How long ago a memory review last ran to the end. More than a day is worth a look, more than a week is wrong." },
    { key: "people-sources", name: "People sources", state: !p.available || !p.sources ? "unknown" : p.staleSources === 0 ? "ok" : p.staleSources >= p.sources ? "bad" : "watch",
      readout: !p.available || !p.sources ? "No record" : n(p.sources - p.staleSources - p.skippedSources) + " of " + n(p.sources) + " current" + (p.skippedSources > 0 ? " (" + n(p.skippedSources) + " skipped: not configured, or needs a grant)" : ""),
      detail: "The sources the people map is built from (contacts, mail, calendar, messages and the rest), and how many synced on their last run. A source that is not configured, or that the launchd job cannot reach (Apple Contacts), is skipped, not stale." },
    { key: "dossiers", name: "Dossiers that keep failing", state: !p.available ? "unknown" : d.stuck > 0 ? "watch" : "ok", readout: !p.available ? "No record" : d.total ? n(d.stuck) + " of " + n(d.total) : "None stored",
      detail: "Dossiers whose update was refused three times running. " + plural(d.quiet, "dossier") + " untouched for " + DUE_DAYS + " days or more, which is normal when no new messages arrived." },
    { key: "written-down", name: "Conversations written down", state: lag === null ? "unknown" : lag > LIMITS.lagBadHours ? "bad" : lag > LIMITS.lagWatchHours ? "watch" : "ok",
      readout: lag === null ? "No record" : lag < 1 ? "within the hour" : "about " + Math.round(lag) + " h",
      detail: "The typical time between a conversation ending and its memory being written, over the last 7 days." },
    { key: "source-check", name: "Source check ran", state: i.grounding.lastChecked === null ? "unknown" : now - i.grounding.lastChecked > LIMITS.verifyStaleDays * DAY ? "watch" : "ok",
      readout: ago(i.grounding.lastChecked === null ? null : now - i.grounding.lastChecked), detail: "How long ago an entry in memory was last checked against the conversation it came from." },
  ];
}

function loop(i: Inputs): Stage[] {
  const now = i.now, h = i.heard, q = i.proposals, g = i.grounding;
  const share = h.total ? h.reviewed / h.total : null;
  const writes = within(i.hot.principal.writes, now, 7) + within(i.hot.assistant.writes, now, 7);
  const oldest = q.waiting.length ? Math.floor((now - Math.min(...q.waiting)) / DAY) : null;
  const lastDecision = latest(q.decided);
  const sinceDecision = lastDecision === null ? null : Math.floor((now - lastDecision) / DAY);
  const sinceDecisionExact = lastDecision === null ? null : (now - lastDecision) / DAY;
  const over = q.waiting.length > q.limit;
  const stalled = sinceDecisionExact === null || sinceDecisionExact > LIMITS.decisionBadDays;
  const unchecked = g.live - g.checked;
  const groundedShare = g.live ? g.supported / g.live : null;
  const verifyStale = g.lastChecked !== null && now - g.lastChecked > LIMITS.verifyStaleDays * DAY;
  const groundMeasured = g.available && g.live > 0 && g.checked > 0;
  return [
    { key: "heard", title: "Heard", asks: "Was the conversation read for what it should teach?", measured: h.total > 0, share,
      state: share === null ? "unknown" : share < LIMITS.heardBadShare ? "bad" : share < LIMITS.heardWatchShare ? "watch" : "ok",
      readout: share === null ? "Not measured" : pct(share),
      detail: share === null ? "No terminal conversation ended " + LIMITS.heardFromDays + " to " + LIMITS.heardToDays + " days ago, so there is nothing to measure yet."
        : n(h.reviewed) + " of " + plural(h.total, "terminal conversation") + " that ended " + LIMITS.heardFromDays + " to " + LIMITS.heardToDays + " days ago got a memory review that ran to the end. Under " + pct(LIMITS.heardBadShare) + " is wrong.",
      facts: [{ k: "Conversations", v: n(h.total) }, { k: "Reviewed", v: n(h.reviewed) }, { k: "Review failed", v: n(h.failed) }, { k: "Changed memory", v: n(h.changed) }, { k: "Text days and calls, not counted", v: n(h.uncounted) }] },
    { key: "kept", title: "Kept", asks: "Did what was learned land in memory?", measured: q.available, share: null,
      state: !q.available ? "unknown" : over && stalled ? "bad" : over || (oldest !== null && oldest > LIMITS.decisionBadDays) ? "watch" : "ok",
      readout: !q.available ? "Not measured" : n(q.waiting.length) + " waiting",
      detail: !q.available ? "No proposal queue was found."
        : plural(writes, "write") + " reached working memory in the last 7 days. " + plural(q.waiting.length, "lasting change") + " to identity, rules and people " + (q.waiting.length === 1 ? "is" : "are") + " waiting for a decision"
          + (oldest === null ? "" : "; the oldest has waited " + plural(oldest, "day")) + ". " + (sinceDecision === null ? "No decision is on record." : "The last decision was " + plural(sinceDecision, "day") + " ago.") + " More than " + n(q.limit) + " waiting with none decided in " + LIMITS.decisionBadDays + " days is wrong.",
      facts: [{ k: "Writes this week", v: n(writes) }, { k: "Waiting", v: n(q.waiting.length) }, { k: "About you, me or people", v: n(q.relationship) }, { k: "Oldest", v: oldest === null ? "none" : plural(oldest, "day") }, { k: "Last decision", v: sinceDecision === null ? "none on record" : plural(sinceDecision, "day") + " ago" }] },
    { key: "grounded", title: "Grounded", asks: "Does each entry match what was actually said?", measured: groundMeasured, share: groundMeasured ? groundedShare : null,
      state: !groundMeasured ? "unknown" : g.contradicted > 0 ? "bad" : g.outdated > 0 || verifyStale || (groundedShare ?? 0) < LIMITS.groundedWatchShare ? "watch" : "ok",
      readout: !groundMeasured ? "Not measured" : n(g.supported) + " of " + n(g.live),
      detail: !groundMeasured ? "No entry in memory has been checked against its source yet."
        : n(g.supported) + " of " + plural(g.live, "entry", "entries") + " in working memory were checked against the conversation they came from and hold. " + n(g.noEvidence) + " could not be traced to a source, " + n(g.contradicted) + " contradict it, " + n(g.outdated) + " " + (g.outdated === 1 ? "is" : "are") + " out of date, and " + n(unchecked + g.errors) + " have no verdict. Under half confirmed is worth a look.",
      facts: [{ k: "In memory", v: n(g.live) }, { k: "Confirmed", v: n(g.supported) }, { k: "No source found", v: n(g.noEvidence) }, { k: "Contradicted", v: n(g.contradicted) }, { k: "Out of date", v: n(g.outdated) }, { k: "No verdict", v: n(unchecked + g.errors) }] },
    { key: "used", title: "Used", asks: "Did a later conversation read what was kept?", measured: false, share: null, state: "unknown", readout: "Not measured",
      detail: "No record says whether a conversation read what memory holds, so this cannot be judged yet.", facts: [] },
    { key: "acted-on", title: "Acted on", asks: "Did the answer change because of it?", measured: false, share: null, state: "unknown", readout: "Not measured",
      detail: "No test yet compares an answer before and after memory learned something, so this cannot be judged yet.", facts: [] },
  ];
}

export function assess(i: Inputs): Vitals {
  const mem = memories(i);
  const health = healthChecks(i);
  const stages = loop(i);
  const now = i.now;

  const cadenceChecks: Check[] = mem.map((m) => ({ key: m.key, name: m.title, state: m.state, readout: m.last ? ago(now - Date.parse(m.last)) : "No record",
    detail: m.holds + ". " + n(m.week) + " " + m.unit + " in the last 7 days and " + n(m.month) + " in the last " + STRIP_DAYS + ". " + m.note + "." }));
  const behind = mem.filter((m) => m.state !== "ok");
  const cadence: Answer = { key: "cadence", question: "How often is it updated?", state: answerState(mem.map((m) => m.state)), checks: cadenceChecks,
    line: behind.length === 0 ? "All five memories were updated on schedule." : behind.length + " of 5 memories " + (behind.length === 1 ? "is" : "are") + " behind or " + (behind.length === 1 ? "has" : "have") + " no record." };

  const off = health.filter((c) => c.state === "bad" || c.state === "watch");
  const blind = health.filter((c) => c.state === "unknown").length;
  const failing = health.filter((c) => c.state === "bad").length;
  const healthAnswer: Answer = { key: "health", question: "Is it healthy?", state: answerState(health.map((c) => c.state)), checks: health,
    line: off.length === 0 && blind === 0 ? "Every part that keeps memory is running."
      : failing ? plural(failing, "part") + " of the memory system " + (failing === 1 ? "is" : "are") + " failing."
      : off.length ? plural(off.length, "check") + " " + (off.length === 1 ? "needs" : "need") + " a look, and nothing is failing."
      : plural(blind, "check") + " " + (blind === 1 ? "has" : "have") + " no record." };

  const said: Array<{ rank: number; text: string }> = [];
  const [heard, kept, grounded] = stages as [Stage, Stage, Stage, ...Stage[]];
  if (heard.state === "bad" || heard.state === "watch") said.push({ rank: RANK[heard.state], text: "Only " + heard.readout + " of last week's conversations were reviewed for memory." });
  const lastDecided = latest(i.proposals.decided);
  if (kept.state === "bad") said.push({ rank: 3, text: plural(i.proposals.waiting.length, "lasting change") + " " + (i.proposals.waiting.length === 1 ? "is" : "are") + " waiting, and " + (lastDecided === null ? "none has ever been decided." : "the last decision was " + plural(Math.floor((now - lastDecided) / DAY), "day") + " ago.") });
  else if (kept.state === "watch") said.push({ rank: 2, text: plural(i.proposals.waiting.length, "lasting change") + " " + (i.proposals.waiting.length === 1 ? "is" : "are") + " waiting for a decision." });
  if (grounded.state === "bad") said.push({ rank: 3, text: plural(i.grounding.contradicted, "entry", "entries") + " in memory " + (i.grounding.contradicted === 1 ? "contradicts" : "contradict") + " what was said." });
  else if (grounded.state === "watch") said.push({ rank: 2, text: "Only " + n(i.grounding.supported) + " of " + plural(i.grounding.live, "entry", "entries") + " in memory " + (i.grounding.supported === 1 ? "is" : "are") + " confirmed against what was said." });
  const unmeasured = stages.filter((s) => !s.measured).length;
  said.sort((a, b) => b.rank - a.rank);
  const learning: Answer = { key: "learning", question: "Is it learning naturally?", state: answerState(stages.map((s) => s.state)),
    checks: stages.map((s) => ({ key: s.key, name: s.title, state: s.state, readout: s.readout, detail: s.asks + " " + s.detail })),
    line: said.length ? said.slice(0, 2).map((s) => s.text).join(" ") : unmeasured ? "What is measured looks right; " + plural(unmeasured, "stage") + " of the loop " + (unmeasured === 1 ? "is" : "are") + " not measured yet." : "What you say is heard, kept and confirmed." };

  const answers = [cadence, healthAnswer, learning];
  const state = worst(answers.map((a) => a.state));
  const first = (s: string) => s.split(/(?<=\.)\s/)[0]!;
  const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
  const writing = cadence.state === "ok" ? "Memory is being written" : "Memory is falling behind";
  const line = state === "ok" ? "Memory is updating, healthy and learning."
    : learning.state === state ? (said.length ? writing + ", but it is not learning as it should: " + lower(first(learning.line)) : writing + " and what is measured looks right, but part of the learning loop is not measured yet.")
    : healthAnswer.state === state ? writing + ", but " + lower(healthAnswer.line)
    : first(cadence.line);

  const counts: Record<State, number> = { ok: 0, watch: 0, bad: 0, unknown: 0 };
  for (const a of answers) for (const c of a.checks) counts[c.state]++;
  return { available: true, generated_at: new Date(now).toISOString(), state, line, counts, answers, memories: mem, loop: stages };
}

export function vitals(now: number = Date.now(), paths: VitalsPaths = livePaths()): Vitals {
  return assess(collect(now, paths));
}

const WORD: Record<State, string> = { ok: "Healthy", watch: "Watch", bad: "Wrong", unknown: "No reading" };
export function renderText(v: Vitals): string {
  const out = [WORD[v.state].toUpperCase() + " · " + v.line, ""];
  for (const a of v.answers) {
    out.push(a.question + "  " + WORD[a.state] + " · " + a.line);
    for (const c of a.checks) out.push("  " + WORD[c.state].padEnd(10) + " " + c.name.padEnd(28) + " " + c.readout);
    out.push("");
  }
  return out.join("\n");
}

if (import.meta.main) {
  const v = vitals();
  console.log(process.argv.includes("--json") ? JSON.stringify(v) : renderText(v));
}
