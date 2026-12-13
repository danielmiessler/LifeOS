// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * Work — Pulse module rendering the agent-visible Kanban over GitHub Issues.
 *
 * The work system in LifeOS is backed by a private GitHub repo configured at
 * WORK.REPO in USER/WORK/work_repo.json. WorkSweep.ts files forward work
 * (a maintainer-side session-sync hook may add more). This module reads those issues via `gh`
 * and groups them into the configured Kanban columns for the Pulse Work tab.
 *
 * Routes (all under /api/work):
 *   GET  /api/work             → { config, columns, lastFetch, stale, items[] }
 *   GET  /api/work/columns     → { Inbox: [...], Queued: [...], ... }
 *   GET  /api/work/status      → module health
 *   POST /api/work/refresh     → forces an immediate refresh
 *
 * Failure modes:
 *   - WORK.REPO unset → returns a friendly setup-template payload, never errors.
 *   - gh CLI offline / unauthenticated → returns the last cached snapshot with
 *     a `stale: true` flag. The Pulse UI surfaces this as a banner.
 *
 * Polling cadence is configurable via WORK.POLL_INTERVAL_SECONDS (default 60).
 */

import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, statSync } from "fs";
import { join, sep } from "path";
import { loadWorkConfig, REPO_JSON_PATH, type WorkConfig } from "../../../hooks/lib/work-config";
import { getDAName } from "../../../hooks/lib/identity";
import { homedir } from "node:os";
import type { WorkCtx } from "../../WORK/lib/work";
import type { BoardRowLite, BoardCacheBox } from "../../WORK/lib/board";
import { claudeDirFor, lifeosDirFor } from "../../TOOLS/Paths";

/**
 * The dispatchable board's engine (the core Work library and the Replay record it reads), loaded on first use and
 * never at module load. The issue list at GET /api/work needs neither, so a board engine that cannot load (a file
 * missing from an install, a broken Replay build) fails the board routes loudly with a 503 and leaves /api/work, and
 * the Today page that reads it, answering. Type-only imports above are erased at build time and load nothing.
 */
interface BoardEngine {
  work: typeof import("../../WORK/lib/work");
  board: typeof import("../../WORK/lib/board");
  replay: typeof import("../../REPLAY/index");
}
let boardEngineLoad: Promise<BoardEngine> | null = null;

export function loadBoardEngine(): Promise<BoardEngine> {
  boardEngineLoad ??= Promise.all([import("../../WORK/lib/work"), import("../../WORK/lib/board"), import("../../REPLAY/index")])
    .then(([work, board, replay]) => ({ work, board, replay }))
    .catch((err: unknown) => {
      boardEngineLoad = null; // a later request retries the load instead of caching the failure forever
      throw err;
    });
  return boardEngineLoad;
}

/** One open-card read reused for 45 s across board requests; a move clears it so the board shows the move at once. */
const boardCache: BoardCacheBox = {};
let boardWarmHandle: ReturnType<typeof setInterval> | null = null;

/** Keep the board cache warm so the Work tab never waits on GitHub (ISC-95). Best-effort: no board setup means nothing to warm. */
async function warmBoard(): Promise<void> {
  let engine: BoardEngine;
  try {
    engine = await loadBoardEngine();
  } catch (err) {
    console.error(`[${MODULE}] board engine failed to load; board routes answer 503: ${err}`);
    return;
  }
  await refreshBoardRows();
  let ctx: WorkCtx;
  try {
    ctx = engine.work.openContext();
  } catch {
    return; // board not set up on this install: nothing to warm
  }
  await engine.board.refreshBoard(ctx, boardCache).catch((err) => console.error(`[${MODULE}] board warm failed: ${err}`));
}

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
const LIFEOS_DIR = lifeosDirFor(process.env, HOME);
const PULSE_STATE_DIR = join(LIFEOS_DIR, "PULSE", "state");
const CACHE_PATH = join(PULSE_STATE_DIR, "work-cache.json");
const MODULE = "work";

