#!/usr/bin/env bun
/**
 * @version 1.0.0.6
 * OrphanReaper.ts — kill dev servers and work processes that outlived the session that started them.
 *
 *   bun LIFEOS/TOOLS/OrphanReaper.ts            # dry run: print what would die, write nothing
 *   bun LIFEOS/TOOLS/OrphanReaper.ts --apply    # kill (TERM, then KILL after a grace period) and log
 *   bun LIFEOS/TOOLS/OrphanReaper.ts --json     # dry run as JSON
 *
 * When a session exits, launchd adopts its remaining development processes. Without a cleanup
 * pass, those processes can keep consuming CPU and holding ports indefinitely.
 *
 * WHAT COUNTS AS AN ORPHAN — every one of these must hold (lib: `isOrphanRoot`):
 *   - ppid == 1           re-parented to launchd; a live session's child has a real parent
 *   - no controlling TTY  `??` in ps — a server the principal started in a terminal keeps its tty
 *   - command matches the dev-server pattern set below
 *   - age >= MIN_AGE_S    one hour
 *   - its working directory is not the working directory of any LIVE claude session
 *     (A detached server can have ppid 1 and no tty while its session still owns it.
 *     Comparing working directories protects work belonging to a live session.)
 * Stale Interceptor test-profile tabs are reaped in the same pass (reapTabs, running-work watch ISC-32).
 * Descendants of a selected root (the node → workerd chain) die with it; they are
 * selected by ancestry only, never by their own command line.
 *
 * Runs headless on a launchd clock (com.lifeos.orphanreaper, every 15 min;
 * InstallOrphanReaper.ts). Each kill appends a row to
 * MEMORY/OBSERVABILITY/orphan-reaper.jsonl. No voice, no notification: the log is
 * the record and Pulse/`/ic` can read it.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { lifeosPath } from "./Paths";

export const LOG_PATH = lifeosPath("MEMORY", "OBSERVABILITY", "orphan-reaper.jsonl");
export const MIN_AGE_S = 3600;
export const GRACE_MS = 3000;

/** Command-line shapes of dev servers and the runtimes they spawn. Anchored on word boundaries. */
export const DEV_SERVER_PATTERNS: readonly RegExp[] = [
  /\b(?:vitepress|vite|astro|next|nuxt|remix|wrangler|hono|expo)\s+dev\b/,
  /\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?dev\b/,
  /\/\.bin\/(?:vitepress|vite|astro|next|nuxt|remix|wrangler)\b/,
  /\bworkerd\b/,
  /\bminiflare\b/,
];

export interface ProcRow {
  pid: number;
  ppid: number;
  /** `??` when the process has no controlling terminal. */
  tty: string;
  /** Seconds since the process started. */
  ageS: number;
  command: string;
  /** The process declared LIFEOS_DETACH_OK: deliberately persistent, never reaped by a pattern or a dead-session rule. */
  detachOk?: boolean;
}

export function matchesDevServer(command: string): boolean {
  return DEV_SERVER_PATTERNS.some((re) => re.test(command));
}

/** The pure predicate. Every clause is load-bearing; see the header. */
export function isOrphanRoot(row: ProcRow, minAgeS = MIN_AGE_S): boolean {
  return row.detachOk !== true && row.ppid === 1 && row.tty === "??" && row.ageS >= minAgeS && matchesDevServer(row.command);
}

/**
 * Just the ProcRow fields: a SessionTree Proc also carries env tags, which the plan and the kill log never print.
 * The detach exemption is the one tag that must survive, or the pattern reaper kills deliberately persistent servers.
 */
export const procRow = ({ pid, ppid, tty, ageS, command, detachOk }: ProcRow): ProcRow => ({ pid, ppid, tty, ageS, command, ...(detachOk ? { detachOk: true } : {}) });

// SessionTree owns the process table and imports this module, so it is required lazily, at call time.
const sessionTree = () => require("./SessionTree") as typeof import("./SessionTree");

/** Parse `ps -Axo pid=,ppid=,tty=,etime=,command=` output, through SessionTree's one parser. */
export function parsePs(text: string): ProcRow[] {
  return sessionTree().parseTables(text, "").map(procRow);
}

