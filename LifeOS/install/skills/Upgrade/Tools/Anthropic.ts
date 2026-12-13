#!/usr/bin/env bun

/**
 * Check Anthropic Changes - Comprehensive Update Monitoring
 *
 * Monitors 30+ official Anthropic sources for updates and provides
 * AI-powered recommendations for improving LifeOS infrastructure.
 *
 * Usage:
 *   /check-anthropic-changes              # Check last 7 days
 *   /check-anthropic-changes 14           # Check last 14 days
 *   /check-anthropic-changes --force      # Force check all (ignore state)
 *
 * Sources Monitored:
 *   - 4 blogs/news sites
 *   - 9 GitHub repositories (commits + releases)
 *   - 4 changelog pages
 *   - 6 documentation sites
 *   - 1 community channel (manual reference)
 *
 * Output:
 *   - Prioritized report (HIGH/MEDIUM/LOW)
 *   - Actionable recommendations
 *   - Links to all changes
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { getClaudeDir, lifeosPath, loadSecrets } from '../../../LIFEOS/TOOLS/Paths';

/**
 * A GitHub source names its repo either as one "owner/name" slug in `repo` (a github.com/ prefix is allowed) or,
 * for older entries, as separate `owner` and `repo` (bare name) fields.
 * Returns the API slug and the bare name.
 */
