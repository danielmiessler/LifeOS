#!/usr/bin/env bun
/**
 * SiteDrift.ts — evidence for the UpdateSite intent: which pages the site builds, which have no
 * row in the Brand config, and what moved since each living page last changed.
 *
 *   bun skills/Brand/Tools/SiteDrift.ts                 # human-readable report
 *   bun skills/Brand/Tools/SiteDrift.ts --json          # same facts as JSON
 *   bun skills/Brand/Tools/SiteDrift.ts --page /ideas   # one registered page
 *   bun skills/Brand/Tools/SiteDrift.ts --links         # also probe every link on living pages
 *   bun skills/Brand/Tools/SiteDrift.ts --strict        # exit 3 when a page has no row or a row's source is gone
 *
 * Which copy of the site it reads: the remote's default branch, fetched first, because that is what is
 * deployed. A checkout that is behind its remote, or that holds someone's uncommitted edit, is never the
 * evidence. A repo with no remote is read at its last commit. --worktree reads the files as they sit on
 * disk (for a tree a run is editing), --repo <dir> names another checkout of the same site, --ref <ref>
 * names the ref, --no-fetch skips the fetch.
 *
 * Reads "## Site pages", "## Variables" and "## Retired names" from
 * LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Brand/Surfaces.md. It reports leads and never edits anything:
 * a source newer than a page says the source moved, never that the page is wrong.
 *
 * Exit codes: 0 report written · 1 config missing or invalid · 3 (--strict) unregistered page or missing source.
 * Test seams: --surfaces <file> · --feed-file <file> · --no-feed · --now <iso> · --max-stamp-days <n> (default 60).
 * The report's "read" field says which copy was read (from, commit, note).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";

export type PageClass = "living" | "generated" | "static";
export type PageRow = { page: string; sources: string[]; cls: PageClass; truth: string; updatedBy: string };
export type Retired = { old: string; now: string };
export type Stamp = { text: string; date: string; ageDays: number; line: number };
export type FeedItem = { title: string; link: string; date: string };

const CLASSES: PageClass[] = ["living", "generated", "static"];
const SKIP_DIRS = new Set(["node_modules", "public", "scripts", "functions", "data"]);
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export function section(md: string, name: string): string | undefined {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = md.split(new RegExp("^## " + esc + "\\s*$", "m"));
  return parts[1]?.split(/^## /m)[0];
}
export function tableRows(sec: string): string[][] {
  return sec
    .split("\n")
    .filter((l) => l.trim().startsWith("|") && !/^\|\s*:?-/.test(l.trim()))
    .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}
const ticks = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

export function parseVars(md: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const r of tableRows(section(md, "Variables") ?? "").slice(1)) {
    const k = (r[0] ?? "").replace(/`/g, "");
    const v = ticks(r[1] ?? "")[0] ?? (r[1] ?? "");
    if (k.startsWith("$")) vars.set(k, v);
  }
  return vars;
}
/** Expands $VARS (longest name first) and a leading ~. */
export function expand(value: string, vars: Map<string, string>): string {
  let out = value;
  for (let i = 0; i < 4; i++) {
    const before = out;
    for (const k of [...vars.keys()].sort((a, b) => b.length - a.length)) out = out.split(k).join(vars.get(k)!);
    if (out === before) break;
  }
  return out.startsWith("~/") ? join(homedir(), out.slice(2)) : out;
}
export function parsePages(md: string): { rows: PageRow[]; problems: string[] } {
  const sec = section(md, "Site pages");
  const problems: string[] = [];
  if (!sec) return { rows: [], problems: ['missing section "## Site pages"'] };
  const t = tableRows(sec);
  const header = (t[0] ?? []).map((h) => h.toLowerCase());
  const col = (n: string) => header.indexOf(n.toLowerCase());
  const iPage = col("Page"), iSrc = col("Source"), iCls = col("Class"), iTruth = col("Truth sources"), iBy = col("Updated by");
  if ([iPage, iSrc, iCls, iTruth, iBy].some((i) => i < 0)) {
    return { rows: [], problems: ['"## Site pages" header must include the columns Page, Source, Class, Truth sources and Updated by'] };
  }
  const rows: PageRow[] = [];
  for (const r of t.slice(1)) {
    const page = (r[iPage] ?? "").replace(/`/g, "");
    const cls = (r[iCls] ?? "").toLowerCase() as PageClass;
    const sources = ticks(r[iSrc] ?? "");
    if (!page) continue;
    if (!CLASSES.includes(cls)) problems.push('site page "' + page + '" has class "' + r[iCls] + '" (use living, generated or static)');
    if (!sources.length) problems.push('site page "' + page + '" names no source file in backticks');
    const dash = (c?: string) => !c || c === "—" || c === "-";
    if (cls === "living" && dash(r[iTruth])) problems.push('living page "' + page + '" names no truth source');
    if (cls !== "static" && dash(r[iBy])) problems.push('site page "' + page + '" does not say what updates it');
    rows.push({ page, sources, cls, truth: r[iTruth] ?? "", updatedBy: r[iBy] ?? "" });
  }
  if (!rows.length) problems.push('"## Site pages" has no rows');
  return { rows, problems };
}
export function parseRetired(md: string): Retired[] {
  return tableRows(section(md, "Retired names") ?? "").slice(1)
    .map((r) => ({ old: (r[0] ?? "").replace(/`/g, ""), now: (r[1] ?? "").replace(/`/g, "") }))
    .filter((r) => r.old);
}
/** Every .md and .txt under the content root that is not inside a post directory, relative to the root. */
export function discover(contentRoot: string, postDirs: string[]): string[] {
  const found: string[] = [];
  const posts = new Set(postDirs.map((d) => d.replace(/^\/|\/$/g, "")));
  const walk = (rel: string) => {
    for (const name of readdirSync(join(contentRoot, rel))) {
      if (name.startsWith(".")) continue;
      const r = rel ? rel + "/" + name : name;
      const st = statSync(join(contentRoot, r));
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name) && !posts.has(r)) walk(r); }
      else if (/\.(md|txt)$/.test(name)) found.push(r);
    }
  };
  walk("");
  return found.sort();
}
/** The same rule as discover, over a list of paths relative to the content root (a git tree has no directories to walk). */
export function discoverPaths(paths: string[], postDirs: string[]): string[] {
  const posts = new Set(postDirs.map((d) => d.replace(/^\/|\/$/g, "")));
  return paths.filter((p) => {
    const seg = p.split("/");
    if (!/\.(md|txt)$/.test(seg[seg.length - 1]) || seg.some((s) => s.startsWith("."))) return false;
    for (let i = 0; i < seg.length - 1; i++) if (SKIP_DIRS.has(seg[i]) || posts.has(seg.slice(0, i + 1).join("/"))) return false;
    return true;
  }).sort();
}
/** Dated claims on a page: "as of July 2026", "Last updated: October 2026", "(April 2026)", updated_at: 2026-07-23. */
export function stamps(text: string, now: Date): Stamp[] {
  const out: Stamp[] = [];
  const mon = MONTHS.join("|");
  const res = [
    new RegExp("(?:as of|updated:?)\\s+(?:in\\s+)?(" + mon + ")\\s+(\\d{4})", "gi"),
    new RegExp("\\((" + mon + ")\\s+(\\d{4})\\)", "gi"),
  ];
  text.split("\n").forEach((line, i) => {
    for (const re of res) for (const m of line.matchAll(re)) {
      const d = new Date(Date.UTC(Number(m[2]), MONTHS.indexOf(m[1].toLowerCase()) + 1, 0));
      out.push({ text: m[0], date: d.toISOString().slice(0, 10), ageDays: Math.floor((now.getTime() - d.getTime()) / 864e5), line: i + 1 });
    }
    const f = line.match(/^updated_at:\s*["']?(\d{4}-\d{2}-\d{2})/);
    if (f) out.push({ text: f[0], date: f[1], ageDays: Math.floor((now.getTime() - new Date(f[1]).getTime()) / 864e5), line: i + 1 });
  });
  return out;
}
export function retiredHits(text: string, retired: Retired[]): { name: string; now: string; line: number; text: string }[] {
  const hits: { name: string; now: string; line: number; text: string }[] = [];
  text.split("\n").forEach((line, i) => {
    for (const r of retired) {
      const esc = r.old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp("(^|[^A-Za-z0-9])" + esc + "($|[^A-Za-z0-9])").test(line)) hits.push({ name: r.old, now: r.now, line: i + 1, text: line.trim().slice(0, 160) });
    }
  });
  return hits;
}
export function parseFeed(xml: string): FeedItem[] {
  const strip = (s: string) => s.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
  const items: FeedItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const pick = (tag: string) => strip(m[1].match(new RegExp("<" + tag + ">([\\s\\S]*?)</" + tag + ">"))?.[1] ?? "");
    const d = new Date(pick("pubDate"));
    if (!isNaN(d.getTime())) items.push({ title: pick("title"), link: pick("link").split("?")[0], date: d.toISOString() });
  }
  return items;
}
export function links(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\]\(([^)\s]+)\)|href="([^"]+)"/g)) {
    const u = m[1] ?? m[2];
    if (u && !/^(mailto:|#|tel:|javascript:)/.test(u)) out.add(u);
  }
  return [...out];
}

function gitDate(file: string): string | null {
  const dir = file.slice(0, file.lastIndexOf("/"));
  const r = Bun.spawnSync(["git", "-C", dir, "log", "-1", "--format=%cI", "--", file]);
  const s = r.stdout.toString().trim();
  if (r.exitCode === 0 && s) return new Date(s).toISOString();
  return existsSync(file) ? statSync(file).mtime.toISOString() : null;
}
/** One copy of the site: paths are relative to the repo root. */
export type Tree = { from: string; commit: string | null; note: string; has(rel: string): boolean; read(rel: string): string; date(rel: string): string | null; pages(contentRel: string, postDirs: string[]): string[] };
const git = (repo: string, args: string[], ms = 30000) => {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { timeout: ms });
  return { ok: r.exitCode === 0, out: r.stdout.toString() };
};
function worktreeTree(repo: string): Tree {
  const isFile = (rel: string) => existsSync(join(repo, rel)) && statSync(join(repo, rel)).isFile();
  return {
    from: "working tree", commit: null, note: "",
    has: isFile,
    read: (rel) => readFileSync(join(repo, rel), "utf8"),
    date: (rel) => gitDate(join(repo, rel)),
    pages: (contentRel, postDirs) => discover(join(repo, contentRel), postDirs).map((f) => (contentRel ? contentRel + "/" + f : f)),
  };
}
function refTree(repo: string, ref: string, note: string): Tree {
  const all = new Set(git(repo, ["ls-tree", "-r", "--name-only", "-z", ref], 60000).out.split("\0").filter(Boolean));
  return {
    from: ref, commit: git(repo, ["rev-parse", "--short", ref]).out.trim() || null, note,
    has: (rel) => all.has(rel),
    read: (rel) => git(repo, ["show", ref + ":" + rel]).out,
    date: (rel) => { const s = git(repo, ["log", "-1", "--format=%cI", ref, "--", rel]).out.trim(); return s ? new Date(s).toISOString() : null; },
    pages: (contentRel, postDirs) => {
      const pre = contentRel ? contentRel + "/" : "";
      return discoverPaths([...all].filter((p) => p.startsWith(pre)).map((p) => p.slice(pre.length)), postDirs).map((f) => pre + f);
    },
  };
}
/** The deployed copy by default: the remote's default branch after a fetch; the last commit when there is no remote. */
export function siteTree(repo: string, o: { worktree?: boolean; ref?: string; fetch?: boolean } = {}): Tree {
  if (o.worktree || !git(repo, ["rev-parse", "--git-dir"]).ok) return worktreeTree(repo);
  if (o.ref) return refTree(repo, o.ref, "");
  if (!git(repo, ["remote"]).out.split("\n").includes("origin")) return refTree(repo, "HEAD", "no remote: the last commit is read");
  const fetched = o.fetch !== false && git(repo, ["fetch", "-q", "origin"], 45000).ok;
  const head = git(repo, ["rev-parse", "--abbrev-ref", "origin/HEAD"]).out.trim();
  const ref = [head, "origin/main", "origin/master"].find((r) => r && r !== "origin/HEAD" && git(repo, ["rev-parse", "--verify", "-q", r + "^{commit}"]).ok) ?? "HEAD";
  return refTree(repo, ref, fetched ? "" : (o.fetch === false ? "not fetched" : "fetch failed") + ": this is the remote as of the last fetch");
}
async function probe(url: string): Promise<number> {
  for (const method of ["HEAD", "GET"]) {
    try {
      const r = await fetch(url, { method, redirect: "follow", signal: AbortSignal.timeout(12000), headers: { "user-agent": "Mozilla/5.0 (link check)" } });
      if (r.status < 400 || method === "GET") return r.status;
    } catch { if (method === "GET") return 0; }
  }
  return 0;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => argv.includes(n);
  const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const json = flag("--json");
  const ROOT = getClaudeDir();
  const SURFACES = opt("--surfaces") ?? ROOT + "/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Brand/Surfaces.md";
  const now = new Date(opt("--now") ?? Date.now());
  const maxStamp = Number(opt("--max-stamp-days") ?? 60);
  const stop = (msg: string): never => {
    if (json) console.log(JSON.stringify({ ok: false, error: msg, file: SURFACES, guide: "skills/Brand/Setup.md" }));
    else console.error("Site pages config: " + msg + "\nSee skills/Brand/Setup.md.");
    process.exit(1);
  };
  if (!existsSync(SURFACES)) stop("missing config file " + SURFACES);
  const md = readFileSync(SURFACES, "utf8");
  const vars = parseVars(md);
  const { rows, problems } = parsePages(md);
  if (problems.length) stop(problems.join("; "));
  const cfgRepo = expand(vars.get("$BLOG_REPO") ?? "", vars);
  const content = expand(vars.get("$SITE_CONTENT") ?? "", vars);
  if (!cfgRepo || !existsSync(cfgRepo)) stop("$BLOG_REPO is not set or not on disk");
  if (!content || !existsSync(content)) stop("$SITE_CONTENT is not set or not on disk");
  if (content !== cfgRepo && !content.startsWith(cfgRepo + "/")) stop("$SITE_CONTENT must be $BLOG_REPO or a directory inside it");
  const repo = opt("--repo") ?? cfgRepo;
  if (!existsSync(repo)) stop("--repo " + repo + " is not on disk");
  const postDirs = (vars.get("$SITE_POST_DIRS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const retired = parseRetired(md);
  const contentRel = content === cfgRepo ? "" : content.slice(cfgRepo.length + 1);
  const tree = siteTree(repo, { worktree: flag("--worktree"), ref: opt("--ref"), fetch: !flag("--no-fetch") });

  const registered = new Set(rows.flatMap((r) => r.sources));
  const unregistered = tree.pages(contentRel, postDirs).filter((f) => !registered.has(f));
  const missing = rows.flatMap((r) => r.sources.filter((s) => !tree.has(s)).map((s) => r.page + " → " + s));

  let feed: FeedItem[] = [];
  let feedNote = "";
  if (!flag("--no-feed")) {
    try {
      const f = opt("--feed-file");
      const url = vars.get("$BLOG_FEED");
      const xml = f ? readFileSync(f, "utf8") : url ? await (await fetch(url, { signal: AbortSignal.timeout(20000) })).text() : "";
      feed = parseFeed(xml);
      if (!feed.length) feedNote = "feed returned no items";
    } catch (e) { feedNote = "feed unreadable: " + (e as Error).message; }
  }

  const only = opt("--page");
  const pages: Record<string, unknown>[] = [];
  for (const r of rows) {
    if (only && r.page !== only) continue;
    const files = r.sources.filter((s) => tree.has(s));
    const dates = files.map((s) => tree.date(s)).filter(Boolean) as string[];
    dates.sort();
    const lastChanged = dates.length ? dates[dates.length - 1] : null;
    const entry: Record<string, unknown> = { page: r.page, class: r.cls, sources: r.sources, updatedBy: r.updatedBy, lastChanged: lastChanged?.slice(0, 10) ?? null,
      ageDays: lastChanged ? Math.floor((now.getTime() - new Date(lastChanged).getTime()) / 864e5) : null };
    if (r.cls === "living" && lastChanged) {
      const text = files.filter((f) => /\.(md|txt)$/.test(f)).map((f) => tree.read(f)).join("\n");
      // A truth source is a file on this machine (absolute, or under the config root) or a file of the site itself.
      const truth = ticks(r.truth).map((t) => expand(t, vars)).map((t) => {
        const abs = t.startsWith("/") ? t : join(ROOT, t);
        if (existsSync(abs) && statSync(abs).isFile()) return { file: abs.replace(homedir(), "~"), changed: gitDate(abs) };
        return !t.startsWith("/") && tree.has(t) ? { file: t, changed: tree.date(t) } : null;
      });
      entry.truthNewer = truth.filter((t) => t && t.changed && t.changed > lastChanged).map((t) => ({ file: t!.file, changed: t!.changed!.slice(0, 10) }));
      const since = feed.filter((i) => i.date > lastChanged);
      entry.postsSince = since.length;
      entry.posts = since.slice(0, 40).map((i) => i.date.slice(0, 10) + " " + i.title + " " + i.link);
      entry.retired = retiredHits(text, retired);
      entry.staleStamps = stamps(text, now).filter((s) => s.ageDays > maxStamp);
      if (flag("--links")) {
        const base = (vars.get("$BLOG_URL") ?? "").replace(/\/$/, "");
        const urls = links(text).map((u) => (u.startsWith("/") ? base + u : u)).filter((u) => /^https?:\/\//.test(u));
        const bad: { url: string; status: number }[] = [];
        for (let i = 0; i < urls.length; i += 12) {
          const batch = urls.slice(i, i + 12);
          const st = await Promise.all(batch.map(probe));
          st.forEach((s, j) => { if (s === 0 || s >= 400) bad.push({ url: batch[j], status: s }); });
        }
        entry.linksChecked = urls.length;
        entry.badLinks = bad;
      }
    }
    pages.push(entry);
  }

  const report = { ok: true, file: SURFACES, generated: now.toISOString(), read: { from: tree.from, commit: tree.commit, note: tree.note }, feed: feedNote || feed.length + " items", unregistered, missing, pages };
  if (json) console.log(JSON.stringify(report, null, 1));
  else {
    console.log("Reading " + tree.from + (tree.commit ? " @ " + tree.commit : "") + (tree.note ? " (" + tree.note + ")" : ""));
    console.log("Site pages: " + rows.length + " registered · " + unregistered.length + " unregistered · " + missing.length + " missing sources · feed " + report.feed);
    for (const u of unregistered) console.log("  UNREGISTERED " + u);
    for (const m of missing) console.log("  MISSING " + m);
    for (const p of pages as any[]) {
      if (p.class !== "living") { console.log(p.page + " [" + p.class + "] last changed " + p.lastChanged + " · " + p.updatedBy); continue; }
      console.log(p.page + " [living] last changed " + p.lastChanged + " (" + p.ageDays + "d) · posts since " + p.postsSince + " · sources newer " + p.truthNewer.length + " · retired names " + p.retired.length + " · stale stamps " + p.staleStamps.length + (p.badLinks ? " · bad links " + p.badLinks.length + "/" + p.linksChecked : ""));
      for (const t of p.truthNewer) console.log("    source moved " + t.changed + " " + t.file);
      for (const h of p.retired) console.log("    retired name " + h.name + " → " + h.now + " (line " + h.line + "): " + h.text);
      for (const s of p.staleStamps) console.log('    stamp "' + s.text + '" is ' + s.ageDays + "d old (line " + s.line + ")");
      for (const b of p.badLinks ?? []) console.log("    link " + b.status + " " + b.url);
    }
  }
  process.exit(flag("--strict") && (unregistered.length || missing.length) ? 3 : 0);
}