interface IssueRecord {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | string;
  labels: string[];
  assignees: string[];
  updatedAt: string;
  createdAt: string;
  body?: string;
  ageHours: number;
  column: string;
  slug?: string;
  source: "lifeos-sync" | "auto-native" | "auto-sweep" | "reminder" | "bookmark" | "manual";
  // v6.6.0 — literal user ask, parsed from MEMORY/WORK/{slug}/ISA.md frontmatter
  // when slug resolves to a local ISA. Absent when no slug, no local ISA, or
  // ISA carries no principal_stated_goal field.
  principal_stated_goal?: string;
}

interface CacheShape {
  fetchedAt: string;
  repo: string;
  issues: IssueRecord[];
}

interface ModuleState {
  running: boolean;
  startedAt: Date | null;
  lastFetch: Date | null;
  pollHandle: ReturnType<typeof setInterval> | null;
  config: WorkConfig | null;
}

const state: ModuleState = {
  running: false,
  startedAt: null,
  lastFetch: null,
  pollHandle: null,
  config: null,
};

// ── Column derivation ───────────────────────────────────────────────────────

// Legacy label aliases — handle GitHub issues that still carry the pre-slim
// status labels so we don't have to relabel every existing issue when the
// column set changes. Match keys are lowercased.
// Updated 2026-05-25 to cover every observed bare label in the live repo.
const LEGACY_STATUS_ALIASES: Record<string, string> = {
  // Closed-state aliases → Complete
  "done": "Complete",
  // Open-state aliases → real columns
  "inbox": "Queued",
  "ready": "Queued",
  "triaged": "Queued",
  "queued": "Queued",
  "needs-triage": "Queued",
  "in-progress": "In-Progress",
  "ai-working": "In-Progress",
  "blocked": "Blocked",
  "needs-human": "In-Review",
  "in-review": "In-Review",
  "complete": "Complete",
};

// Source detection — derives where the issue came from based on labels.
// Used by the kanban card badge.
function issueSource(labels: string[]): "lifeos-sync" | "auto-native" | "auto-sweep" | "reminder" | "bookmark" | "manual" {
  const lc = new Set(labels.map((l) => l.toLowerCase()));
  if (lc.has("source:twitter-bookmark")) return "bookmark";
  if (lc.has("auto-native")) return "auto-native";
  if (lc.has("auto-sweep")) return "auto-sweep";
  if (lc.has("type:reminder") || lc.has("reminder")) return "reminder";
  if (lc.has("lifeos-sync") || lc.has("pai-sync")) return "lifeos-sync"; // pai-sync: the label's retired name, still read on issues that carry it
  return "manual";
}

export function deriveColumn(issue: { labels: string[]; state: string }, columns: string[]): string {
  if (issue.state === "CLOSED") {
    return columns.includes("Complete")
      ? "Complete"
      : columns.includes("Done")
        ? "Done"
        : columns[columns.length - 1];
  }
  // Give Type:content issues a lane for ideas competing for attention, independent of their status.
  if (columns.includes("Content") && issue.labels.some((l) => l.toLowerCase() === "type:content")) {
    return "Content";
  }
  for (const label of issue.labels) {
    if (label.startsWith("Status:")) {
      const raw = label.slice("Status:".length).trim().toLowerCase();
      // A configured column named exactly after the status wins; the legacy alias applies only when no such
      // column exists (public issue #2796, @gjaworski86; PR #2801, @isihussain was the reference).
      const aliased = LEGACY_STATUS_ALIASES[raw];
      const hit = columns.find((c) => c.toLowerCase() === raw)
        ?? (aliased ? columns.find((c) => c.toLowerCase() === aliased.toLowerCase()) : undefined);
      if (hit) return hit;
    }
  }
  // Default for open issues without a Status:* label.
  return columns.includes("Queued")
    ? "Queued"
    : columns.includes("Inbox")
      ? "Inbox"
      : columns[0];
}