export function repoSlug(source: { owner?: string; repo?: string }): { slug: string; name: string } {
  const repo = (source.repo ?? '').replace(/^(?:https?:\/\/)?github\.com\//, '').replace(/\.git$/, '');
  if (repo.includes('/')) return { slug: repo, name: repo.split('/').pop()! };
  return { slug: source.owner ? `${source.owner}/${repo}` : repo, name: repo };
}

/**
 * Seen-state key for one repo's commits or releases. It is keyed on the full owner/name slug, so a fork and its
 * upstream with the same bare name keep separate markers. `legacy` is the old bare-name key, read only when the
 * slug key is absent, so an existing install carries its last-seen marker over instead of re-reporting the window.
 */
export function repoStateKey(source: { owner?: string; repo?: string }, kind: 'commits' | 'releases'): { key: string; legacy: string } {
  const { slug, name } = repoSlug(source);
  return { key: `github_${slug}_${kind}`, legacy: `github_${name}_${kind}` };
}

// Types
interface Source {
  name: string;
  url?: string;
  owner?: string;
  repo?: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  type: string;
  check_commits?: boolean;
  check_releases?: boolean;
  check_issues?: boolean;
  note?: string;
  site?: string;          // human-facing page (feeds): shown instead of raw feed url
  link_pattern?: string;  // indexes: regex matching post URLs on the index page
  max_links?: number;     // indexes and feeds: how many links or items one fetch may yield (default 25 for an index, 10 for a feed)
}

interface Sources {
  blogs: Source[];
  github_repos: Source[];
  changelogs: Source[];
  documentation: Source[];
  community: Source[];
  feeds?: Source[];       // RSS/Atom — structured per-post extraction
  indexes?: Source[];     // feedless HTML — index link-diff
}

interface Update {
  source: string;
  category: string;
  type: 'commit' | 'release' | 'blog' | 'changelog' | 'docs' | 'community' | 'feed' | 'index';
  title: string;
  url: string;
  date: string;
  summary?: string;
  hash?: string;
  sha?: string;
  version?: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  recommendation?: string;
  rebaseline?: boolean; // a hash-scheme re-baseline, not new content (#2841): always LOW
}

interface State {
  last_check_timestamp: string;
  sources: Record<string, {
    last_hash?: string;
    last_title?: string;
    last_sha?: string;
    last_version?: string;
    last_link?: string;
    seen_links?: string[];
    last_checked: string;
  }>;
}

// Config
const SKILL_DIR = join(getClaudeDir(), 'skills', 'Upgrade');
// Monitoring state is install data, so it lives in the USER extension, never in the skill.
const STATE_DIR = lifeosPath('USER', 'CUSTOMIZATIONS', 'SKILLS', 'Upgrade', 'State');
const STATE_FILE = join(STATE_DIR, 'last-check.json');
const SOURCES_FILE = join(SKILL_DIR, 'sources.json');

// Parse args
// public issue #2290, @gjaworski86: --help, typos and unknown flags used to run a full scan and
// move last-check.json forward; a non-numeric day count made new Date(NaN).toISOString() throw.
export const USAGE = `Usage: bun Tools/Anthropic.ts [days] [--force]
       bun Tools/Anthropic.ts --help

  days     Look-back window in days, a positive integer (default 30)
  --force  Re-report items even when unchanged since the last check
  --help   Print this usage and exit (no fetch, no state saved)`;

export type ParsedArgs =
  | { days: number; force: boolean }
  | { help: true }
  | { error: string };

/** Pure argv parser: accepts one positive integer day count, --force, and --help/-h; nothing else. */
export function parseArgs(argv: string[]): ParsedArgs {
  let days = 30; // Default to 30 days for comprehensive review
  let force = false;
  let daysSeen = false;
  for (const a of argv) {
    if (a === '--help' || a === '-h') return { help: true };
  }
  for (const a of argv) {
    if (a === '--force') { force = true; continue; }
    if (a.startsWith('-')) return { error: `Unknown option: ${a}` };
    if (!/^[0-9]+$/.test(a) || Number(a) < 1 || !Number.isSafeInteger(Number(a))) {
      return { error: `Days must be a positive integer, got: ${a}` };
    }
    if (daysSeen) return { error: `Only one day count is accepted, got: ${a}` };
    daysSeen = true;
    days = Number(a);
  }
  return { days, force };
}

const parsedArgs = parseArgs(process.argv.slice(2));
// Help and error exits happen in main(), before any fetch or saveState; these are placeholders then.
const DAYS = 'days' in parsedArgs ? parsedArgs.days : 30;
const FORCE = 'force' in parsedArgs ? parsedArgs.force : false;
const LOG_DIR = lifeosPath('MEMORY', 'STATE', 'Upgrade');
const LOG_FILE = join(LOG_DIR, 'run-history.jsonl');

// Change detection for blog, changelog and docs sources (public issue #2841, @gjaworski86). The old md5 of the
// first 3-5 KB of raw HTML reported an update on every run when that prefix held a build id, and never saw an edit
// past the prefix. The hash now covers the readable text: for HTML the text of <main> (else <body>) with scripts,
// styles, comments and tags removed; for anything else (raw Markdown) the whole body; whitespace collapsed. The
// "v2:" prefix lets a hash stored by the old scheme be recognised and re-baselined once at LOW.
export const HASH_PREFIX = 'v2:';

function innerOf(html: string, tag: string): string | null {
  const m = html.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)</${tag}>`, 'i'));
  return m ? m[1] : null;
}

export function pageText(body: string): string {
  if (!/<(?:!doctype\s+html|html|head|body)\b/i.test(body)) return body.replace(/\s+/g, ' ').trim();
  const region = innerOf(body, 'main') ?? innerOf(body, 'body') ?? body;
  return region
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function checkChange(body: string, lastHash: string | undefined): { hash: string; changed: boolean; rebaselined: boolean } {
  const hash = HASH_PREFIX + createHash('sha256').update(pageText(body)).digest('hex');
  return { hash, changed: hash !== lastHash, rebaselined: !!lastHash && !lastHash.startsWith(HASH_PREFIX) };
}

/** The one-time LOW entry that records a new-scheme hash over an old one without claiming new content (#2841). */
function rebaselineUpdate(source: Source, category: string, type: Update['type'], hash: string): Update {
  return {
    source: source.name, category, type,
    title: `${source.name}: change detection re-baselined`,
    url: source.url!, date: new Date().toISOString().split('T')[0], hash, priority: 'LOW', rebaseline: true,
    summary: 'Change detection now hashes the page text; this run only records the new baseline.',
  };
}

const CONFIG_ROOT = getClaudeDir();
const USER_SOURCES_FILE = lifeosPath('USER', 'CUSTOMIZATIONS', 'SKILLS', 'Upgrade', 'user-sources.json');

/**
 * Appends the install's own GitHub repos (`github_repos` in USER user-sources.json) to the shipped list.
 * `userText` null means the file is absent: no user repos, which is the generic default. A file that
 * exists but does not parse, whose top level is not a JSON object, or whose `github_repos` is not an
 * array of objects naming a repo, throws
 * with the file and key named, so a typo never silently drops a watched repo.
 */
export function mergeUserRepos(base: Sources, userText: string | null, userPath: string): Sources {
  if (userText === null) return base;
  let parsed: unknown;
  try {
    parsed = JSON.parse(userText);
  } catch (error) {
    throw new Error(`${userPath}: not valid JSON (${(error as Error).message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${userPath}: top level must be a JSON object (got ${parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : typeof parsed})`);
  }
  const repos = (parsed as { github_repos?: unknown }).github_repos;
  if (repos === undefined) return base;
  if (!Array.isArray(repos) || !repos.every((r) => r && typeof r === 'object' && typeof (r as Source).repo === 'string')) {
    throw new Error(`${userPath}: key "github_repos" must be an array of objects with a "repo" string`);
  }
  return { ...base, github_repos: [...base.github_repos, ...(repos as Source[])] };
}

function loadSources(): Sources {
  let base: Sources;
  try {
    base = JSON.parse(readFileSync(SOURCES_FILE, 'utf-8'));
  } catch (error) {
    console.error('❌ Failed to load sources.json:', error);
    process.exit(1);
  }
  try {
    const userText = existsSync(USER_SOURCES_FILE) ? readFileSync(USER_SOURCES_FILE, 'utf-8') : null;
    return mergeUserRepos(base, userText, USER_SOURCES_FILE);
  } catch (error) {
    console.error('❌ Failed to load user GitHub repos:', (error as Error).message);
    process.exit(1);
  }
}

function loadState(): State {
  if (!existsSync(STATE_FILE)) {
    return {
      last_check_timestamp: new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000).toISOString(),
      sources: {}
    };
  }

  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  } catch (error) {
    console.warn('⚠️ Failed to load state, starting fresh:', error);
    return {
      last_check_timestamp: new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000).toISOString(),
      sources: {}
    };
  }
}

function saveState(state: State): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

function logRun(updatesFound: number, high: number, medium: number, low: number): void {
  try {
    const { mkdirSync, appendFileSync, existsSync } = require('fs');

    if (!existsSync(LOG_DIR)) {
      mkdirSync(LOG_DIR, { recursive: true });
    }

    const logEntry = {
      timestamp: new Date().toISOString(),
      days_checked: DAYS,
      forced: FORCE,
      updates_found: updatesFound,
      high_priority: high,
      medium_priority: medium,
      low_priority: low
    };

    appendFileSync(LOG_FILE, JSON.stringify(logEntry) + '\n', 'utf-8');
  } catch (error) {
    console.warn('⚠️ Failed to log run:', error);
  }
}

function getLastRunInfo(): { days_ago: number, last_timestamp: string } | null {
  try {
    if (!existsSync(LOG_FILE)) return null;

    const logs = readFileSync(LOG_FILE, 'utf-8').trim().split('\n');
    if (logs.length === 0) return null;

    const lastLog = JSON.parse(logs[logs.length - 1]);
    const lastTime = new Date(lastLog.timestamp);
    const now = new Date();
    const daysAgo = Math.floor((now.getTime() - lastTime.getTime()) / (1000 * 60 * 60 * 24));

    return {
      days_ago: daysAgo,
      last_timestamp: lastLog.timestamp
    };
  } catch (error) {
    return null;
  }
}

// Fetching functions
const warnFetchFailure = (message: string, error: unknown): void => {
  console.warn(`⚠️ ${message}: ${error instanceof Error ? error.message : String(error)}`);
};
type FetchFailure = typeof warnFetchFailure;

async function fetchChecked(url: string, headers?: HeadersInit): Promise<Response> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function fetchBlog(source: Source, state: State, onFailure: FetchFailure): Promise<Update[]> {
  try {
    const response = await fetchChecked(source.url!);

    const html = await response.text();
    const stateKey = `blog_${source.name.toLowerCase().replace(/\s+/g, '_')}`;
    const { hash: contentHash, changed, rebaselined } = checkChange(html, state.sources[stateKey]?.last_hash);

    if (!FORCE && !changed) {
      return []; // No changes
    }
    if (!FORCE && rebaselined) return [rebaselineUpdate(source, 'blog', 'blog', contentHash)];

    // Extract title from HTML (basic parsing)
    const titleMatch = html.match(/<h1[^>]*>(.*?)<\/h1>/i) || html.match(/<title>(.*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : 'Latest update';

    return [{
      source: source.name,
      category: 'blog',
      type: 'blog',
      title: `${source.name}: ${title}`,
      url: source.url!,
      date: new Date().toISOString().split('T')[0],
      hash: contentHash,
      priority: source.priority,
      summary: `New content detected on ${source.name}`
    }];

  } catch (error) {
    onFailure(`Error fetching blog ${source.name}`, error);
    return [];
  }
}

const PER_PAGE = 100; // GitHub's maximum
const MAX_PAGES = 5;

/**
 * Collect items page by page until `stop` matches one (that item is included),
 * a page comes back short or empty, or the page cap is hit. A single page of 100
 * dropped everything older when more than 100 new items landed between checks.
 * From a community issue on the public LifeOS repo; the reference is in the
 * USER extension's History.md.
 */
export async function pageUntil<T>(
  fetchPage: (page: number) => Promise<T[] | null>,
  stop: (item: T) => boolean,
  maxPages = MAX_PAGES,
  pageSize = PER_PAGE,
): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await fetchPage(page);
    // A failed page mid-walk returns nothing, so the caller's last-seen marker does not
    // advance past the gap and the next run retries it.
    if (items === null) return [];
    if (items.length === 0) break;
    for (const item of items) {
      out.push(item);
      if (stop(item)) return out;
    }
    if (items.length < pageSize) break;
  }
  return out;
}

export async function fetchGitHubRepo(source: Source, state: State, onFailure: FetchFailure = warnFetchFailure): Promise<Update[]> {
  const updates: Update[] = [];
  const token = process.env.GITHUB_TOKEN || '';
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'LifeOS-Anthropic-Monitor'
  };
  if (token) headers['Authorization'] = `token ${token}`;
  const fetchPage = async (url: string, kind: 'commits' | 'releases', page: number): Promise<any[] | null> => {
    try {
      const response = await fetchChecked(url, headers);
      return await response.json() as any[];
    } catch (error) {
      onFailure(`Error fetching GitHub ${kind} for ${source.name} (page ${page})`, error);
      return null;
    }
  };

  try {
    // Check commits
    if (source.check_commits) {
      const since = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000).toISOString();
      // Pages of 100 (GitHub's max) until the last-seen SHA; `since` bounds the
      // window and MAX_PAGES caps a runaway. A fixed 10/5 dropped anything older.
      // From a community issue on the public LifeOS repo (USER History.md).
      const { key: stateKey, legacy } = repoStateKey(source, 'commits');
      const lastSha = (state.sources[stateKey] ?? state.sources[legacy])?.last_sha;
      const commits = await pageUntil<any>(page => {
        const url = `https://api.github.com/repos/${repoSlug(source).slug}/commits?since=${since}&per_page=${PER_PAGE}&page=${page}`;
        return fetchPage(url, 'commits', page);
      }, commit => commit.sha === lastSha, FORCE ? 1 : MAX_PAGES);
      for (const commit of commits) {
        if (FORCE || commit.sha !== lastSha) {
          updates.push({
            source: source.name,
            category: 'github',
            type: 'commit',
            title: commit.commit.message.split('\n')[0],
            url: commit.html_url,
            date: commit.commit.author.date.split('T')[0],
            sha: commit.sha,
            priority: source.priority,
            summary: `Commit by ${commit.commit.author.name}`
          });
        }
        if (commit.sha === lastSha) break;
      }
      if (commits.length > 0) {
        state.sources[stateKey] = {
          last_sha: commits[0].sha,
          last_title: commits[0].commit.message.split('\n')[0],
          last_checked: new Date().toISOString()
        };
      }
    }

    // Check releases
    if (source.check_releases) {
      // Pages of 100 (GitHub's max) until the last-seen tag; a first run stops
      // at the DAYS window. MAX_PAGES caps a runaway. A fixed 10/5 dropped
      // anything older.
      // From a community issue on the public LifeOS repo (USER History.md).
      const { key: stateKey, legacy } = repoStateKey(source, 'releases');
      const lastVersion = (state.sources[stateKey] ?? state.sources[legacy])?.last_version;
      // The releases API takes no `since`, so a first run (no last_version)
      // stops at the DAYS window instead of reporting every release.
      const windowStart = Date.now() - DAYS * 24 * 60 * 60 * 1000;
      const releases = await pageUntil<any>(page => {
        const url = `https://api.github.com/repos/${repoSlug(source).slug}/releases?per_page=${PER_PAGE}&page=${page}`;
        return fetchPage(url, 'releases', page);
      }, release => release.tag_name === lastVersion ||
        (!FORCE && !lastVersion && Date.parse(release.published_at) < windowStart),
      FORCE ? 1 : MAX_PAGES);
      for (const release of releases) {
        if (!FORCE && !lastVersion && Date.parse(release.published_at) < windowStart) break;
        if (FORCE || release.tag_name !== lastVersion) {
          updates.push({
            source: source.name,
            category: 'github',
            type: 'release',
            title: `${release.tag_name}: ${release.name || 'New Release'}`,
            url: release.html_url,
            date: release.published_at.split('T')[0],
            version: release.tag_name,
            priority: source.priority,
            summary: release.body ? release.body.substring(0, 200) + '...' : 'See release notes'
          });
        }
        if (release.tag_name === lastVersion) break;
      }
      if (releases.length > 0) {
        state.sources[stateKey] = {
          last_version: releases[0].tag_name,
          last_title: `${releases[0].tag_name}: ${releases[0].name || 'New Release'}`,
          last_checked: new Date().toISOString()
        };
      }
    }

  } catch (error) {
    onFailure(`Error fetching GitHub repo ${source.name}`, error);
  }

  return updates;
}

