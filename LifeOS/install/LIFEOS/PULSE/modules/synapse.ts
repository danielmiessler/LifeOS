import "../../TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
/**
 * Synapse Pulse module — read-only surface over the Synapse input router (the capture/grade/route loop).
 *
 * Composes live numbers from independent probes (each fail-soft; a probe whose source was never set up is skipped, not failed):
 *   ledger    — the install's amber-ledger worker (/stats, /captures), discovered by name
 *   knowledge — MEMORY/KNOWLEDGE note counts by `created:` frontmatter
 *   bookmarks — SEEN_BOOKMARKS KV key count (Cloudflare API) + local social-platform skill state
 *   sheet     — per-path observed sends, present only where a cloud bookmark job runs
 *
 * Route: GET /api/synapse → { generated_at, configured, ledger, knowledge, bookmarks, sheet, inputs, not_set_up?, errors? }
 *   An install with no source at all answers { configured: false, reason } with HTTP 200.
 *
 * Instance wiring is resolved at runtime from USER-zone sources — nothing
 * principal-specific lives in this file: the workers.dev subdomain comes from
 * ~/.config/workflows/config.yaml (`subdomain:`), worker names and the KV
 * namespace id from the WORKFLOWS wrangler configs under USER/CUSTOMIZATIONS.
 * Secrets (Workflows bearer, CF token) never leave this process — the dashboard
 * page consumes only the composed JSON.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { workflowsConfigPath } from "../../TOOLS/WorkflowsConfig";
import { getClaudeDir, lifeosPath } from "../../TOOLS/Paths.ts";

const MODULE_NAME = "synapse";
// Every path is resolved when it is used, never when the module loads, so a test (or an install that moves its config
// root) points the module at another tree by setting the environment.
const claudeHome = (): string => getClaudeDir();
const knowledgeDir = (): string => join(claudeHome(), "LIFEOS", "MEMORY", "KNOWLEDGE");
/** The social-platform skill's state directory; null when no skill fills the social role on this install. */
const xStateDir = (): string | null => (PRIVATE_SKILL_NAMES.social ? join(claudeHome(), "skills", PRIVATE_SKILL_NAMES.social, "State") : null);
const envPath = (): string => join(claudeHome(), ".env");
const workflowsCfgPath = (): string => workflowsConfigPath(homedir());
const workflowsWorkersDir = (): string => join(claudeHome(), "LIFEOS", "USER", "CUSTOMIZATIONS", "WORKFLOWS", "Workers");
/** Optional install-owned mapping of extra ledger source tags onto catalog inputs: { "<input name>": ["<tag>", …] }. */
const inputTagsPath = (): string => join(claudeHome(), "LIFEOS", "USER", "CUSTOMIZATIONS", "SYNAPSE", "inputs.json");

const CACHE_TTL_MS = 60_000;

const state: { running: boolean; cache: { payload: unknown; expiresAt: number } | null; cfAccountId: string | null } = {
  running: false,
  cache: null,
  cfAccountId: null,
};