/**
 * A work slug names one directory directly under MEMORY/WORK: letters, digits, dot, dash and underscore, starting
 * with a letter or digit, never "..". The slug comes from an issue title, which anyone who can open an issue writes,
 * so it is held to this shape before it is used as a path component (no slash, no backslash, no traversal).
 */
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function isSafeSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug) && !slug.includes("..");
}

/** The `[slug:...]` tag in an issue title, or undefined when there is none or it is not a safe slug. */
export function extractSlug(title: string): string | undefined {
  const m = title.match(/\[slug:([^\]]+)\]/);
  return m && isSafeSlug(m[1]) ? m[1] : undefined;
}

/** Where local work ISAs live: MEMORY/WORK under the LifeOS tree (MEMORY itself may be a symlink into the USER repo). */
function workMemoryRoot(): string {
  return join(claudeDirFor(process.env, HOME), "LIFEOS", "MEMORY", "WORK");
}

/**
 * The real path of `<workRoot>/<slug>/ISA.md`, or undefined unless it is a regular file that resolves inside the
 * real work root. Both sides go through realpathSync before the boundary check, so neither a traversal in the slug
 * nor a symlinked slug directory or ISA.md can point the read outside the work root.
 */
export function confinedIsaPath(slug: string, workRoot: string = workMemoryRoot()): string | undefined {
  if (!isSafeSlug(slug)) return undefined;
  let rootReal: string;
  let isaReal: string;
  try {
    rootReal = realpathSync(workRoot);
    isaReal = realpathSync(join(workRoot, slug, "ISA.md"));
  } catch {
    return undefined; // no work root, or no ISA for this slug
  }
  if (!isaReal.startsWith(rootReal + sep)) return undefined;
  try {
    return statSync(isaReal).isFile() ? isaReal : undefined;
  } catch {
    return undefined;
  }
}

// v6.6.0 — read principal_stated_goal from a local ISA's YAML frontmatter.
// Returns undefined when slug is undefined or unsafe, the ISA does not resolve inside the work root, or the
// frontmatter has no principal_stated_goal field. Sync-readFileSync is fine
// because fetchIssues runs on the polling interval (default 60s) against ≤200
// issues; the workload is bounded and the files are small.
export function extractPrincipalGoal(slug: string | undefined, workRoot: string = workMemoryRoot()): string | undefined {
  if (!slug) return undefined;
  const isaPath = confinedIsaPath(slug, workRoot);
  if (!isaPath) return undefined;
  try {
    const content = readFileSync(isaPath, "utf-8");
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
    if (!fmMatch) return undefined;
    const goalLine = fmMatch[1].match(/^principal_stated_goal:\s*"((?:[^"\\]|\\.)*)"/m);
    return goalLine && goalLine[1] ? goalLine[1] : undefined;
  } catch {
    return undefined;
  }
}

// ── Fetch ───────────────────────────────────────────────────────────────────

// Open issues are fetched on their own, uncapped in practice: one "--state all
// --limit 500" call let open issues fall off the board once open + closed passed
// 500, silently (public issue #2237, @jacobo-ortiz). Closed keeps its old window.
const OPEN_LIMIT = 5000;
const CLOSED_LIMIT = 500;

async function fetchIssues(repo: string): Promise<IssueRecord[] | null> {
  const [open, closed] = await Promise.all([
    ghIssueList(repo, "open", OPEN_LIMIT, 60_000),
    ghIssueList(repo, "closed", CLOSED_LIMIT, 20_000),
  ]);
  if (open === null || closed === null) return null;
  if (open.length >= OPEN_LIMIT) {
    console.error(`[${MODULE}] open issues hit the ${OPEN_LIMIT} fetch cap; the oldest are not on the board`);
  }
  return toRecords([...open, ...closed]);
}