async function fetchChangelog(source: Source, state: State, onFailure: FetchFailure): Promise<Update[]> {
  try {
    const response = await fetchChecked(source.url!);

    const content = await response.text();
    const stateKey = `changelog_${source.name.toLowerCase().replace(/\s+/g, '_')}`;
    const { hash: contentHash, changed, rebaselined } = checkChange(content, state.sources[stateKey]?.last_hash);

    if (!FORCE && !changed) {
      return []; // No changes
    }
    if (!FORCE && rebaselined) return [rebaselineUpdate(source, 'changelog', 'changelog', contentHash)];

    // Extract first version/section
    const versionMatch = content.match(/##?\s*(v?[\d.]+|[\w\s]+)\s*\n/i);
    const title = versionMatch ? versionMatch[1] : 'Latest update';

    return [{
      source: source.name,
      category: 'changelog',
      type: 'changelog',
      title: `${source.name}: ${title}`,
      url: source.url!,
      date: new Date().toISOString().split('T')[0],
      hash: contentHash,
      priority: source.priority,
      summary: 'Changelog updated with new entries'
    }];

  } catch (error) {
    onFailure(`Error fetching changelog ${source.name}`, error);
    return [];
  }
}

async function fetchDocs(source: Source, state: State, onFailure: FetchFailure): Promise<Update[]> {
  try {
    const response = await fetchChecked(source.url!);

    const html = await response.text();
    const stateKey = `docs_${source.name.toLowerCase().replace(/\s+/g, '_')}`;
    const { hash: contentHash, changed, rebaselined } = checkChange(html, state.sources[stateKey]?.last_hash);

    if (!FORCE && !changed) {
      return []; // No changes
    }
    if (!FORCE && rebaselined) return [rebaselineUpdate(source, 'documentation', 'docs', contentHash)];

    return [{
      source: source.name,
      category: 'documentation',
      type: 'docs',
      title: `${source.name}: Documentation updated`,
      url: source.url!,
      date: new Date().toISOString().split('T')[0],
      hash: contentHash,
      priority: source.priority,
      summary: 'Documentation page has been updated'
    }];

  } catch (error) {
    onFailure(`Error fetching docs ${source.name}`, error);
    return [];
  }
}

// RSS/Atom + HTML-index parsing — structured per-post extraction (replaces homepage hashing)
function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/gi, "'")
    .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

