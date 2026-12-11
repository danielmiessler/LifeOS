/**
 * Apps (Pulse ISA F52): the cards behind /apps and /apps?app=<slug>, built from the
 * Apple Apps group (F48) plus what each app's own repo says about it: its icon, its
 * ISA's one-sentence ideal state and summary, its changelog, its recent commits.
 *
 * Routes (answered through the projects module):
 *   GET /api/projects/apps              → { generatedAt, apps: AppCard[] }
 *   GET /api/projects/apps/<slug>/icon  → image/png, 404 when the app has no icon
 *
 * Data/code separation: no app name, bundle id or path is written here. Everything is
 * read from PROJECTS.md and the repos at request time. Never throws: a field that
 * cannot be read is null or empty.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppInfo, Project } from "./projects";
import { conform } from "../../TOOLS/lib/IsaTemplate";

export type VersionState = "current" | "update" | "ahead" | "not-installed" | "unknown" | "on-device";

export interface AppCard {
  slug: string;
  name: string;
  /** One sentence: the ISA's L3, else the row's description. */
  tagline: string | null;
  /** The PROJECTS.md row's description cell. */
  summary: string | null;
  /** The ISA's L2 bullets, plain text. */
  about: string[];
  /** The ISA's Vision section, first paragraph. */
  vision: string | null;
  platform: AppInfo["platform"];
  bundle: string | null;
  version: { repo: string | null; build: string | null; installed: string | null; state: VersionState };
  ships: AppInfo["ships"];
  /** A link that opens this app in the TestFlight app (iPhone, Apple TV or Mac), or null when it does not ship there or its App Store record id is unknown (ISC-1104). */
  testflight: string | null;
  /** A shell line that installs it on this Mac, or null (device apps, rows with no install step). */
  install: string | null;
  icon: string | null; // URL of the icon route, or null
  /** A layered icon (an Apple TV image stack): its layers' URLs, back to front, for a drawn parallax. */
  iconLayers: string[] | null;
  /** github: the app's GitHub repo, read from the row's path cell (else the repo's origin remote); private is null when unsaid. */
  repo: { path: string; url: string | null; github: { url: string; private: boolean | null } | null };
  /**
   * template/latest/missing: the ISA's standing against the current ISA template (read from its sections, never its stamp);
   * checkup: its frontmatter `checkup:` value, e.g. "2026-10-13 current 0→0", or null when it has had none (ISC-910).
   */
  isa: { path: string; progress: string | null; phase: string | null; template: string | null; latest: boolean | null; missing: string[]; checkup: string | null } | null;
  changes: { version: string; date: string | null; notes: string[] }[];
  activity: { lastCommit: string | null; commits30d: number | null };
}

const SKIP = new Set(["node_modules", ".git", "build", "target", "DerivedData", "out", "dist", ".next", "Pods", "Vendor", ".build"]);

const home = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** URL-safe slug of a display name; the caller keeps them unique. */
export function slugOf(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app";
}