/** `[[dd-]hh:]mm:ss` → seconds. Unparseable → 0 (treated as brand new, so never selected). */
export function parseEtime(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return 0;
  const [, d, h, mi, se] = m;
  return (Number(d ?? 0) * 86400) + (Number(h ?? 0) * 3600) + (Number(mi) * 60) + Number(se);
}

export interface SelectOptions {
  /** Working directory of a pid, or null when unknown. Impure in production (lsof); injected in tests. */
  cwdOf?: (pid: number) => string | null;
  /** Working directories of live claude sessions. A root whose cwd is one of these is owned, not orphaned. */
  ownedCwds?: ReadonlySet<string>;
  /**
   * False when the live-session lookup failed (as opposed to confirming there are none). Ownership is then
   * unknown and nothing is selected. Omitted means the caller asserts the lookup succeeded.
   */
  ownershipKnown?: boolean;
}

export interface Selection {
  roots: ProcRow[];
  /** Descendants of the roots, by ancestry through the table. */
  descendants: ProcRow[];
}

/** Select orphan roots and everything under them. Pure over the table. */
export function selectOrphans(rows: ProcRow[], minAgeS = MIN_AGE_S, selfPid = process.pid, opts: SelectOptions = {}): Selection {
  const owned = opts.ownedCwds ?? new Set<string>();
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
    byParent.get(r.ppid)!.push(r);
  }
  /** Any descendant of `pid` that declared LIFEOS_DETACH_OK: the whole tree is exempt, as SessionTree treats a chain. */
  const hasDetachedBelow = (pid: number): boolean => {
    const seenBelow = new Set<number>([pid]);
    const todo = [pid];
    while (todo.length) {
      for (const c of byParent.get(todo.pop()!) ?? []) {
        if (seenBelow.has(c.pid)) continue;
        seenBelow.add(c.pid);
        if (c.detachOk) return true;
        todo.push(c.pid);
      }
    }
    return false;
  };
  const roots = rows.filter((r) => {
    if (r.pid === selfPid || !isOrphanRoot(r, minAgeS)) return false;
    if (hasDetachedBelow(r.pid)) return false;
    // Ownership must be CONFIRMED absent. A failed lookup, an unreadable cwd, or live sessions with no
    // way to tell whose server this is all mean "unknown", and unknown is never killed.
    if (opts.ownershipKnown === false) return false;
    if (owned.size === 0) return true;
    if (!opts.cwdOf) return false;
    const cwd = opts.cwdOf(r.pid);
    if (!cwd) return false;
    return !owned.has(cwd);
  });
  const descendants: ProcRow[] = [];
  const seen = new Set<number>(roots.map((r) => r.pid));
  const stack = [...roots];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const child of byParent.get(cur.pid) ?? []) {
      if (seen.has(child.pid) || child.pid === selfPid) continue;
      seen.add(child.pid);
      descendants.push(child);
      stack.push(child);
    }
  }
  return { roots, descendants };
}