function workflowsCfg(key: string): string | null {
  try {
    const m = readFileSync(workflowsCfgPath(), "utf8").match(new RegExp(`^\\s*${key}:\\s*["']?([^"'\\n]+)["']?\\s*$`, "m"));
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/** Every Worker config (cloudflare.config.ts, or legacy wrangler.jsonc) under the USER Workflows Workers tree, discovered — this
 *  file ships, so it names no per-instance worker directory. Which workers an
 *  install has is that install's business; we find them by CONTENT (wrangler
 *  `name:` fields, KV bindings), never by hardcoded dir name. */
function workerConfigs(): string[] {
  try {
    const dir = workflowsWorkersDir();
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ["cloudflare.config.ts", "wrangler.jsonc"].map((f) => join(dir, d.name, f)).find((p) => existsSync(p)))
      .filter((p): p is string => !!p);
  } catch { return []; }
}

/** Ledger worker base URL: env override, else discovered wrangler name (`*amber-ledger*`) + subdomain (Workflows config). */
function ledgerBase(): string | null {
  if (process.env.AMBER_LEDGER_URL) return process.env.AMBER_LEDGER_URL.replace(/\/$/, "");
  try {
    for (const cfg of workerConfigs()) {
      const cfgText = readFileSync(cfg, "utf8");
      const name = (cfgText.match(/"name":\s*"([^"]+)"/) ?? cfgText.match(/\bname\s*:\s*["']([^"']+)["']/))?.[1];
      if (!name || !name.includes("amber-ledger")) continue;
      const sub = workflowsCfg("subdomain");
      return sub ? `https://${name}.${sub}.workers.dev` : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** SEEN_BOOKMARKS KV namespace id — discovered by BINDING NAME across the install's worker configs. */
function seenBookmarksKvId(): string | null {
  try {
    for (const cfg of workerConfigs()) {
      const m = readFileSync(cfg, "utf8").match(/"binding":\s*"SEEN_BOOKMARKS",\s*"id":\s*"([a-f0-9]+)"/s);
      if (m) return m[1];
    }
    return null;
  } catch {
    return null;
  }
}

function cfToken(): string | null {
  try {
    const m = readFileSync(envPath(), "utf8").match(/^CLOUDFLARE_API_TOKEN=["']?([^"'\n]+)["']?/m);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

async function ledgerReq(path: string): Promise<any> {
  const base = ledgerBase();
  const token = workflowsCfg("auth_token");
  if (!base) throw new Error("amber ledger URL unresolvable");
  if (!token) throw new Error("no Workflows auth_token");
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`ledger ${path} HTTP ${res.status}`);
  return res.json();
}

async function cfReq(path: string, token: string): Promise<any> {
  const res = await fetch("https://api.cloudflare.com/client/v4" + path, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`cf ${path} HTTP ${res.status}`);
  return res.json();
}

/** Count keys in the SEEN_BOOKMARKS namespace (cursor-paginated). */
async function countSeenBookmarksKV(): Promise<number> {
  const token = cfToken();
  if (!token) throw new Error("no CLOUDFLARE_API_TOKEN");
  const nsId = seenBookmarksKvId();
  if (!nsId) throw new Error("SEEN_BOOKMARKS namespace id unresolvable");
  if (!state.cfAccountId) {
    const acct = await cfReq("/accounts?per_page=1", token);
    state.cfAccountId = acct.result?.[0]?.id ?? null;
    if (!state.cfAccountId) throw new Error("no CF account id");
  }
  let count = 0;
  let cursor = "";
  for (let page = 0; page < 20; page++) {
    const qs = cursor ? `?limit=1000&cursor=${encodeURIComponent(cursor)}` : "?limit=1000";
    const out = await cfReq(`/accounts/${state.cfAccountId}/storage/kv/namespaces/${nsId}/keys${qs}`, token);
    count += out.result?.length ?? 0;
    cursor = out.result_info?.cursor ?? "";
    if (!cursor) break;
  }
  return count;
}

/**
 * KNOWLEDGE notes by `created:` frontmatter — total + 7d/30d windows, per type dir.
 * These are ARCHIVE-WIDE creation counts (every pipeline that writes notes), NOT
 * Synapse output. `amber_promoted` is the ledger-specific number: notes carrying a
 * `source_amber_id` frontmatter key, i.e. promoted from the amber ledger by `amber route`.
 */
// Wiki-page category names per KNOWLEDGE dir — must match the wiki module's
// domainToCategory so /knowledge?category=…&slug=… links resolve.
const DIR_TO_WIKI_CATEGORY: Record<string, string> = {
  Ideas: "idea", People: "person", Companies: "company",
  Research: "research", Blogs: "blog", Books: "book",
};

type KnowledgeCounts = {
  total: number; last7d: number; last30d: number; amber_promoted: number;
  by_type: Record<string, { total: number; last7d: number; last30d: number }>;
  amber_notes: Record<string, { category: string; slug: string }>;
  recent: { title: string; category: string; slug: string; type: string; created: string }[];
};

/** What one note's frontmatter head contributes. Cached per path by mtime+size,
 *  so a rescan re-reads only notes that changed. */
type NoteHead = { mtimeMs: number; size: number; amberId: string | null; created: string | null; t: number | null; title: string | null };
const HEAD_BYTES = 1200;
const SCAN_BATCH = 64;
const noteHeads = new Map<string, NoteHead>();

async function readNoteHead(file: string): Promise<NoteHead | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const st = await stat(file);
    const cached = noteHeads.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
    // created: sits in the frontmatter head; read only the head, never the whole note.
    fh = await open(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const created = head.match(/^created:\s*["']?([0-9T:.Z+-]+)/m)?.[1] ?? null;
    const parsed = created ? Date.parse(created) : NaN;
    const entry: NoteHead = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      amberId: head.match(/^source_amber_id:\s*["']?([a-f0-9-]+)/m)?.[1] ?? null,
      created,
      t: Number.isNaN(parsed) ? null : parsed,
      title: head.match(/^title:\s*["']?(.+?)["']?\s*$/m)?.[1] ?? null,
    };
    noteHeads.set(file, entry);
    return entry;
  } catch {
    return null; // unreadable note — skip its dated fields
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Read only note headers asynchronously so a cache miss does not block Pulse (ISA ISC-23). */
export async function knowledgeCounts(knowledgeRoot: string = knowledgeDir(), nowMs: number = Date.now()): Promise<KnowledgeCounts> {
  const now = nowMs;
  const d7 = now - 7 * 86_400_000;
  const d30 = now - 30 * 86_400_000;
  const by_type: Record<string, { total: number; last7d: number; last30d: number }> = {};
  const amber_notes: Record<string, { category: string; slug: string }> = {};
  const recent: { title: string; category: string; slug: string; type: string; created: string; _t: number }[] = [];
  let total = 0, last7d = 0, last30d = 0, amber_promoted = 0;
  const typeDirs = ["Ideas", "People", "Companies", "Research", "Blogs", "Books"];
  const seen = new Set<string>();
  for (const dir of typeDirs) {
    const abs = join(knowledgeRoot, dir);
    let names: string[];
    try { names = await readdir(abs); } catch { continue; }
    const files = names.filter((f) => f.endsWith(".md") && !f.startsWith("_"));
    const bucket = { total: files.length, last7d: 0, last30d: 0 };
    total += files.length;
    for (let i = 0; i < files.length; i += SCAN_BATCH) {
      const batch = files.slice(i, i + SCAN_BATCH);
      const heads = await Promise.all(batch.map((f) => { const p = join(abs, f); seen.add(p); return readNoteHead(p); }));
      heads.forEach((h, j) => {
        if (!h) return;
        const f = batch[j];
        const slug = f.replace(/\.md$/, "");
        if (h.amberId) {
          amber_promoted++;
          amber_notes[h.amberId] = { category: DIR_TO_WIKI_CATEGORY[dir] ?? "idea", slug };
        }
        if (h.t === null || h.created === null) return;
        if (h.t >= d30) {
          last30d++; bucket.last30d++;
          recent.push({ title: h.title ?? slug, category: DIR_TO_WIKI_CATEGORY[dir] ?? "idea", slug, type: dir, created: h.created, _t: h.t });
        }
        if (h.t >= d7) { last7d++; bucket.last7d++; }
      });
    }
    by_type[dir] = bucket;
  }
  // Drop cache entries for notes that are gone from this directory tree.
  for (const p of noteHeads.keys()) if (p.startsWith(knowledgeRoot) && !seen.has(p)) noteHeads.delete(p);
  recent.sort((a, b) => b._t - a._t);
  return {
    total, last7d, last30d, amber_promoted, by_type, amber_notes,
    recent: recent.slice(0, 40).map(({ _t, ...r }) => r),
  };
}

export function localBookmarkState(): {
  local_seen: number; issues_created: number; issues_skipped: number;
  recent_issues: { issue: number; url: string; created_at: string }[];
} {
  let local_seen = 0, issues_created = 0, issues_skipped = 0;
  const recent_issues: { issue: number; url: string; created_at: string }[] = [];
  const d30 = Date.now() - 30 * 86_400_000;
  try {
    const s = JSON.parse(readFileSync(join(lifeosPath("MEMORY", "STATE", "X"), "bookmarks-state.json"), "utf8"));
    local_seen = Array.isArray(s.seenIds) ? s.seenIds.length : 0;
  } catch { /* absent */ }
  const stateDir = xStateDir();
  if (stateDir) try {
    const s = JSON.parse(readFileSync(join(stateDir, "bookmark-issues.json"), "utf8"));
    for (const v of Object.values(s) as any[]) {
      if (v?.skipped) { issues_skipped++; continue; }
      issues_created++;
      const t = Date.parse(v?.created_at ?? "");
      if (v?.issue && v?.url && !Number.isNaN(t) && t >= d30) {
        recent_issues.push({ issue: v.issue, url: v.url, created_at: v.created_at });
      }
    }
  } catch { /* absent */ }
  recent_issues.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return { local_seen, issues_created, issues_skipped, recent_issues: recent_issues.slice(0, 40) };
}

/**
 * The input catalog mirrors SynapseSystem.md §Inputs: the ways a capture can arrive. An input is "live" only on evidence
 * (ledger rows carrying one of its source tags, or the local bookmark record), "idle" when the mechanism exists but nothing
 * has arrived through it on this install, and "roadmap" when it is not built. `ledger_sources` are the default tags; an
 * install maps its own extra tags, and adds inputs of its own, in USER/CUSTOMIZATIONS/SYNAPSE/inputs.json.
 */
type InputDef = { name: string; trigger: string; component: string; roadmap?: boolean; ledger_sources: string[] };
const INPUTS: InputDef[] = [
  { name: "Summarize hotkey", trigger: "browser hotkey on any page", component: "summarize action → ledger", ledger_sources: ["hotkey", "summarize-hotkey"] },
  { name: "Bookmarks → idea-issues", trigger: "bookmark sweep", component: "bookmark sweep → work queue", ledger_sources: [] },
  { name: "Bookmarks → summarize (cloud)", trigger: "scheduled cloud job", component: "bookmark summarize job → ledger", ledger_sources: ["x-bookmark"] },
  { name: "Harvest → Knowledge", trigger: "harvest on a URL, video or text", component: "harvest skill → classify", ledger_sources: ["harvest"] },
  { name: "Voice markers", trigger: "“begin idea … end idea” spoken to a recorder", component: "lifelog capture", ledger_sources: ["lifelog"] },
  { name: "Feed pipeline", trigger: "RSS, YouTube and social polling", component: "feed poller → processor", ledger_sources: ["feed"] },
  { name: "CLI / skill capture", trigger: "amber capture <url|text>", component: "amber CLI → ledger", ledger_sources: ["cli"] },
  { name: "Gesture / wearable trigger", trigger: "physical trigger from anywhere", component: "—", roadmap: true, ledger_sources: [] },
  { name: "Email → capture", trigger: "forward to a capture address", component: "—", roadmap: true, ledger_sources: [] },
];

/** The install's own extra ledger tags per input name; an absent, unreadable or malformed file adds none. */
export function userInputTags(path: string = inputTagsPath()): Record<string, string[]> {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string[]> = {};
    for (const [name, tags] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(tags)) out[name] = tags.filter((t): t is string => typeof t === "string" && t.length > 0);
    }
    return out;
  } catch { return {}; }
}

/**
 * Inputs this install adds to the catalog: the `inputs` array of the same file, each `{ name, trigger, component,
 * ledger_sources?, roadmap?, after? }`. `after` names the catalog input it follows; without it a built input goes
 * before the first roadmap row and a roadmap one goes last. A malformed entry is skipped; a name already in the
 * catalog is skipped too, so the shipped rows are never redefined.
 */
export function userInputDefs(path: string = inputTagsPath()): Array<InputDef & { after?: string }> {
  try {
    const raw = (JSON.parse(readFileSync(path, "utf8")) as { inputs?: unknown } | null)?.inputs;
    if (!Array.isArray(raw)) return [];
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    const out: Array<InputDef & { after?: string }> = [];
    for (const r of raw as Array<Record<string, unknown>>) {
      const name = str(r?.name);
      if (!name || INPUTS.some((i) => i.name === name) || out.some((i) => i.name === name)) continue;
      const tags = Array.isArray(r.ledger_sources) ? r.ledger_sources.filter((t): t is string => typeof t === "string" && t.length > 0) : [];
      out.push({ name, trigger: str(r.trigger) || "—", component: str(r.component) || "—", roadmap: r.roadmap === true, ledger_sources: tags, ...(str(r.after) ? { after: str(r.after) } : {}) });
    }
    return out;
  } catch { return []; }
}

/** The shipped catalog with the install's own inputs placed in it. */
export function catalogWith(extra: Array<InputDef & { after?: string }>): InputDef[] {
  const rows: InputDef[] = [...INPUTS];
  for (const { after, ...def } of extra) {
    const at = after ? rows.findIndex((r) => r.name === after) : -1;
    const firstRoadmap = rows.findIndex((r) => r.roadmap);
    const index = at >= 0 ? at + 1 : def.roadmap || firstRoadmap < 0 ? rows.length : firstRoadmap;
    rows.splice(index, 0, def);
  }
  return rows;
}

/** The catalog joined with this install's evidence: per-input ledger counts and a live / idle / roadmap status. */
export function inputsWithEvidence(
  bySource: Record<string, number>,
  local: { local_seen: number; issues_created: number },
  cloudParsed: number | null,
  userTags: Record<string, string[]> = {},
  extra: Array<InputDef & { after?: string }> = [],
): Array<{ n: number; name: string; trigger: string; component: string; status: "live" | "idle" | "roadmap"; ledger_sources: string[]; ledger_count: number | null }> {
  return catalogWith(extra).map((i, idx) => {
    const tags = [...new Set([...i.ledger_sources, ...(userTags[i.name] ?? [])])];
    const rows = tags.reduce((n, t) => n + (bySource[t] ?? 0), 0);
    const evidence = rows > 0
      || (i.name === "Bookmarks → idea-issues" && (local.issues_created > 0 || local.local_seen > 0))
      || (i.name === "Bookmarks → summarize (cloud)" && (cloudParsed ?? 0) > 0);
    return {
      n: idx + 1,
      name: i.name,
      trigger: i.trigger,
      component: i.component,
      status: i.roadmap ? "roadmap" : evidence ? "live" : "idle",
      ledger_sources: tags,
      ledger_count: rows || null,
    };
  });
}

/** One ledger capture row → dashboard shape. The Cortex note link prefers the
 *  ledger's own stored `routed_refs` (written at route time — survives note
 *  renames of OTHER notes, visible to every consumer); the filesystem
 *  frontmatter join stays as fallback for rows routed before refs existed. */
function mapCapture(c: any, knowledge: KnowledgeCounts | null): any {
  let actions: string[] | null = null;
  try {
    const a = c.routed_actions ? JSON.parse(c.routed_actions) : null;
    if (Array.isArray(a)) actions = a.filter((x) => typeof x === "string");
  } catch { /* malformed — leave null */ }
  let note: { category: string; slug: string } | null = null;
  try {
    const refs = c.routed_refs ? JSON.parse(c.routed_refs) : null;
    const r = Array.isArray(refs) ? refs.find((x: any) => x?.type === "knowledge_note" && x.category && x.slug) : null;
    if (r) note = { category: String(r.category), slug: String(r.slug) };
  } catch { /* malformed refs — fall back to the scan join */ }
  if (!note) note = knowledge?.amber_notes?.[c.id] ?? null;
  return {
    id: c.id,
    source: c.source,
    score: c.score ?? null,
    title: c.title || null,
    url: c.url || null,
    author: c.author || null,
    content_kind: c.content_kind || "other",
    excerpt: c.excerpt || null,
    grade_version: c.grade_version || null,
    routed_actions: actions,
    alert: c.alert || null,
    captured_at: c.captured_at,
    status: c.status,
    note,
  };
}

/** What a source that was never set up says in plain words, keyed by the feed name the page uses. */
const NOT_SET_UP = {
  ledger: "No capture ledger is set up on this install yet.",
  bookmarks_cloud: "No cloud bookmark job is set up on this install yet.",
} as const;

/**
 * The report for /api/synapse. A source that was never set up is named in `not_set_up` and is not an error; `errors` holds
 * only a source that was set up and then failed to read, and is left out when there are none. An install with no source at
 * all answers `configured: false` with a plain-words reason, so the page draws its set-up state.
 */
export async function composeSynapse(): Promise<any> {
  const errors: Record<string, string> = {};
  const notSetUp: Record<string, string> = {};
  const failed = (key: string) => (e: unknown) => { errors[key] = String((e as Error)?.message ?? e); return null; };

  const hasLedger = ledgerBase() !== null;
  if (!hasLedger) notSetUp.ledger = NOT_SET_UP.ledger;
  const hasCloud = seenBookmarksKvId() !== null;
  if (!hasCloud) notSetUp.bookmarks_cloud = NOT_SET_UP.bookmarks_cloud;

  const [ledgerStats, ledgerRecent, ledgerAlerts, cloudParsed] = await Promise.all([
    hasLedger ? ledgerReq("/stats").catch(failed("ledger")) : null,
    hasLedger ? ledgerReq("/captures?limit=50").catch(failed("captures")) : null,
    // unacked security alerts — acked rows carry alert='security_critical:acked' and don't match
    hasLedger ? ledgerReq("/captures?alert=security_critical&limit=20").catch(failed("alerts")) : null,
    hasCloud ? countSeenBookmarksKV().catch(failed("bookmarks_cloud")) : null,
  ]);

  let knowledge: KnowledgeCounts | null = null;
  try { knowledge = await knowledgeCounts(); } catch (e: any) { errors.knowledge = String(e?.message ?? e); }

  const local = localBookmarkState();

  if (!hasLedger && !hasCloud && !(knowledge?.total) && local.local_seen === 0 && local.issues_created === 0 && Object.keys(errors).length === 0) {
    return {
      generated_at: new Date().toISOString(),
      configured: false,
      reason: "Synapse has nothing to show yet. It starts once you set up a capture source: a capture ledger, a bookmark job, or notes in your Knowledge Archive.",
    };
  }

  const bySource: Record<string, number> = {};
  for (const r of ledgerStats?.by_source ?? []) bySource[r.source] = r.n;
  const byStatus: Record<string, number> = {};
  for (const r of ledgerStats?.by_status ?? []) byStatus[r.status] = r.n;

  const inputs = inputsWithEvidence(bySource, local, cloudParsed, userInputTags(), userInputDefs());
  const hotkeyRows = inputs.find((i) => i.name === "Summarize hotkey")?.ledger_count ?? null;

  return {
    generated_at: new Date().toISOString(),
    configured: true,
    ledger: ledgerStats
      ? {
          total: ledgerStats.total,
          by_source: bySource,
          by_status: byStatus,
          captured: byStatus.captured ?? 0,
          routed: byStatus.routed ?? 0,
          recent: (ledgerRecent?.captures ?? []).map((c: any) => mapCapture(c, knowledge)),
        }
      : null,
    // Unacked security-critical captures — the global Pulse banner feed. Each
    // carries its Cortex note ref so the banner can deep-link the review.
    alerts: (ledgerAlerts?.captures ?? []).map((c: any) => mapCapture(c, knowledge)),
    // amber_notes is join material for `recent`, not a dashboard number — keep the payload lean
    knowledge: knowledge ? { ...knowledge, amber_notes: undefined } : null,
    bookmarks: {
      cloud_parsed: cloudParsed, // SEEN_BOOKMARKS KV — successful cron sends only (put gated on response.ok); 90d TTL rolling window
      ...local,
    },
    sheet: {
      // No local spreadsheet credential exists (the sending worker holds it), so sends are reported per instrumented path,
      // and only on an install that runs the cloud bookmark job.
      paths: cloudParsed === null ? [] : [
        { name: "Bookmark job → sheet", count: cloudParsed, note: "Seen-bookmark keys, written only after a successful summarize and send. They expire after 90 days, so this is a rolling window." },
        { name: "Hotkey and app saves → sheet", count: hotkeyRows, note: "Ledger rows from the hotkey and app saves. Every summarize writes the sheet and the ledger together." },
      ],
    },
    inputs,
    ...(Object.keys(notSetUp).length ? { not_set_up: notSetUp } : {}),
    ...(Object.keys(errors).length ? { errors } : {}),
  };
}

/** One compose at a time. A request that finds the cache expired gets the last
 *  payload at once while this refreshes it (ISA ISC-23); only the very first
 *  request with no payload at all waits, and it joins the run start() began. */
let inflight: Promise<unknown> | null = null;
let generation = 0; // bumped by an ack, so a compose begun before it never lands
function refresh(): Promise<unknown> {
  if (inflight) return inflight;
  const gen = generation;
  const run: Promise<unknown> = composeSynapse()
    .then((payload) => {
      if (gen === generation) state.cache = { payload, expiresAt: Date.now() + CACHE_TTL_MS };
      return payload;
    })
    .finally(() => { if (inflight === run) inflight = null; });
  inflight = run;
  return run;
}

export function start(): void {
  state.running = true;
  // Warm the cache so the first /api/synapse after a Pulse restart is not a cold scan.
  refresh().catch((e) => console.error(`[${MODULE_NAME}] warm compose failed: ${e?.message ?? e}`));
  console.log(`[${MODULE_NAME}] Started — serving /api/synapse`);
}

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  // POST /api/synapse/ack {id} — mark a security alert reviewed. The ack lives
  // in the ledger row itself (alert → 'security_critical:acked'), so it is
  // durable and visible to every consumer, not just this dashboard.
  if (pathname === "/api/synapse/ack") {
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    let id: string | null = null;
    try { id = String((await req.json() as any)?.id || "") || null; } catch { /* no body */ }
    if (!id || !/^[a-f0-9-]{36}$/.test(id)) return Response.json({ error: "valid capture id required" }, { status: 400 });
    const base = ledgerBase();
    const token = workflowsCfg("auth_token");
    if (!base || !token) return Response.json({ error: "ledger unresolvable" }, { status: 502 });
    // Alert rows are only ever created at route time, so status is 'routed'
    // already — re-sending it keeps the enrich endpoint's unconditional status
    // write a no-op.
    const res = await fetch(`${base}/captures/${id}/enrich`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ alert: "security_critical:acked", status: "routed" }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return Response.json({ error: `ledger HTTP ${res.status}` }, { status: 502 });
    state.cache = null; // the banner should clear on the next fetch, not in 60s
    generation++;
    inflight = null;
    return Response.json({ status: "acked", id });
  }
  if (pathname !== "/api/synapse" && pathname !== "/api/synapse/") return null;
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  // ?fresh=1 rebuilds now, so a scheduled reader never gets an hours-old copy (public PR #2565, @hjbrandt).
  if (new URL(req.url).searchParams.get("fresh") === "1") return Response.json(await refresh(), { headers: { "X-Synapse-Cache": "fresh" } });
  if (state.cache && state.cache.expiresAt > Date.now()) {
    return Response.json(state.cache.payload, { headers: { "X-Synapse-Cache": "hit" } });
  }
  if (state.cache) {
    // Expired: serve the last payload now and refresh behind it.
    refresh().catch((e) => console.error(`[${MODULE_NAME}] refresh failed: ${e?.message ?? e}`));
    return Response.json(state.cache.payload, { headers: { "X-Synapse-Cache": "stale" } });
  }
  const payload = await refresh();
  return Response.json(payload);
}

export function health(): { running: boolean } {
  return { running: state.running };
}