export async function ghIssueList(repo: string, issueState: "open" | "closed", limit: number, timeout: number): Promise<any[] | null> {
  const proc = Bun.spawn(
    [
      "gh", "issue", "list",
      "--repo", repo,
      "--state", issueState,
      "--limit", String(limit),
      "--json", "number,title,url,state,labels,assignees,updatedAt,createdAt,body",
    ],
    // env is passed explicitly: Bun.spawn without it hands the child the environment Pulse STARTED with, so a GH_TOKEN
    // pulse.ts loaded from .env never reached gh and the board was empty without a keychain login, and a key the
    // billing guard deleted still did reach it (public issue #2477, @DolphusCY).
    { stdout: "pipe", stderr: "pipe", timeout, env: { ...process.env } },
  );

  // Drain stdout AND stderr concurrently (issue #1482). stderr was piped but
  // never read — a chatty gh error fills the OS pipe buffer, gh blocks on the
  // write, and since only stdout was drained the whole call hung until the 12s
  // timeout. Reading both in parallel prevents the deadlock and surfaces the
  // actual failure cause instead of a bare exit code.
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    console.error(`[${MODULE}] gh issue list failed (exit ${exitCode}): ${stderr.trim() || "no stderr"}`);
    return null;
  }

  let raw: any[];
  try {
    raw = JSON.parse(stdout);
  } catch (err) {
    console.error(`[${MODULE}] could not parse gh JSON: ${err}`);
    return null;
  }
  return raw;
}

function issueAgeHours(issue: Pick<IssueRecord, "createdAt" | "updatedAt">, now: number): number {
  const created = Date.parse(issue.createdAt);
  const updated = Date.parse(issue.updatedAt);
  const since = Number.isFinite(created) ? created : updated;
  return Number.isFinite(since) ? Math.max(0, Math.round((now - since) / 3_600_000)) : 0;
}

function toRecords(raw: any[]): IssueRecord[] {
  const now = Date.now();
  const cfg = state.config!;
  return raw.map((i) => {
    const labels: string[] = (i.labels || []).map((l: any) => (typeof l === "string" ? l : l.name));
    const assignees: string[] = (i.assignees || []).map((a: any) => (typeof a === "string" ? a : a.login));
    const updatedAt = i.updatedAt || i.createdAt || new Date(now).toISOString();
    const ageHours = issueAgeHours(i, now);
    const slug = extractSlug(i.title);
    return {
      number: i.number,
      title: i.title,
      url: i.url,
      state: i.state,
      labels,
      assignees,
      updatedAt,
      createdAt: i.createdAt,
      body: typeof i.body === "string" ? i.body.slice(0, 800) : undefined,
      ageHours,
      column: deriveColumn({ labels, state: i.state }, cfg.kanbanColumns),
      slug,
      source: issueSource(labels),
      principal_stated_goal: extractPrincipalGoal(slug),
    };
  });
}

// ── Cache ───────────────────────────────────────────────────────────────────

export function loadCache(cachePath = CACHE_PATH, now = Date.now()): CacheShape | null {
  if (!existsSync(cachePath)) return null;
  try {
    const cache = JSON.parse(readFileSync(cachePath, "utf-8")) as CacheShape;
    if (Array.isArray(cache?.issues)) {
      for (const issue of cache.issues) {
        if (issue && typeof issue === "object") issue.ageHours = issueAgeHours(issue, now);
      }
    }
    return cache;
  } catch {
    return null;
  }
}

/** The last polled issues, read-only, for other modules' joins (Cassandra relations, ISC-545). Empty when no cache. */
export function cachedIssues(): Array<{ number: number; title: string; url: string; state?: string; body?: string }> {
  return (loadCache()?.issues ?? []) as Array<{ number: number; title: string; url: string; state?: string; body?: string }>;
}