function readText(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/** The text under a markdown heading that starts with `prefix`, up to the next heading of the same or higher level. */
export function section(md: string, prefix: RegExp): string | null {
  const lines = md.split("\n");
  const i = lines.findIndex((l) => prefix.test(l));
  if (i < 0) return null;
  const level = (lines[i].match(/^#+/)?.[0].length) ?? 2;
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) {
    const h = l.match(/^(#+)\s/);
    if (h && h[1].length <= level) break;
    out.push(l);
  }
  return out.join("\n").trim() || null;
}

const plain = (s: string) => s.replace(/\*\*|__|`/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();

/** What an ISA says about the app: its L3 sentence, L2 bullets, Vision, progress and phase. */
export function readIsaStory(md: string): { l3: string | null; l2: string[]; vision: string | null; progress: string | null; phase: string | null } {
  const fm = md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  const field = (k: string) => fm.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1]?.replace(/^["']|["']$/g, "").trim() ?? null;
  const l3raw = section(md, /^###\s+L3\b/);
  const l3 = l3raw ? plain(l3raw.split(/\n\s*\n/)[0]) || null : null;
  const l2raw = section(md, /^###\s+L2\b/) ?? "";
  const l2 = l2raw.split("\n").filter((l) => /^\s*[-*]\s+/.test(l)).map((l) => plain(l.replace(/^\s*[-*]\s+/, ""))).filter(Boolean);
  const visionRaw = section(md, /^##\s+Vision\b/);
  const vision = visionRaw ? plain(visionRaw.split(/\n\s*\n/)[0]) || null : null;
  return { l3, l2, vision, progress: field("progress"), phase: field("phase") };
}

/** The newest entries of a CHANGELOG.md: `## 1.2.3 — 2026-11-28`, `## [1.2.3] - date` or `## v1.2.3`. */
export function readChangelog(md: string, limit = 4): AppCard["changes"] {
  const out: AppCard["changes"] = [];
  const blocks = md.split(/^##\s+/m).slice(1);
  for (const b of blocks) {
    const [head, ...rest] = b.split("\n");
    const m = head.match(/\[?v?(\d+(?:\.\d+){1,3}[^\]\s]*)\]?(?:\s*[—–-]\s*(\d{4}-\d{2}-\d{2}))?/);
    if (!m) continue;
    const notes = rest.filter((l) => /^\s*[-*]\s+/.test(l)).map((l) => plain(l.replace(/^\s*[-*]\s+/, ""))).filter((n) => n && !/^criteria:/i.test(n)).slice(0, 4);
    out.push({ version: m[1], date: m[2] ?? null, notes });
    if (out.length >= limit) break;
  }
  return out;
}

/** Order two dotted versions; null when either is missing. */
export function compare(a: string | null, b: string | null): -1 | 0 | 1 | null {
  if (!a || !b) return null;
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function versionState(app: AppInfo): VersionState {
  if (app.platform !== "macos") return "on-device";
  if (!app.installed) return "not-installed";
  const c = compare(app.installed.version, app.version);
  return c === null ? "unknown" : c < 0 ? "update" : c > 0 ? "ahead" : "current";
}

/** The Mac install line of a deploy cell: the segment labelled app, mac or surfaces, else the first. */
export function installLine(path: string, deploy: string): string | null {
  if (!deploy || deploy === "—") return null;
  const segs = deploy.split(/\s+·\s+/).map((s) => s.trim()).filter(Boolean);
  const labelled = segs.find((s) => /^(app|mac|surfaces)\s/i.test(s));
  const seg = (labelled ?? segs[0] ?? "").replace(/^(app|mac|surfaces)\s+/i, "").replace(/\s*\(.*$/, "").trim();
  return seg ? `cd ${path.split(/\s/)[0]} && ${seg}` : null;
}

// ── Icons ────────────────────────────────────────────────────────────────────

const CACHE = join(homedir(), "Library", "Caches", "LifeOS", "pulse-app-icons");

function walk(dir: string, depth: number, out: string[]): void {
  if (depth < 0 || out.length > 400) return;
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return; }
  for (const e of entries) {
    if (e.startsWith(".") || SKIP.has(e)) continue;
    const p = join(dir, e);
    let st: ReturnType<typeof statSync>;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, depth - 1, out);
    else if (/\.(png|icns)$/i.test(e)) out.push(p);
  }
}

function pixelWidth(p: string): number {
  const r = spawnSync("sips", ["-g", "pixelWidth", p], { encoding: "utf8", timeout: 3000 });
  return parseInt(r.stdout?.match(/pixelWidth:\s*(\d+)/)?.[1] ?? "0", 10) || 0;
}

/** Rank an icon candidate by its name and folder; 0 means it is not an app icon. */
export function iconScore(path: string): number {
  const p = path.toLowerCase();
  if (/menu|glyph|favicon|tray|status|toolbar|template|screenshot|preview|before|after/.test(p)) return 0;
  let s = 0;
  if (/appicon|app-icon|app_icon/.test(p)) s += 5;
  else if (/(^|\/)icon[-_.@0-9x]*\.(png|icns)$/.test(p) || /\/icons?\//.test(p)) s += 3;
  else return 0;
  if (/1024|512@2x/.test(p)) s += 3;
  if (/\.appiconset\//.test(p)) s += 1;
  if (/\.icns$/.test(p)) s += 1;
  return s;
}

/** The best icon file for a repo (and its installed bundle as a fallback), or null. */
export function findIcon(repo: string, installedApp: string | null): string | null {
  const files: string[] = [];
  walk(repo, 6, files);
  const ranked = files.map((f) => ({ f, s: iconScore(f.slice(repo.length)) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  for (const { f } of ranked.slice(0, 6)) if (f.endsWith(".icns") || pixelWidth(f) >= 256) return f;
  if (installedApp) {
    const plist = join(installedApp, "Contents", "Info.plist");
    const r = spawnSync("plutil", ["-extract", "CFBundleIconFile", "raw", "-o", "-", plist], { encoding: "utf8", timeout: 2000 });
    const name = r.status === 0 ? r.stdout.trim() : "";
    if (name) {
      const icns = join(installedApp, "Contents", "Resources", name.endsWith(".icns") ? name : `${name}.icns`);
      if (existsSync(icns)) return icns;
    }
  }
  return ranked[0]?.f ?? null;
}

/** The layers of an Apple TV image stack in a repo, back to front, each its largest PNG; null when there is none. */
export function findIconStack(repo: string): string[] | null {
  const stacks: string[] = [];
  const look = (dir: string, depth: number) => {
    if (depth < 0) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      if (e.startsWith(".") || SKIP.has(e)) continue;
      const p = join(dir, e);
      if (e.endsWith(".imagestack") && /icon/i.test(e)) stacks.push(p);
      else { try { if (statSync(p).isDirectory()) look(p, depth - 1); } catch { /* skip */ } }
    }
  };
  look(repo, 6);
  const stack = stacks.sort((a, b) => Number(/store/i.test(b)) - Number(/store/i.test(a)))[0];
  if (!stack) return null;
  let order: string[] = [];
  try { order = (JSON.parse(readFileSync(join(stack, "Contents.json"), "utf8")).layers ?? []).map((l: { filename: string }) => l.filename); } catch { return null; }
  const layers: string[] = [];
  for (const name of [...order].reverse()) {
    const set = join(stack, name, "Content.imageset");
    let pngs: string[] = [];
    try { pngs = readdirSync(set).filter((f) => f.endsWith(".png")).map((f) => join(set, f)); } catch { continue; }
    const best = pngs.sort((a, b) => statSync(b).size - statSync(a).size)[0];
    if (best) layers.push(best);
  }
  return layers.length ? layers : null;
}

/** The icon as PNG bytes: a PNG is read as is, an .icns is converted once into the cache. */
export function iconPng(file: string, slug: string): Uint8Array | null {
  try {
    if (file.toLowerCase().endsWith(".png")) return readFileSync(file);
    mkdirSync(CACHE, { recursive: true });
    const out = join(CACHE, `${slug}.png`);
    const fresh = existsSync(out) && statSync(out).mtimeMs >= statSync(file).mtimeMs;
    if (!fresh) {
      const r = spawnSync("sips", ["-s", "format", "png", "-Z", "512", file, "--out", out], { encoding: "utf8", timeout: 8000 });
      if (r.status !== 0 || !existsSync(out)) return null;
    }
    return readFileSync(out);
  } catch {
    return null;
  }
}

// ── Cards ────────────────────────────────────────────────────────────────────

function git(repo: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

/** The GitHub repo a row's path cell names ("~/x · github.com/o/x (private)"; a "source" repo wins over a public mirror), or null. Pure. */
export function githubOf(cell: string): { url: string; private: boolean | null } | null {
  const hits = cell.split("·").map((part) => ({ part: part.trim(), m: part.match(/\bgithub\.com[/:]([\w.-]+)\/([\w-]+(?:\.(?!git\b)[\w-]+)*)/i) })).filter((h) => h.m);
  const pick = hits.find((h) => /^source\b/i.test(h.part)) ?? hits[0];
  if (!pick?.m) return null;
  return { url: `https://github.com/${pick.m[1]}/${pick.m[2]}`, private: /\(private\)/i.test(pick.part) ? true : /\(public\)/i.test(pick.part) ? false : null };
}

/** The repo folder a project row's app was found in. */
function repoOf(p: Project & { appRepo?: string }): string | null {
  return p.appRepo ? home(p.appRepo) : null;
}

export interface Built { cards: AppCard[]; icons: Map<string, string>; layers: Map<string, string[]> }

/** Every app's card, plus where each slug's icon file is. Never throws. */
export function buildCards(apps: (Project & { appRepo?: string })[], storeIds: Map<string, string> = new Map()): Built {
  const cards: AppCard[] = [];
  const icons = new Map<string, string>();
  const layers = new Map<string, string[]>();
  const used = new Set<string>();
  for (const p of apps) {
    const app = p.app;
    const repo = repoOf(p);
    if (!app || !repo) continue;
    let slug = slugOf(p.name);
    for (let n = 2; used.has(slug); n++) slug = `${slugOf(p.name)}-${n}`;
    used.add(slug);
    const isaMd = readText(join(repo, "ISA.md"));
    const story = isaMd ? readIsaStory(isaMd) : null;
    const cl = readText(join(repo, "CHANGELOG.md"));
    let iconFile: string | null = null;
    try { iconFile = findIcon(repo, app.installed?.path ?? null); } catch { iconFile = null; }
    let stack: string[] | null = null;
    try { stack = findIconStack(repo); } catch { stack = null; }
    if (!iconFile && stack) iconFile = stack[stack.length - 1] ?? null; // the front layer stands in for a flat icon
    if (iconFile) icons.set(slug, iconFile);
    if (stack) layers.set(slug, stack);
    const changes = cl ? readChangelog(cl) : [];
    // A repo plist can lag its own changelog; the newer of the two is the repo's version.
    const repoVersion = compare(changes[0]?.version ?? null, app.version) === 1 ? changes[0].version : app.version;
    const appNow: AppInfo = { ...app, version: repoVersion };
    const since = git(repo, ["rev-list", "--count", "--since=30.days", "HEAD"]);
    let standing: ReturnType<typeof conform> | null = null;
    try { standing = isaMd ? conform(isaMd, join(repo, "ISA.md")) : null; } catch { standing = null; }
    const github = githubOf(p.path ?? "") ?? githubOf(git(repo, ["remote", "get-url", "origin"]) ?? "");
    cards.push({
      slug,
      name: p.name,
      tagline: story?.l3 ?? (p.stack ? plain(p.stack).split(/(?<=[.!?])\s/)[0] : null),
      summary: p.stack ? plain(p.stack) : null,
      about: story?.l2 ?? [],
      vision: story?.vision ?? null,
      platform: app.platform,
      bundle: app.bundle,
      version: { repo: repoVersion, build: app.build ?? null, installed: app.installed?.version ?? null, state: versionState(appNow) },
      ships: app.ships,
      testflight: app.ships === "testflight" && app.platform !== "tvos" && app.bundle ? testflightLink(storeIds.get(app.bundle) ?? "") : null,
      install: app.platform === "macos" ? installLine(p.path, p.deploy) : null,
      icon: iconFile ? `/api/projects/apps/${slug}/icon` : null,
      iconLayers: stack ? stack.map((_, i) => `/api/projects/apps/${slug}/icon?layer=${i}`) : null,
      repo: { path: repo.replace(homedir(), "~"), url: p.href, github },
      isa: isaMd
        ? {
            path: join(repo, "ISA.md").replace(homedir(), "~"), progress: story?.progress ?? null, phase: story?.phase ?? null,
            template: standing?.template ?? null, latest: standing ? standing.latest : null, missing: standing?.missing.map((m) => m.detail) ?? [], checkup: standing?.checkup ?? null,
          }
        : null,
      changes,
      activity: { lastCommit: git(repo, ["log", "-1", "--format=%cI"]), commits30d: since === null ? null : parseInt(since, 10) },
    });
  }
  return { cards, icons, layers };
}

// ── The saved copy (ISC-967) ─────────────────────────────────────────────────
// Building the cards walks repos, converts icons and runs git, which is far too slow
// for a request. So a background process builds them once into a folder (cards.json
// plus one sized PNG per icon), and requests only ever read that folder.

export const cacheDir = (): string => process.env.PULSE_APPS_CACHE || join(homedir(), "Library", "Caches", "LifeOS", "pulse-apps");

/** The card shape the saved copy holds; a copy of another shape is rebuilt, never served (2: ISA standing and GitHub repo, ISC-910; 3: the TestFlight link, ISC-1104). */
export const SHAPE = 3;

export interface Saved { shape?: number; builtAt: string; source: string; signature: string; watch: string[]; cards: AppCard[] }

/** The modification times of the watched files as one string; a missing file counts as 0. */
export function signatureOf(watch: string[]): string {
  return watch.map((p) => { try { return Math.round(statSync(p).mtimeMs); } catch { return 0; } }).join(".");
}

/** The files whose change means the saved copy is out of date. */
export function watchList(projectsPath: string, apps: (Project & { appRepo?: string })[]): string[] {
  const out = [projectsPath];
  for (const p of apps) {
    const repo = repoOf(p);
    if (!repo) continue;
    for (const f of [".git/logs/HEAD", "ISA.md", "CHANGELOG.md", "project.yml", "apple-release.json"]) out.push(join(repo, f));
    if (p.app?.installed) out.push(join(p.app.installed.path, "Contents", "Info.plist"));
  }
  return out;
}

/** One icon file as a PNG no larger than 512 px at `out`; converted only when the source is newer. */
function sizedPng(src: string, out: string): number | null {
  try {
    const fresh = existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs;
    if (!fresh) {
      const r = spawnSync("sips", ["-s", "format", "png", "-Z", "512", src, "--out", out], { encoding: "utf8", timeout: 15000 });
      if (r.status !== 0 || !existsSync(out)) return null;
    }
    return Math.round(statSync(out).mtimeMs);
  } catch {
    return null;
  }
}

/** Build every card and icon into `dir` and write cards.json last, by rename, so a reader never sees half a copy. */
export function saveCopy(apps: (Project & { appRepo?: string })[], projectsPath: string, dir = cacheDir(), storeIds: Map<string, string> = new Map()): Saved {
  mkdirSync(dir, { recursive: true });
  const built = buildCards(apps, storeIds);
  for (const card of built.cards) {
    const src = built.icons.get(card.slug);
    const v = src ? sizedPng(src, join(dir, `${card.slug}.png`)) : null;
    card.icon = v ? `/api/projects/apps/${card.slug}/icon?v=${v}` : null;
    const stack = built.layers.get(card.slug);
    if (stack) {
      const urls = stack.map((f, i) => { const lv = sizedPng(f, join(dir, `${card.slug}-layer${i}.png`)); return lv ? `/api/projects/apps/${card.slug}/icon?layer=${i}&v=${lv}` : null; });
      card.iconLayers = urls.every(Boolean) ? (urls as string[]) : null;
    }
  }
  const watch = watchList(projectsPath, apps);
  const saved: Saved = { shape: SHAPE, builtAt: new Date().toISOString(), source: projectsPath, signature: signatureOf(watch), watch, cards: built.cards };
  const tmp = join(dir, `cards.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(saved, null, 1));
  renameSync(tmp, join(dir, "cards.json"));
  return saved;
}

/** The saved copy built from `source` (a projects file), or null when there is none, it was built from another file, or it cannot be read. */
export function readCopy(source: string, dir = cacheDir()): Saved | null {
  try {
    const s = JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) as Saved;
    return s.shape === SHAPE && s.source === source && Array.isArray(s.cards) && Array.isArray(s.watch) ? s : null;
  } catch {
    return null;
  }
}

/** Whether the saved copy should be rebuilt: a watched file changed, or it is over an hour old. */
export function isStale(s: Saved, now = Date.now()): boolean {
  return now - Date.parse(s.builtAt) > 3_600_000 || signatureOf(s.watch) !== s.signature;
}

// ── TestFlight links (ISC-1104) ──────────────────────────────────────────────
// TestFlight opens an app from its App Store Connect record id. The id never changes
// once Apple makes the record, so the build looks each bundle up once and keeps the
// answer in the cache folder; a lookup that fails is tried again on the next build.

/** The link that opens an app in TestFlight, or null for anything but a numeric record id. */
export function testflightLink(id: string): string | null {
  return /^\d+$/.test(id) ? `itms-beta://beta.itunes.apple.com/v1/app/${id}` : null;
}

/** Each bundle's App Store Connect record id, from the kept file first and `lookup` for the rest. Never throws. */
export async function storeIdsFor(bundles: string[], lookup: (bundle: string) => Promise<string | null>, dir = cacheDir()): Promise<Map<string, string>> {
  const file = join(dir, "store-ids.json");
  let kept: Record<string, string> = {};
  try { kept = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>; } catch { kept = {}; }
  let changed = false;
  for (const b of new Set(bundles)) {
    if (typeof kept[b] === "string" && /^\d+$/.test(kept[b])) continue;
    try {
      const id = await lookup(b);
      if (id && /^\d+$/.test(id)) { kept[b] = id; changed = true; }
    } catch { /* no key, no record or no network: tried again next build */ }
  }
  if (changed) {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(kept, null, 1));
      renameSync(tmp, file);
    } catch { /* the ids still serve this build */ }
  }
  return new Map(Object.entries(kept).filter(([, v]) => typeof v === "string" && /^\d+$/.test(v)));
}