export function parseFeed(xml: string, max = 10): { title: string; link: string; date: string }[] {
  const items: { title: string; link: string; date: string }[] = [];
  const isAtom = /<entry[\s>]/.test(xml) && !/<item[\s>]/.test(xml);
  const blocks = isAtom
    ? xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || []
    : xml.match(/<item[\s>][\s\S]*?<\/item>/g) || [];
  for (const b of blocks.slice(0, max)) {
    const title = decodeXml((b.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [, ''])[1]);
    let link = '';
    if (isAtom) {
      const alt = b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/)
               || b.match(/<link[^>]*href=["']([^"']+)["']/);
      link = alt ? alt[1] : '';
    } else {
      link = decodeXml((b.match(/<link[^>]*>([\s\S]*?)<\/link>/) || [, ''])[1]);
    }
    const rawDate = ((b.match(/<(?:pubDate|published|updated|dc:date)[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated|dc:date)>/) || [, ''])[1]).trim();
    let date = '';
    if (rawDate) { const d = new Date(rawDate); if (!isNaN(d.getTime())) date = d.toISOString().split('T')[0]; }
    if (title && link) items.push({ title, link, date });
  }
  return items;
}

export async function fetchFeed(source: Source, state: State, onFailure: FetchFailure = warnFetchFailure): Promise<Update[]> {
  try {
    const response = await fetchChecked(source.url!, { 'User-Agent': 'LifeOS-Upgrade-Monitor' });
    // The cap is the source's: a feed that posts more than 10 items between runs would otherwise drop the oldest unseen ones.
    const items = parseFeed(await response.text(), source.max_links ?? 10);
    if (items.length === 0) return [];

    const stateKey = `feed_${source.name.toLowerCase().replace(/\s+/g, '_')}`;
    const lastLink = state.sources[stateKey]?.last_link;
    const isFirstRun = !lastLink;
    const updates: Update[] = [];

    for (const it of items) {
      if (!FORCE && !isFirstRun && it.link === lastLink) break;
      updates.push({
        source: source.name,
        category: 'feed',
        type: 'feed',
        title: `${source.name}: ${it.title}`,
        url: it.link,
        date: it.date || new Date().toISOString().split('T')[0],
        priority: source.priority,
        summary: it.title
      });
      if (isFirstRun && updates.length >= 5) break; // seed: surface recent backlog, not the whole feed
    }

    // Self-persist: advance the cursor to the newest item (save loop preserves feed_* keys via spread)
    state.sources[stateKey] = {
      last_link: items[0].link,
      last_title: items[0].title,
      last_checked: new Date().toISOString()
    };
    return updates;
  } catch (error) {
    onFailure(`Error fetching feed ${source.name}`, error);
    return [];
  }
}

/**
 * The links on an index page that match `linkPattern`, canonical url -> link text, at most `max`.
 * Reads HTML anchors and markdown links, so an llms.txt docs index works the same as a blog index page.
 */