function writeCache(cache: CacheShape): void {
  if (!existsSync(PULSE_STATE_DIR)) mkdirSync(PULSE_STATE_DIR, { recursive: true });
  writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

// ── Refresh cycle ───────────────────────────────────────────────────────────

// One fetch at a time: the open-issue call's 60 s timeout equals the default poll
// interval, so a stalled gh would otherwise overlap the next poll.
let inFlight: Promise<{ ok: boolean; reason?: string }> | null = null;

function refresh(): Promise<{ ok: boolean; reason?: string }> {
  return (inFlight ??= doRefresh().finally(() => { inFlight = null; }));
}

async function doRefresh(): Promise<{ ok: boolean; reason?: string }> {
  if (!state.config?.enabled || !state.config.repo) return { ok: false, reason: "WORK.REPO unset" };
  const issues = await fetchIssues(state.config.repo);
  if (!issues) return { ok: false, reason: "gh fetch failed" };
  state.lastFetch = new Date();
  writeCache({
    fetchedAt: state.lastFetch.toISOString(),
    repo: state.config.repo,
    issues,
  });
  return { ok: true };
}

// ── Module lifecycle ────────────────────────────────────────────────────────

export async function start(): Promise<void> {
  console.log(`[${MODULE}] Starting...`);
  state.running = true;
  state.startedAt = new Date();
  state.config = loadWorkConfig();

  if (!state.config.enabled) {
    console.log(`[${MODULE}] WORK.REPO unset — module idle (template view will render)`);
    return;
  }

  // Initial fetch, best-effort and never awaited: it calls GitHub, and Pulse's port waits for every awaited module
  // start (Pulse ISA ISC-716; it held the port closed 10 s on 2026-11-26). Routes answer from the cache meanwhile.
  void refresh()
    .then((r) => { if (!r.ok) console.warn(`[${MODULE}] initial refresh failed: ${r.reason}`); })
    .catch((err) => console.error(`[${MODULE}] initial refresh threw: ${err}`));

  const intervalMs = (state.config.pollIntervalSeconds || 60) * 1000;
  state.pollHandle = setInterval(() => {
    refresh().catch((err) => console.error(`[${MODULE}] poll error: ${err}`));
  }, intervalMs);
  console.log(`[${MODULE}] Polling ${state.config.repo} every ${intervalMs / 1000}s`);

  void warmBoard();
  boardWarmHandle = setInterval(() => { void warmBoard(); }, 60_000);
}

export async function stop(): Promise<void> {
  console.log(`[${MODULE}] Stopping...`);
  state.running = false;
  if (state.pollHandle) {
    clearInterval(state.pollHandle);
    state.pollHandle = null;
  }
  if (boardWarmHandle) {
    clearInterval(boardWarmHandle);
    boardWarmHandle = null;
  }
}

export function health(): { status: string; details?: Record<string, unknown> } {
  const cfg = state.config;
  return {
    status: state.running ? "healthy" : "stopped",
    details: {
      enabled: cfg?.enabled ?? false,
      repo: cfg?.repo ?? null,
      uptime_seconds: state.startedAt
        ? Math.floor((Date.now() - state.startedAt.getTime()) / 1000)
        : 0,
      last_fetch: state.lastFetch?.toISOString() ?? null,
      poll_interval_seconds: cfg?.pollIntervalSeconds ?? null,
      cache_path: CACHE_PATH,
    },
  };
}

// ── HTTP surface ────────────────────────────────────────────────────────────

/**
 * Never set up (Pulse ISA F67, ISC-1327): no work_repo.json was ever written. A repo that is bound but refused (not
 * private, unverified, malformed) is set up and needs fixing, so it keeps setup_required and never reads as unset.
 */
export function workNeverSetUp(subtype: string | undefined, repoFile: string = REPO_JSON_PATH): boolean {
  return (subtype ?? "missing") === "missing" && !existsSync(repoFile);
}

function setupTemplate(reason: string): Response {
  const cfg = state.config;
  const subtype = cfg?.reasonCode ?? "missing";
  const body = {
    setup_required: true,
    ...(workNeverSetUp(subtype) ? { configured: false as const } : {}),
    reason,
    subtype,
    instructions: [
      "Bind a PRIVATE GitHub repo by writing `LIFEOS/USER/WORK/work_repo.json`:\n`{ \"repo\": \"owner/repo\" }`\nThe loader checks the repo itself with `gh repo view --json visibility,isPrivate` and only enables the module if it is genuinely private; it records its own attestation, so none is written by hand. If your install ships a work-tracking skill with a SetWorkRepo tool, use that instead; it writes the same file.",
      `Ensure the repo has these labels: Type:feature, Type:research, Type:queue, Status:queued, Status:in-progress, Status:in-review, Status:blocked, Status:done, Priority:P0..P3, Property:internal, Agent:${getDAName()}, lifeos-sync.`,
      "Restart Pulse so this module re-reads work_repo.json: `bash ~/.claude/LIFEOS/PULSE/manage.sh restart`.",
      "Install the hourly work sweep with `bun ~/.claude/LIFEOS/TOOLS/InstallWorkSweep.ts`, then run an Algorithm session; the next sweep (or `bun ~/.claude/LIFEOS/TOOLS/WorkSweep.ts` now) opens the first issue.",
    ],
    docs: "LIFEOS/DOCUMENTATION/Work/WorkSystem.md (see 'Capture surfaces')",
  };
  return Response.json(body);
}

function buildResponseFromCache(): Response {
  const cfg = state.config;
  if (!cfg?.enabled) return setupTemplate(cfg?.reason || "WORK.REPO unset");

  const cache = loadCache();
  if (!cache) {
    return Response.json({
      config: { repo: cfg.repo, columns: cfg.kanbanColumns },
      columns: Object.fromEntries(cfg.kanbanColumns.map((c) => [c, []])),
      items: [],
      lastFetch: null,
      stale: true,
      stale_reason: "no cache yet — first poll pending",
    });
  }

  const cacheAgeMs = Date.now() - statSync(CACHE_PATH).mtimeMs;
  const stale = cacheAgeMs > (cfg.pollIntervalSeconds * 2_500); // ~2.5x the poll interval

  const grouped: Record<string, IssueRecord[]> = Object.fromEntries(cfg.kanbanColumns.map((c) => [c, []]));
  for (const issue of cache.issues) {
    const col = grouped[issue.column] ? issue.column : cfg.kanbanColumns[0];
    grouped[col].push(issue);
  }
  for (const col of Object.values(grouped)) {
    col.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  // Attention panel — recurring state computed by WorkSweep (goals without
  // open work, stale projects, BLE cadence). Read, never re-derived here.
  let attention: unknown = null;
  const attentionPath = join(LIFEOS_DIR, "MEMORY", "STATE", "work-attention.json");
  if (existsSync(attentionPath)) {
    try { attention = JSON.parse(readFileSync(attentionPath, "utf-8")); } catch { /* stale file — omit */ }
  }

  return Response.json({
    config: { repo: cfg.repo, columns: cfg.kanbanColumns, poll_interval_seconds: cfg.pollIntervalSeconds },
    columns: grouped,
    items: cache.issues,
    attention,
    lastFetch: cache.fetchedAt,
    stale,
    stale_reason: stale ? "gh fetch stale (offline or rate-limited?)" : undefined,
  });
}

// ── Start a session on one item (Work ISA F8) ──────────────────────────────

type StartModule = Pick<typeof import("../../WORK/Start"), "start" | "focus" | "liveLaunches">;

/**
 * POST /api/work/start {kind, id}, GET /api/work/starts, POST /api/work/starts/focus {launch} (Work ISA ISC-136, ISC-137).
 * A click here is the principal's ask for that one item (PREFERENCES § Trusted channels). The caller check above has
 * already run; a write must also come from a Pulse page itself (Sec-Fetch-Site: same-origin) with a JSON body, so a
 * local script or another app that sends no browser headers cannot start a session through Pulse.
 */
export async function handleStart(req: Request, sub: string, peerAddress?: string | null, mod?: StartModule): Promise<Response> {
  const S: StartModule = mod ?? (await import("../../WORK/Start"));
  const noStore = { "Cache-Control": "no-store" };
  if (sub === "/starts" && req.method === "GET") return Response.json({ launches: await S.liveLaunches() }, { headers: noStore });
  if (req.method !== "POST" || sub === "/starts") return Response.json({ error: "method not allowed" }, { status: 405 });
  if ((req.headers.get("sec-fetch-site") ?? "").toLowerCase() !== "same-origin") {
    return Response.json({ error: "forbidden: a session starts only from a Pulse page" }, { status: 403 });
  }
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return Response.json({ error: "the body must be JSON" }, { status: 415 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return Response.json({ error: "the body must be a JSON object" }, { status: 400 });
  if (sub === "/start") {
    const caller = `pulse:${peerAddress && !/^(127\.|::1$|::ffff:127\.)/.test(peerAddress) ? peerAddress : "this mac"}`;
    const r = await S.start(body.kind, body.id, { caller });
    return r.ok ? Response.json(r, { headers: noStore }) : Response.json({ error: r.reason }, { status: r.status });
  }
  const r = await S.focus(body.launch);
  return r.ok ? Response.json(r) : Response.json({ error: r.reason }, { status: r.status });
}

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/work")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  const sub = pathname.replace(/^\/api\/work/, "") || "/";

  if (sub === "/start" || sub === "/starts" || sub === "/starts/focus") return handleStart(req, sub, peerAddress);

  if (sub === "/status") return Response.json(health());

  if (req.method === "POST" && sub === "/refresh") {
    const r = await refresh();
    return Response.json({ ok: r.ok, reason: r.reason ?? null, lastFetch: state.lastFetch?.toISOString() ?? null });
  }

  // Dispatchable board (Work ISA F5). Reads and writes go through the core Work library only (ISC-43).
  if (sub === "/board" || sub === "/links" || sub === "/move" || sub === "/create" || sub.startsWith("/card/")) return handleBoard(req, sub);

  if (req.method === "GET" && (sub === "/" || sub === "")) {
    return buildResponseFromCache();
  }

  if (req.method === "GET" && sub === "/columns") {
    const resp = buildResponseFromCache();
    const json = await resp.json() as any;
    return Response.json(json.columns ?? {});
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}

// ── CLI smoke ───────────────────────────────────────────────────────────────

if (import.meta.main) {
  state.config = loadWorkConfig();
  console.log("config:", state.config);
  if (state.config.enabled) {
    refresh().then((r) => {
      console.log("refresh:", r);
      const cache = loadCache();
      if (cache) {
        const summary = cache.issues.reduce((acc, i) => {
          acc[i.column] = (acc[i.column] || 0) + 1;
          return acc;
        }, {} as Record<string, number>);
        console.log("issues by column:", summary);
        console.log("total issues:", cache.issues.length);
      }
    });
  }
}

// ── Dispatchable board routes ───────────────────────────────────────────────

/** The work-board rows read so far and where each segment's read stopped: a read after the first scans only bytes appended since (ISC-95). */
const boardLog: { rows: BoardRowLite[]; offsets: Record<string, number> } = { rows: [], offsets: {} };

/**
 * Brings boardLog up to date through the scan worker, so Pulse's main thread never runs the read (Pulse ISA ISC-718:
 * the first read of a large record took 14.7 s synchronously and froze every route). Reads run one after another, so a
 * caller always gets a read that started after its call, and a board request sees every move written before it.
 */
let scanWorker: Worker | null = null;
let scanSeq = 0;
const scanWaiters = new Map<number, (m: { rows?: BoardRowLite[]; offsets?: Record<string, number>; error?: string }) => void>();
let boardRead: Promise<void> = Promise.resolve();

function boardScanWorker(): Worker {
  if (scanWorker) return scanWorker;
  const w = new Worker(new URL("./work-board-scan.worker.ts", import.meta.url).href);
  w.onmessage = (e: MessageEvent) => { const m = e.data as { id: number }; scanWaiters.get(m.id)?.(e.data); scanWaiters.delete(m.id); };
  w.onerror = (e) => {
    console.error(`[${MODULE}] work-board scan worker failed: ${(e as ErrorEvent).message ?? e}`);
    for (const done of scanWaiters.values()) done({ error: "scan worker failed" });
    scanWaiters.clear();
    scanWorker = null;
  };
  (w as unknown as { unref?: () => void }).unref?.(); // Bun's Worker has unref; the DOM type lacks it
  return (scanWorker = w);
}

function refreshBoardRows(): Promise<void> {
  boardRead = boardRead.then(() => new Promise<void>((resolve) => {
    const id = ++scanSeq;
    scanWaiters.set(id, (m) => {
      if (m.error) console.error(`[${MODULE}] work-board replay read failed: ${m.error}`);
      else {
        Object.assign(boardLog.offsets, m.offsets);
        if (m.rows && m.rows.length > 0) {
          boardLog.rows.push(...m.rows);
          boardLog.rows.sort((p, q) => (p.ts < q.ts ? -1 : p.ts > q.ts ? 1 : 0));
        }
      }
      resolve();
    });
    boardScanWorker().postMessage({ id, since: { ...boardLog.offsets } });
  }));
  return boardRead;
}

function boardCtx(engine: BoardEngine): WorkCtx | Response {
  try {
    return engine.work.openContext();
  } catch (err) {
    const reason = err instanceof engine.work.WorkRefusal ? err.message : String(err);
    // Only a board never set up says so (F67); a bound repo the board refuses keeps setup_required alone.
    return Response.json({ setup_required: true, ...(workNeverSetUp(state.config?.reasonCode) ? { configured: false as const } : {}), reason }, { status: 200 });
  }
}

async function handleBoard(req: Request, sub: string): Promise<Response> {
  const url = new URL(req.url);
  let engine: BoardEngine;
  try {
    engine = await loadBoardEngine();
  } catch (err) {
    console.error(`[${MODULE}] board engine failed to load: ${err}`);
    return Response.json({ error: `work board engine failed to load: ${err instanceof Error ? err.message : String(err)}` }, { status: 503 });
  }
  const { board } = engine;
  await refreshBoardRows();
  const rows = () => boardLog.rows;
  if (req.method === "GET" && sub === "/links") return Response.json(board.sessionLinks(rows()));
  const ctx = boardCtx(engine);
  if (ctx instanceof Response) return ctx;
  try {
    if (req.method === "GET" && sub === "/board") {
      return Response.json(await board.boardResponse(ctx, rows, url.searchParams.get("all") === "1", { cache: boardCache }));
    }
    if (req.method === "GET" && sub.startsWith("/card/")) {
      const n = Number(sub.slice("/card/".length));
      if (!Number.isInteger(n) || n <= 0) return Response.json({ error: "bad card number" }, { status: 400 });
      return Response.json(await board.cardResponse(ctx, rows, n));
    }
    if (req.method === "POST" && sub === "/create") {
      const body = await req.json().catch(() => null);
      const r = await board.createResponse(ctx, body);
      board.invalidateBoard(boardCache);
      void warmBoard();
      return Response.json(r.json, { status: r.status });
    }
    if (req.method === "POST" && sub === "/move") {
      const body = await req.json().catch(() => null);
      const r = await board.moveResponse(ctx, body);
      board.invalidateBoard(boardCache);
      void warmBoard();
      return Response.json(r.json, { status: r.status });
    }
  } catch (err) {
    console.error(`[${MODULE}] board route ${sub} failed: ${err}`);
    return Response.json({ error: String(err instanceof Error ? err.message : err) }, { status: 502 });
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}