/** cwd of one pid via lsof; null when unreadable. */
export function cwdOf(pid: number): string | null {
  try {
    const out = execFileSync("lsof", ["-a", "-d", "cwd", "-p", String(pid), "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const m = /^n(.+)$/m.exec(out);
    return m ? m[1]!.trim() : null;
  } catch { return null; }
}

export interface Ownership {
  /** Working directories of every live claude process — the sessions that could own a dev server. */
  cwds: Set<string>;
  /** False when the lookup itself failed, which is not the same as confirming there are no sessions. */
  known: boolean;
}

/**
 * Live claude sessions' working directories. pgrep exit 1 means "no such process", a confirmed absence;
 * any other failure, or a live claude whose cwd cannot be read, makes ownership unknown.
 */
export function liveClaudeOwnership(): Ownership {
  const cwds = new Set<string>();
  let pids: string[] = [];
  try {
    pids = execFileSync("pgrep", ["-x", "claude"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").filter(Boolean);
  } catch (e) {
    const status = (e as { status?: number | null }).status;
    return { cwds, known: status === 1 };
  }
  let known = true;
  for (const p of pids) { const c = cwdOf(Number(p)); if (c) cwds.add(c); else known = false; }
  return { cwds, known };
}

/** The process table, read once by SessionTree (the kernel on macOS, `ps` elsewhere). */
export function snapshot(): ProcRow[] {
  return sessionTree().readProcs().map(procRow);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export interface ReapResult { killed: number[]; survived: number[] }

/** TERM every selected pid, wait, KILL survivors. Logs one row per pid that died. */
export async function reap(sel: Selection, log: (row: Record<string, unknown>) => void, graceMs = GRACE_MS): Promise<ReapResult> {
  const targets = [...sel.roots, ...sel.descendants];
  for (const t of targets) { try { process.kill(t.pid, "SIGTERM"); } catch { /* already gone */ } }
  await new Promise((r) => setTimeout(r, graceMs));
  const survivedTerm = targets.filter((t) => alive(t.pid));
  for (const t of survivedTerm) { try { process.kill(t.pid, "SIGKILL"); } catch { /* gone */ } }
  await new Promise((r) => setTimeout(r, 500));
  const killed: number[] = [];
  const survived: number[] = [];
  for (const t of targets) {
    if (alive(t.pid)) { survived.push(t.pid); continue; }
    killed.push(t.pid);
    log({
      ts: new Date().toISOString(),
      pid: t.pid,
      ppid: t.ppid,
      age_s: t.ageS,
      role: sel.roots.includes(t) ? "root" : "descendant",
      signal: survivedTerm.includes(t) ? "SIGKILL" : "SIGTERM",
      command: t.command.slice(0, 300),
    });
  }
  return { killed, survived };
}

export function appendLog(row: Record<string, unknown>, path = LOG_PATH): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(row) + "\n");
  } catch { /* a missing log line is not worth failing the reap */ }
}


// ── Tabs (running-work watch ISC-32) ─────────────────────────────────────────
// A tab in the Interceptor test profile can outlive the probe that opened it. A tab is
// stale when it was already there on the previous pass (so a tab in use right now is never touched), is
// neither the active nor a pinned tab, and either its opener has ended (a session group `s-<hash>` whose
// session is no longer alive, or a Bunker probe group whose pid is gone) or it is one of three or more
// copies of the same page in the same group, where every copy but the newest goes. Only Interceptor-managed
// tabs are closed; an ungrouped tab could be one the principal opened, so copies of those are reported.

export interface TabRow { id: number; url: string; active: boolean; pinned: boolean; managed: boolean; group: string | null }
export interface TabOwners {
  /** sha256(session id) prefixes, as Interceptor names session groups; null when liveness is unknown this pass. */
  aliveSessionHashes: ReadonlySet<string> | null;
  pidAlive: (pid: number) => boolean;
}
export type TabPick = { id: number; page: string; group: string | null; reason: "opener-ended" | "duplicate" };
export interface TabPlan { close: TabPick[]; report: { page: string; count: number }[] }

export const TAB_DUPLICATES = 3;
export const TAB_SEEN_MIN_MS = 10 * 60_000;
export const TAB_STATE_PATH = lifeosPath("MEMORY", "STATE", "orphan-reaper-tabs.json");

/** Origin plus path: queries carry cache busters and sign-in tokens, so they neither split copies nor leave the machine. */
export function pageOf(url: string): string {
  try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return url.split(/[?#]/)[0] ?? url; }
}

/** The pure selection. `seen` holds the ids that were already open on the previous pass at least TAB_SEEN_MIN_MS ago. */
export function selectStaleTabs(tabs: readonly TabRow[], seen: ReadonlySet<number>, owners: TabOwners): TabPlan {
  const idle = tabs.filter((t) => !t.active && !t.pinned);
  const close = new Map<number, TabPick>();
  for (const t of idle) {
    if (!t.managed || !seen.has(t.id) || !t.group) continue;
    const s = /^s-([0-9a-f]{16})$/.exec(t.group);
    const b = /^bunker-probe-(\d+)-\d+$/.exec(t.group);
    const ended = s ? owners.aliveSessionHashes !== null && owners.aliveSessionHashes.size > 0 && !owners.aliveSessionHashes.has(s[1]!) : b ? !owners.pidAlive(Number(b[1])) : false;
    if (ended) close.set(t.id, { id: t.id, page: pageOf(t.url), group: t.group, reason: "opener-ended" });
  }
  const copies = new Map<string, TabRow[]>();
  for (const t of idle) { const k = JSON.stringify([t.group ?? "", pageOf(t.url)]); copies.set(k, [...(copies.get(k) ?? []), t]); }
  const report: TabPlan["report"] = [];
  for (const group of copies.values()) {
    if (group.length < TAB_DUPLICATES) continue;
    if (!group[0]!.managed) { report.push({ page: pageOf(group[0]!.url), count: group.length }); continue; }
    const newest = Math.max(...group.map((t) => t.id));
    for (const t of group) if (t.id !== newest && seen.has(t.id) && !close.has(t.id)) close.set(t.id, { id: t.id, page: pageOf(t.url), group: t.group, reason: "duplicate" });
  }
  return { close: [...close.values()], report };
}

/** The ids open on the previous pass long enough ago to count, and the state to save for the next one. */
export function seenTabs(prev: Record<string, string>, tabs: readonly TabRow[], now: number): { seen: Set<number>; next: Record<string, string> } {
  const seen = new Set<number>(), next: Record<string, string> = {};
  for (const t of tabs) {
    const first = prev[String(t.id)];
    next[String(t.id)] = first ?? new Date(now).toISOString();
    if (first && now - Date.parse(first) >= TAB_SEEN_MIN_MS) seen.add(t.id);
  }
  return { seen, next };
}

function testContext(): string | null {
  try {
    const prefs = readFileSync(lifeosPath("USER", "CUSTOMIZATIONS", "SKILLS", "Interceptor", "preferences.env"), "utf8");
    return /INTERCEPTOR_TEST_CONTEXT_ID="?([^"\n]+)"?/.exec(prefs)?.[1] ?? null;
  } catch { return null; }
}

/** Who is alive right now: every live session's group hash, from LiveSessions and from env-tagged processes. */
export function liveTabOwners(): TabOwners {
  const hash = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
  let ids: Set<string> | null = null;
  try {
    ids = new Set((require("./LiveSessions") as typeof import("./LiveSessions")).aliveSessionIds());
    for (const p of sessionTree().readProcs()) if (p.session) ids.add(p.session);
  } catch { ids = null; }
  return { aliveSessionHashes: ids ? new Set([...ids].map(hash)) : null, pidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } } };
}