export function extractIndexLinks(body: string, linkPattern: string, baseUrl: string, max = 25): Map<string, string> {
  const pattern = new RegExp(linkPattern, 'i');
  const self = baseUrl.replace(/\/$/, '');
  const found = new Map<string, string>();
  const hits: Array<[string, string]> = [];
  for (const m of body.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) hits.push([m[1], m[2]]);
  for (const m of body.matchAll(/\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g)) hits.push([m[2], m[1]]);
  for (const [raw, text] of hits) {
    let href = raw;
    if (href.startsWith('/')) { try { href = new URL(href, baseUrl).toString(); } catch { continue; } }
    href = href.split('#')[0].split('?')[0].replace(/\/$/, '');
    if (!pattern.test(href) || href === self) continue;
    if (!found.has(href)) found.set(href, text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (found.size >= max) break;
  }
  return found;
}

async function fetchIndex(source: Source, state: State, onFailure: FetchFailure): Promise<Update[]> {
  try {
    const response = await fetchChecked(source.url!, { 'User-Agent': 'LifeOS-Upgrade-Monitor' });
    const html = await response.text();
    const maxLinks = source.max_links ?? 25;
    const found = extractIndexLinks(html, source.link_pattern || '$^', source.url!, maxLinks);
    if (found.size === 0) return [];

    const stateKey = `index_${source.name.toLowerCase().replace(/\s+/g, '_')}`;
    const seen = new Set(state.sources[stateKey]?.seen_links || []);
    const isFirstRun = seen.size === 0;
    const updates: Update[] = [];

    for (const [url, text] of found) {
      if (!FORCE && seen.has(url)) continue;
      updates.push({
        source: source.name,
        category: 'index',
        type: 'index',
        title: `${source.name}: ${text || url.split('/').pop()}`,
        url,
        date: new Date().toISOString().split('T')[0],
        priority: source.priority,
        summary: text || 'New post'
      });
      if (isFirstRun && updates.length >= 8) break; // seed: surface recent backlog, not everything
    }

    // Self-persist the full seen-set (every link found this run + prior), capped
    const newSeen = [...new Set([...found.keys(), ...seen])].slice(0, Math.max(80, maxLinks * 2));
    state.sources[stateKey] = { seen_links: newSeen, last_checked: new Date().toISOString() };
    return updates;
  } catch (error) {
    onFailure(`Error fetching index ${source.name}`, error);
    return [];
  }
}

/**
 * The install's MCP servers, read from `<configRoot>/.mcp.json` (`mcpServers` keys) so the report names
 * this install's stack, never an assumed one. Absent or unreadable config yields a generic phrase.
 */
function mcpRoster(): string {
  try {
    const file = join(CONFIG_ROOT, '.mcp.json');
    if (!existsSync(file)) return 'its configured MCP servers';
    const names = Object.keys(JSON.parse(readFileSync(file, 'utf-8'))?.mcpServers ?? {});
    return names.length ? `MCP servers (${names.join(', ')})` : 'its configured MCP servers';
  } catch {
    return 'its configured MCP servers';
  }
}

// Recommendation engine - LifeOS ecosystem focused
function generateRecommendation(update: Update): string {
  const { source, type, title, category } = update;
  const titleLower = title.toLowerCase();

  // SKILLS - Critical for LifeOS's skill system
  if (titleLower.includes('skill') || titleLower.includes('skills')) {
    return `**LifeOS Impact:** CRITICAL for skills ecosystem\n` +
      `**Why:** LifeOS's entire infrastructure is built on skills - any changes to skill patterns, specifications, or examples directly affect how we build and organize LifeOS's capabilities.\n` +
      `**Action:** Review immediately and update LifeOS's skill templates/patterns if new conventions emerge. Check if new skill categories or capabilities can be adopted.`;
  }

  // MCP - Core infrastructure
  if (titleLower.includes('mcp') || source.toLowerCase().includes('mcp')) {
    return `**LifeOS Impact:** HIGH - MCP infrastructure enhancement\n` +
      `**Why:** LifeOS uses ${mcpRoster()}. Changes to MCP spec/docs affect those integrations.\n` +
      `**Action:** Assess compatibility with existing MCP servers in .mcp.json. Look for new MCP capabilities to expand LifeOS's tooling.`;
  }

  // Commands/Slash Commands
  if (titleLower.includes('command') || titleLower.includes('slash command')) {
    return `**LifeOS Impact:** HIGH - Command system update\n` +
      `**Why:** LifeOS uses slash commands extensively (~/.claude/commands/). Changes affect our command architecture and user workflows.\n` +
      `**Action:** Review for new command patterns or capabilities. Update LifeOS's command templates if conventions change.`;
  }

  // Agents/Hooks
  if (titleLower.includes('agent') || titleLower.includes('hook')) {
    return `**LifeOS Impact:** HIGH - Agent/Hook system change\n` +
      `**Why:** LifeOS uses agents (researcher, engineer, architect, etc.) and hooks (load-context, stop-hook) as core infrastructure components.\n` +
      `**Action:** Check if this affects LifeOS's agent definitions or hook configurations. Test existing agent workflows.`;
  }

  // Claude Code releases
  if (type === 'release' && source.includes('claude-code')) {
    return `**LifeOS Impact:** CRITICAL - Core platform update\n` +
      `**Why:** LifeOS runs on Claude Code - releases may include new features, breaking changes, or performance improvements.\n` +
      `**Action:** Review changelog carefully. Test LifeOS's critical workflows. Update skills/commands if APIs changed.`;
  }

  // MCP releases
  if (type === 'release' && source.includes('MCP')) {
    return `**LifeOS Impact:** HIGH - MCP protocol update\n` +
      `**Why:** MCP protocol changes may require updates to server implementations or client integrations.\n` +
      `**Action:** Check MCP server compatibility. Look for new transports, authentication methods, or capabilities to adopt.`;
  }

  // Plugin/Marketplace
  if (titleLower.includes('plugin') || titleLower.includes('marketplace')) {
    return `**LifeOS Impact:** MEDIUM - Ecosystem expansion\n` +
      `**Why:** Plugin/marketplace features could provide new capabilities to integrate into LifeOS's toolkit.\n` +
      `**Action:** Explore available plugins. Assess if any solve current LifeOS limitations or add valuable features.`;
  }

  // Cookbooks/Quickstarts/Courses - Implementation patterns
  if (source.includes('cookbook') || source.includes('quickstart') || source.includes('courses')) {
    return `**LifeOS Impact:** MEDIUM - Implementation patterns\n` +
      `**Why:** Cookbooks/examples show best practices and patterns we can adopt in LifeOS's codebase.\n` +
      `**Action:** Review for reusable patterns, especially around skills, agents, or Claude Code features. Extract learnings for LifeOS.`;
  }

  // GitHub commits
  if (category === 'github' && type === 'commit') {
    return `**LifeOS Impact:** LOW-MEDIUM - Code pattern review\n` +
      `**Why:** Commits may reveal implementation details, bug fixes, or patterns useful for LifeOS development.\n` +
      `**Action:** Skim commit for code patterns. Low priority unless it touches skills/MCP/commands directly.`;
  }

  // Documentation
  if (titleLower.includes('doc') || type === 'docs') {
    return `**LifeOS Impact:** MEDIUM - Capability discovery\n` +
      `**Why:** Doc updates often reveal new features or best practices not yet in LifeOS.\n` +
      `**Action:** Review for new Claude Code features, API capabilities, or configuration options to leverage.`;
  }

  // SDK releases
  if (source.includes('sdk')) {
    return `**LifeOS Impact:** LOW - SDK update\n` +
      `**Why:** SDK updates are less relevant since LifeOS uses Claude Code CLI, not raw API SDKs.\n` +
      `**Action:** Note for reference. Only investigate if mentions features relevant to LifeOS's agent implementations.`;
  }

  // Blog posts
  if (type === 'blog') {
    return `**LifeOS Impact:** LOW-MEDIUM - Awareness\n` +
      `**Why:** Blogs announce new features and directions that may eventually affect LifeOS.\n` +
      `**Action:** Skim for strategic announcements about Claude Code, Skills, or MCP. Track for future planning.`;
  }

  // Generic
  return `**LifeOS Impact:** LOW - General awareness\n` +
    `**Why:** May have indirect relevance to LifeOS ecosystem.\n` +
    `**Action:** Review if time permits. Low impact on LifeOS's core functionality.`;
}

function assessRelevance(update: Update): 'HIGH' | 'MEDIUM' | 'LOW' {
  if (update.rebaseline) return 'LOW'; // #2841: a re-baseline is bookkeeping, never news
  const titleLower = update.title.toLowerCase();

  // HIGH relevance keywords
  const highKeywords = ['skill', 'mcp', 'command', 'agent', 'hook', 'breaking', 'claude code'];
  if (highKeywords.some(k => titleLower.includes(k))) {
    return 'HIGH';
  }

  // Upgrade priority for key repos
  if (update.source.includes('claude-code') || update.source.includes('MCP')) {
    if (update.type === 'release') return 'HIGH';
    if (update.priority === 'HIGH') return 'HIGH';
    return 'MEDIUM';
  }

  // LOW relevance keywords
  const lowKeywords = ['typo', 'fix typo', 'readme', 'test', 'minor'];
  if (lowKeywords.some(k => titleLower.includes(k))) {
    return 'LOW';
  }

  // Default to source priority
  return update.priority;
}

// Generate narrative analysis focused on LifeOS ecosystem
function generateNarrative(updates: Update[]): string {
  const high = updates.filter(u => u.priority === 'HIGH');
  const medium = updates.filter(u => u.priority === 'MEDIUM');
  const low = updates.filter(u => u.priority === 'LOW');

  // Categorize by theme
  const skillUpdates = updates.filter(u => u.title.toLowerCase().includes('skill') || u.source.toLowerCase().includes('skill'));
  const mcpUpdates = updates.filter(u => u.title.toLowerCase().includes('mcp') || u.source.toLowerCase().includes('mcp'));
  const codeUpdates = updates.filter(u => u.source.includes('claude-code'));
  const cookbookUpdates = updates.filter(u => u.source.includes('cookbook'));
  const docUpdates = updates.filter(u => u.type === 'docs');
  const releases = updates.filter(u => u.type === 'release');

  let narrative = `## 📖 Executive Summary: What This Means for LifeOS\n\n`;

  // Overall activity
  narrative += `Found **${updates.length} updates** across the Anthropic ecosystem in the monitored period. `;

  if (high.length > 0) {
    narrative += `**${high.length} are HIGH priority** for LifeOS's infrastructure, `;
  }
  if (medium.length > 0) {
    narrative += `${medium.length} are MEDIUM priority, `;
  }
  if (low.length > 0) {
    narrative += `and ${low.length} are LOW priority.\n\n`;
  }

  // Key themes
  const themes: string[] = [];

  if (skillUpdates.length > 0) {
    themes.push(`**Skills Ecosystem** (${skillUpdates.length} updates)`);
  }
  if (mcpUpdates.length > 0) {
    themes.push(`**MCP Infrastructure** (${mcpUpdates.length} updates)`);
  }
  if (codeUpdates.length > 0) {
    themes.push(`**Claude Code Platform** (${codeUpdates.length} updates)`);
  }
  if (cookbookUpdates.length > 0) {
    themes.push(`**Implementation Examples** (${cookbookUpdates.length} updates)`);
  }
  if (docUpdates.length > 0) {
    themes.push(`**Documentation** (${docUpdates.length} updates)`);
  }

  if (themes.length > 0) {
    narrative += `### 🎯 Key Activity Areas\n\n`;
    themes.forEach(theme => narrative += `- ${theme}\n`);
    narrative += `\n`;
  }

  // Detailed analysis
  narrative += `### 💡 What's Happening\n\n`;

  // Skills analysis (most critical)
  if (skillUpdates.length > 0) {
    const highSkills = skillUpdates.filter(u => u.priority === 'HIGH').length;
    if (highSkills > 0) {
      narrative += `**🔥 CRITICAL: Skills System Activity**\n`;
      narrative += `There are **${highSkills} HIGH-priority skill updates** - this is BIG because LifeOS's entire architecture is built on the skills system. `;
      narrative += `Any changes to skill patterns, specifications, or conventions could require updates to LifeOS's ${countSkills()} existing skills. `;

      const skillsRepo = skillUpdates.some(u => u.source === 'skills');
      if (skillsRepo) {
        narrative += `The official skills repository has new activity, suggesting Anthropic is actively developing the skills ecosystem. `;
      }

      const skillDocs = skillUpdates.some(u => u.type === 'docs');
      if (skillDocs) {
        narrative += `Skills documentation has also been updated - check for new patterns or best practices. `;
      }

      narrative += `\n\n**→ Priority Action:** Review all skill updates immediately. Update LifeOS's skill templates if conventions changed.\n\n`;
    } else {
      narrative += `Skills system has **${skillUpdates.length} updates** but lower priority - likely documentation or minor improvements.\n\n`;
    }
  }

  // MCP analysis (infrastructure)
  if (mcpUpdates.length > 0) {
    const highMcp = mcpUpdates.filter(u => u.priority === 'HIGH').length;
    if (highMcp > 0) {
      narrative += `**🔧 IMPORTANT: MCP Infrastructure Changes**\n`;
      narrative += `**${highMcp} HIGH-priority MCP updates** detected. Since LifeOS uses ${mcpRoster()}, `;
      narrative += `protocol changes could affect our integrations. `;

      const mcpRelease = mcpUpdates.find(u => u.type === 'release');
      if (mcpRelease) {
        narrative += `There's a new MCP release (${mcpRelease.title}) - check for new capabilities or breaking changes. `;
      }

      narrative += `\n\n**→ Priority Action:** Test existing MCP servers. Look for new MCP features to expand LifeOS's toolkit.\n\n`;
    } else {
      narrative += `MCP has **${mcpUpdates.length} updates** - mostly documentation or minor improvements. Still worth monitoring.\n\n`;
    }
  }

  // Claude Code analysis (platform)
  if (codeUpdates.length > 0) {
    const highCode = codeUpdates.filter(u => u.priority === 'HIGH').length;
    if (highCode > 0) {
      narrative += `**⚡ PLATFORM UPDATE: Claude Code Changes**\n`;
      narrative += `**${highCode} HIGH-priority** Claude Code updates found. Since LifeOS runs on Claude Code, platform changes can affect everything. `;

      const codeRelease = codeUpdates.find(u => u.type === 'release');
      if (codeRelease) {
        narrative += `New release detected: ${codeRelease.title}. This could include new features, bug fixes, or breaking changes. `;
      }

      narrative += `\n\n**→ Priority Action:** Review changelog. Test LifeOS's core workflows after updating.\n\n`;
    } else {
      narrative += `Claude Code has **${codeUpdates.length} updates** but lower priority. Likely maintenance commits.\n\n`;
    }
  }

  // Cookbooks/patterns
  if (cookbookUpdates.length > 0) {
    narrative += `**📚 Implementation Patterns**\n`;
    narrative += `**${cookbookUpdates.length} cookbook updates** - these often contain useful patterns and examples. `;
    const skillCookbooks = cookbookUpdates.filter(u => u.title.toLowerCase().includes('skill'));
    if (skillCookbooks.length > 0) {
      narrative += `${skillCookbooks.length} specifically about skills - definitely review these for patterns to adopt in LifeOS. `;
    }
    narrative += `\n\n`;
  }

  // Documentation
  if (docUpdates.length > 5) {
    narrative += `**📖 Documentation Updates**\n`;
    narrative += `**${docUpdates.length} documentation pages** updated. While less urgent, docs often reveal new capabilities or best practices not yet used in LifeOS.\n\n`;
  }

  // Releases summary
  if (releases.length > 0) {
    narrative += `### 🎉 Releases Summary\n\n`;
    narrative += `**${releases.length} new releases** published:\n`;
    releases.forEach(r => {
      narrative += `- ${r.source}: ${r.title}\n`;
    });
    narrative += `\n`;
  }

  // Bottom line
  narrative += `### 🎯 Bottom Line for LifeOS\n\n`;

  if (high.length > 5) {
    narrative += `**High activity period** with ${high.length} high-priority changes. This suggests significant ecosystem development. `;
    narrative += `Focus on the skill and MCP updates first, then work through platform changes.\n\n`;
  } else if (high.length > 0) {
    narrative += `**Moderate activity** with ${high.length} items requiring attention. Not urgent, but should review within the week.\n\n`;
  } else {
    narrative += `**Quiet period** - mostly low-priority updates. Good time to focus on LifeOS development rather than external changes.\n\n`;
  }

  // Specific call-outs
  const topItems: string[] = [];

  if (skillUpdates.filter(u => u.priority === 'HIGH').length > 0) {
    topItems.push('1. **Skills system updates** - Review immediately, may affect LifeOS architecture');
  }
  if (mcpUpdates.filter(u => u.priority === 'HIGH').length > 0) {
    topItems.push('2. **MCP changes** - Test existing integrations, look for new capabilities');
  }
  if (codeUpdates.filter(u => u.priority === 'HIGH').length > 0) {
    topItems.push('3. **Claude Code platform** - Review release notes, test workflows');
  }

  if (topItems.length > 0) {
    narrative += `**Recommended Review Order:**\n`;
    topItems.forEach(item => narrative += `${item}\n`);
    narrative += `\n`;
  }

  return narrative;
}

function countSkills(): number {
  // Simple estimate - could be enhanced to actually count skills
  return 20; // Approximate based on LifeOS's current skill set
}

// Main execution
async function main() {
  if ('help' in parsedArgs) {
    console.log(USAGE);
    process.exit(0);
  }
  if ('error' in parsedArgs) {
    console.error(`❌ ${parsedArgs.error}\n\n${USAGE}`);
    process.exit(2);
  }
  console.log('🔍 Checking Anthropic sources for updates...\n');
  console.log(`📅 Date: ${new Date().toISOString().split('T')[0]}`);
  console.log(`⏰ Looking back: ${DAYS} days`);
  console.log(`🔄 Force mode: ${FORCE ? 'Yes' : 'No'}`);

  // Show last run info
  const lastRun = getLastRunInfo();
  if (lastRun) {
    console.log(`📜 Last run: ${lastRun.days_ago} days ago (${lastRun.last_timestamp.split('T')[0]})`);
  } else {
    console.log(`📜 First run - no previous history`);
  }
  console.log();

  // Load configuration and state
  const sources = loadSources();
  if (sources.github_repos.some((repo) => repo.check_commits || repo.check_releases)) loadSecrets(['GITHUB_TOKEN']);
  const state = loadState();

  console.log(`📊 Last state update: ${state.last_check_timestamp.split('T')[0]}\n`);
  console.log('⚡ Fetching all sources in parallel...\n');

  // Fetch all sources in parallel
  const fetchPromises: Promise<Update[]>[] = [];
  let fetchFailed = false;
  const onFailure: FetchFailure = (message, error) => {
    fetchFailed = true;
    warnFetchFailure(message, error);
  };

  // Blogs
  for (const blog of sources.blogs) {
    fetchPromises.push(fetchBlog(blog, state, onFailure));
  }

  // GitHub repos
  for (const repo of sources.github_repos) {
    fetchPromises.push(fetchGitHubRepo(repo, state, onFailure));
  }

  // Changelogs
  for (const changelog of sources.changelogs) {
    fetchPromises.push(fetchChangelog(changelog, state, onFailure));
  }

  // Documentation
  for (const docs of sources.documentation) {
    fetchPromises.push(fetchDocs(docs, state, onFailure));
  }

  // Feeds (RSS/Atom — structured per-post)
  for (const feed of sources.feeds ?? []) {
    fetchPromises.push(fetchFeed(feed, state, onFailure));
  }

  // Indexes (feedless HTML — link-diff)
  for (const index of sources.indexes ?? []) {
    fetchPromises.push(fetchIndex(index, state, onFailure));
  }

  // Wait for all fetches
  const allUpdatesArrays = await Promise.all(fetchPromises);
  const allUpdates = allUpdatesArrays.flat();

  console.log(`✅ Fetch complete. Found ${allUpdates.length} updates.\n`);

  if (allUpdates.length === 0) {
    if (fetchFailed) {
      console.log('⚠️ No updates reported. Some sources could not be checked.');
      return;
    }
    saveState({ ...state, last_check_timestamp: new Date().toISOString() });
    logRun(0, 0, 0, 0);
    console.log('✨ No new updates found. Everything is up to date!\n');
    console.log('📊 STATUS: All monitored sources checked, no changes detected');
    console.log('➡️ NEXT: Check again later or use --force to see all current content');
    console.log('🎯 COMPLETED: Completed Anthropic changes monitoring check');
    return;
  }

  // Enhance updates with recommendations
  for (const update of allUpdates) {
    update.recommendation = generateRecommendation(update);
    const relevance = assessRelevance(update);
    if (relevance !== update.priority) {
      update.priority = relevance; // Override with assessed relevance
    }
  }

  // Sort by priority
  const priorityOrder = { 'HIGH': 0, 'MEDIUM': 1, 'LOW': 2 };
  allUpdates.sort((a, b) => {
    const priorityDiff = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (priorityDiff !== 0) return priorityDiff;
    return new Date(b.date).getTime() - new Date(a.date).getTime();
  });

  // Generate report
  console.log('═'.repeat(80));
  console.log('\n# 🎯 Anthropic Changes Report\n');
  console.log(`📅 Generated: ${new Date().toISOString().split('T')[0]}`);
  console.log(`📊 Period: Last ${DAYS} days`);
  console.log(`🔍 Updates found: ${allUpdates.length}\n`);

  const highPriority = allUpdates.filter(u => u.priority === 'HIGH');
  const mediumPriority = allUpdates.filter(u => u.priority === 'MEDIUM');
  const lowPriority = allUpdates.filter(u => u.priority === 'LOW');

  // Generate and display narrative analysis
  const narrative = generateNarrative(allUpdates);
  console.log(narrative);
  console.log('═'.repeat(80));
  console.log();

  // HIGH PRIORITY
  if (highPriority.length > 0) {
    console.log(`## 🔥 HIGH PRIORITY (${highPriority.length})\n`);
    for (const update of highPriority) {
      console.log(`### [${update.category.toUpperCase()}] ${update.title}\n`);
      console.log(`**Source:** ${update.source}`);
      console.log(`**Date:** ${update.date}`);
      console.log(`**Type:** ${update.type}`);
      console.log(`**Link:** ${update.url}`);
      if (update.summary) console.log(`**Summary:** ${update.summary}`);
      console.log(`\n${update.recommendation}\n`);
      console.log('---\n');
    }
  }

  // MEDIUM PRIORITY
  if (mediumPriority.length > 0) {
    console.log(`## 📌 MEDIUM PRIORITY (${mediumPriority.length})\n`);
    for (const update of mediumPriority) {
      console.log(`### [${update.category.toUpperCase()}] ${update.title}\n`);
      console.log(`**Source:** ${update.source}`);
      console.log(`**Date:** ${update.date}`);
      console.log(`**Link:** ${update.url}`);
      console.log(`\n${update.recommendation}\n`);
      console.log('---\n');
    }
  }

  // LOW PRIORITY
  if (lowPriority.length > 0) {
    console.log(`## 📝 LOW PRIORITY (${lowPriority.length})\n`);
    for (const update of lowPriority) {
      console.log(`- **${update.title}** - [View](${update.url}) - ${update.date}`);
    }
    console.log('\n');
  }

  // Community reminder
  console.log('## 💬 Community Channel\n');
  console.log('**Discord:** https://discord.com/invite/6PPFFzqPDZ');
  console.log('_(Manual check recommended - automated scraping not performed)_\n');

  console.log('═'.repeat(80));
  console.log(fetchFailed ? '\n📊 STATUS: Report generated with source errors' : '\n📊 STATUS: Report generated successfully');
  console.log('➡️ NEXT: Review HIGH priority items and implement relevant recommendations');
  console.log('🎯 COMPLETED: Completed comprehensive Anthropic changes monitoring\n');

  // Update state
  const newState: State = {
    last_check_timestamp: new Date().toISOString(),
    sources: { ...state.sources }
  };

  for (const update of allUpdates) {
    let stateKey = '';

    if (update.category === 'blog') {
      stateKey = `blog_${update.source.toLowerCase().replace(/\s+/g, '_')}`;
      newState.sources[stateKey] = {
        last_hash: update.hash!,
        last_title: update.title,
        last_checked: new Date().toISOString()
      };
    } else if (update.category === 'changelog') {
      stateKey = `changelog_${update.source.toLowerCase().replace(/\s+/g, '_')}`;
      newState.sources[stateKey] = {
        last_hash: update.hash!,
        last_title: update.title,
        last_checked: new Date().toISOString()
      };
    } else if (update.category === 'documentation') {
      stateKey = `docs_${update.source.toLowerCase().replace(/\s+/g, '_')}`;
      newState.sources[stateKey] = {
        last_hash: update.hash!,
        last_title: update.title,
        last_checked: new Date().toISOString()
      };
    }
  }

  saveState(newState);
  console.log('💾 State saved successfully\n');

  // Log this run
  logRun(allUpdates.length, highPriority.length, mediumPriority.length, lowPriority.length);
}

// Behind import.meta.main so pageUntil/fetchGitHubRepo can be imported for tests.
if (import.meta.main) {
  main().catch(error => {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  });
}