/** One pass over the test profile. A read that fails is a blind pass: nothing closes and the state is kept. */
export async function reapTabs(opts: { apply: boolean; now?: number; statePath?: string; owners?: TabOwners; interceptor?: string; context?: string | null }): Promise<TabPlan & { closed: number[]; blind?: string }> {
  const now = opts.now ?? Date.now(), statePath = opts.statePath ?? TAB_STATE_PATH, bin = opts.interceptor ?? "interceptor";
  const ctx = opts.context === undefined ? testContext() : opts.context;
  if (!ctx) return { close: [], report: [], closed: [], blind: "no INTERCEPTOR_TEST_CONTEXT_ID" };
  let tabs: TabRow[];
  try {
    const out = execFileSync(bin, ["tabs", "--context", ctx, "--json"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const data = (JSON.parse(out) as { data?: TabRow[] }).data;
    if (!Array.isArray(data)) throw new Error("no tab list");
    tabs = data.map(({ id, url, active, pinned, managed, group }) => ({ id, url, active, pinned, managed, group }));
  } catch (e) { return { close: [], report: [], closed: [], blind: `test profile unreadable: ${e instanceof Error ? e.message.slice(0, 120) : String(e)}` }; }
  let prev: Record<string, string> = {};
  try { prev = JSON.parse(readFileSync(statePath, "utf8")); } catch { /* first pass */ }
  const { seen, next } = seenTabs(prev, tabs, now);
  const plan = selectStaleTabs(tabs, seen, opts.owners ?? liveTabOwners());
  const closed: number[] = [];
  if (opts.apply) {
    for (const p of plan.close) {
      try { execFileSync(bin, ["tab", "close", String(p.id), "--context", ctx], { timeout: 20_000, stdio: "ignore" }); closed.push(p.id); delete next[String(p.id)]; } catch { /* left for the next pass */ }
    }
    try { mkdirSync(dirname(statePath), { recursive: true }); writeFileSync(statePath, JSON.stringify(next)); } catch { /* the next pass starts fresh */ }
  }
  return { ...plan, closed };
}

/** Closures go to the digest; copies of an ungrouped page are worth a look, once a day per page. */
export function tabEvents(r: TabPlan & { closed: number[] }, write: (e: Record<string, unknown>) => unknown = (e) => (require("../REPLAY/lib/event") as typeof import("../REPLAY/lib/event")).writeEvent(e as any)): void {
  const ts = new Date().toISOString(), day = ts.slice(0, 10);
  if (r.closed.length) {
    const pages = [...new Set(r.close.filter((p) => r.closed.includes(p.id)).map((p) => p.page))].slice(0, 5);
    write({ source: "orphan-reaper", ts, kind: "infra", severity: "low", title: `Closed ${r.closed.length} stale test-browser tab${r.closed.length === 1 ? "" : "s"}`, summary: `Their opener had ended, or they were extra copies of one page: ${pages.join(", ")}. Nothing to do.`, ref: "orphan-reaper:tabs", url: null, privacy_class: "personal", dedup_key: `orphan-reaper:tabs:${ts}` });
  }
  for (const rep of r.report) write({ source: "orphan-reaper", ts, kind: "infra", severity: "medium", title: `${rep.count} copies of one page in the test browser`, summary: `${rep.count} ungrouped tabs show ${rep.page}. They are not Interceptor-managed, so they were left open; something keeps opening this page without closing it.`, ref: "orphan-reaper:tabs", url: null, privacy_class: "personal", dedup_key: `orphan-reaper:tab-copies:${rep.page}:${day}` });
}

// The CLI is a function, not top-level await: a module with top-level await cannot be require()d by in-process callers.
async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const json = process.argv.includes("--json");
  // One process-table read serves both classes.
  const { readProcs, deadSessionStragglers } = sessionTree();
  const procs = readProcs();
  const own = liveClaudeOwnership();
  const sel = selectOrphans(procs.map(procRow), MIN_AGE_S, process.pid, { cwdOf, ownedCwds: own.cwds, ownershipKnown: own.known });
  if (!own.known) console.error("OrphanReaper: live-session ownership is unknown this run; pattern-matched servers are left alone.");
  // Session work tree ISA ISC-8: SessionTree.ts also identifies tagged processes adopted by launchd
  // after their owning session exits, including processes outside the pattern list.
  const picked = new Set([...sel.roots, ...sel.descendants].map((r) => r.pid));
  for (const d of deadSessionStragglers(procs)) {
    for (const pid of d.pids ?? []) {
      if (picked.has(pid)) continue;
      picked.add(pid);
      const row: ProcRow = { pid, ppid: pid === d.pid ? 1 : (d.pid ?? 1), tty: "??", ageS: d.ageS, command: `dead-session ${d.session?.slice(0, 8) ?? "?"}: ${d.label}` };
      (pid === d.pid ? sel.roots : sel.descendants).push(row);
    }
  }
  const plan = [...sel.roots.map((r) => ({ ...r, role: "root" })), ...sel.descendants.map((r) => ({ ...r, role: "descendant" }))];
  if (json) {
    console.log(JSON.stringify({ apply, plan }, null, 2));
  } else if (plan.length === 0) {
    console.log("OrphanReaper: nothing to reap.");
  } else {
    for (const p of plan) console.log(`${apply ? "KILL " : "would kill "}${p.pid} (${p.role}, ppid ${p.ppid}, ${Math.round(p.ageS / 60)} min) ${p.command.slice(0, 120)}`);
  }
  if (apply && plan.length > 0) {
    const r = await reap(sel, (row) => appendLog(row));
    console.log(`OrphanReaper: killed ${r.killed.length}${r.survived.length ? `, ${r.survived.length} survived (${r.survived.join(",")})` : ""}.`);
    if (r.survived.length) process.exit(1);
  }
  const tabs = await reapTabs({ apply });
  if (tabs.blind) console.error(`OrphanReaper: tabs skipped, ${tabs.blind}.`);
  else if (json) console.log(JSON.stringify({ tabs }, null, 2));
  else for (const p of tabs.close) console.log(`${apply && tabs.closed.includes(p.id) ? "CLOSE" : "would close"} tab ${p.id} (${p.reason}) ${p.page}`);
  if (apply && !tabs.blind) tabEvents(tabs);
}

if (import.meta.main) void main();
