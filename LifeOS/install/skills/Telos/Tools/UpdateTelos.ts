#!/usr/bin/env bun
/**
 * update-telos - Update TELOS life context with automatic backups and change tracking
 *
 * This command manages updates to the TELOS life context files, ensuring:
 * - Automatic timestamped backups before any modification
 * - Change tracking in updates.md
 * - Complete version history
 *
 * Usage:
 *   update-telos <file> "<content>" "<change-description>" [--section "<heading>"]
 *   update-telos TELOS.md --region current|ideal --body-file <file> ["<change-description>"]
 *   update-telos <file> "<new text>" "<change-description>" --replace "<existing text>" [--section "<heading>"]
 *
 * --replace swaps exactly one existing match (inside --section when given) for
 * the new text, with the same backup and updates.md line as an add; zero or
 * several matches write nothing (public issue #2855, @Patrickraveaux).
 *
 * Example:
 *   update-telos BOOKS.md "- Project Hail Mary by Andy Weir" "Added new favorite book"
 *   update-telos TELOS.md "### Capture\n\nOne gesture..." "Added capture ideal state" --section "Ideal State"
 *
 * Without --section, content appends at EOF (above a trailing italic footer when
 * the file has one). With --section, content lands at the END of the named
 * section — TELOS.md is section-structured, so an EOF append would file an
 * Ideal State entry under Changelog. Fails closed when the section is absent.
 * When the section carries a machine-owned AUTOMATED region, the insert lands
 * above its BEGIN marker, and headings inside a region never match --section.
 *
 * --region rewrites ONLY the bytes between the AUTOMATED markers of the named
 * region (LIFEOS/TOOLS/TelosRegions.ts owns the format). It skips the write
 * when the content hash is unchanged, backs up under its own prefix
 * (Backups/TELOS.region-*) so hand-edit backups are never pruned by it, never
 * touches the H2 `<!-- updated -->` markers or the frontmatter, and logs one
 * short updates.md line only when it actually writes. When updates.md stays
 * locked, the region write still stands and the CLI exits 2 with the missing
 * line on stderr (exit 1 means nothing was written).
 *
 * Files that can be updated:
 * - BELIEFS.md - Core beliefs and world model
 * - BOOKS.md - Favorite books
 * - CHALLENGES.md - Current challenges
 * - FRAMES.md - Mental frames and perspectives
 * - GOALS.md - Life goals
 * - LESSONS.md - Lessons learned
 * - MISSION.md - Life mission
 * - MODELS.md - Mental models
 * - MOVIES.md - Favorite movies
 * - NARRATIVES.md - Personal narratives
 * - PREDICTIONS.md - Predictions about the future
 * - PROBLEMS.md - Problems to solve
 * - PROJECTS.md - Active projects
 * - STRATEGIES.md - Strategies being employed
 * - TELOS.md - Main TELOS document
 * - TRAUMAS.md - Past traumas
 * - WISDOM.md - Accumulated wisdom
 * - WRONG.md - Things I was wrong about
 */

import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, renameSync } from 'fs';
import { basename, dirname, join } from 'path';
import { getPrincipal } from '../../../hooks/lib/identity';
import { homedir } from "node:os";
import { invariant, InvariantViolation } from '../../../LIFEOS/TOOLS/Invariant';
import { TelosLockTimeout, withTelosLock, type TelosLockHandle, type TelosLockOptions } from '../../../LIFEOS/TOOLS/TelosLock';
import { exciseRegions, parseRegions, planRegionWrite, REGION_WHICH, RegionError, type RegionWhich } from '../../../LIFEOS/TOOLS/TelosRegions';
import { LEGACY_FILE_TO_SECTION } from '../../../LIFEOS/TOOLS/GenerateTelosSummary';
import { applyLinks, freezeText, isAnnotationLine, KINDS, PARAGRAPH_KINDS, parseTelos, stripAnnotations, type Kind } from '../../../LIFEOS/TOOLS/TelosLinks';

// Same resolution as DashboardTemplate/lib/telos-data.ts: the config root honors
// CLAUDE_CONFIG_DIR (isolated installs), LIFEOS_USER_DIR relocates the user tree,
// and the HOME fallback reads $HOME before os.homedir() (public issue #1919 item 2, @dissembler21-png).
const CONFIG_ROOT = process.env.CLAUDE_CONFIG_DIR || join((process.env.HOME ?? process.env.USERPROFILE ?? homedir()), '.claude');
const TELOS_DIR = join(process.env.LIFEOS_USER_DIR || join(CONFIG_ROOT, 'LIFEOS', 'USER'), 'TELOS');
// Changelog file: prefer whichever casing already exists (older installs used
// 'Updates.md'; the docs and scaffold use 'updates.md'), so case-sensitive
// filesystems never fork the changelog into two files (public issue #1452).
// When neither exists it is created lazily as lowercase 'updates.md'.
function resolveUpdatesFile(telosDir: string = TELOS_DIR): string {
  const lower = join(telosDir, 'updates.md');
  const upper = join(telosDir, 'Updates.md');
  if (existsSync(lower)) return lower;
  if (existsSync(upper)) return upper;
  return lower;
}

// Valid TELOS files
const VALID_FILES = [
  'BELIEFS.md', 'BOOKS.md', 'CHALLENGES.md', 'FRAMES.md', 'GOALS.md',
  'LESSONS.md', 'MISSION.md', 'MODELS.md', 'MOVIES.md', 'NARRATIVES.md',
  'PREDICTIONS.md', 'PROBLEMS.md', 'PROJECTS.md', 'STRATEGIES.md',
  'TELOS.md', 'TRAUMAS.md', 'WISDOM.md', 'WRONG.md'
];

export interface RoutedTarget {
  filename: string;
  section?: string;
  /** Heading title to create when the routed section is missing (the append-a-section path). */
  createSection?: string;
  /** The split name the caller asked for, when it was routed into TELOS.md. */
  aliasOf?: string;
}

/**
 * The unified TELOS.md is the single source of truth; the split names in VALID_FILES
 * (GOALS.md, BELIEFS.md, WRONG.md ...) are aliases for its H2 sections. A write to a
 * split name whose file does not exist, on an install whose TELOS.md does, goes to
 * that section of TELOS.md, so the writer never re-splits a consolidated TELOS tree.
 * A split file that still exists keeps today's behaviour until the 8.28.0-telos-consolidate
 * migration folds it. Names with no mapped section (BOOKS.md, MOVIES.md, LESSONS.md) are
 * unchanged.
 * public issue #2291
 */
export function routeSplitFile(telosDir: string, filename: string, section?: string): RoutedTarget {
  const key = LEGACY_FILE_TO_SECTION[filename];
  if (!key) return { filename, section };
  if (existsSync(join(telosDir, filename))) return { filename, section };
  if (!existsSync(join(telosDir, 'TELOS.md'))) return { filename, section };
  return {
    filename: 'TELOS.md',
    section: key,
    createSection: key.charAt(0).toUpperCase() + key.slice(1),
    aliasOf: filename,
  };
}

/**
 * Append a new `## <title>` section with `content` at the end of the document, above a
 * trailing `---` divider (plus italic footer) when the file ends with one. A divider that
 * sits inside an AUTOMATED region never counts as the footer.
 */
export function appendSection(fileContent: string, title: string, content: string): string {
  const heading = `## ${title}`;
  const regions = parseRegions(fileContent).regions;
  const lineOf = (idx: number) => fileContent.slice(0, idx).split('\n').length - 1;
  let footerIdx = fileContent.lastIndexOf('\n---\n');
  if (footerIdx === -1 && /\n---[ \t]*$/.test(fileContent)) footerIdx = fileContent.lastIndexOf('\n---');
  const footer = footerIdx === -1 ? '' : fileContent.slice(footerIdx);
  const footerLine = footerIdx === -1 ? -1 : lineOf(footerIdx + 1);
  const footerInRegion = regions.some((r) => footerLine >= r.beginLine && footerLine <= r.endLine);
  const isFooter = footerIdx !== -1 && !footerInRegion && /^\n---[ \t]*\n?(\s*\*[\s\S]*\*\s*)?$/.test(footer);
  if (isFooter) {
    const body = fileContent.slice(0, footerIdx).trimEnd();
    return `${body}\n\n${heading}\n\n${content}\n${footer.startsWith('\n') ? footer : '\n' + footer}`;
  }
  return `${fileContent.trimEnd()}\n\n${heading}\n\n${content}\n`;
}

function getLocalTimestamp(now: Date = new Date()): string {
  const principal = getPrincipal();
  const timezone = principal.timezone || 'UTC';
  const localTime = new Date(now.toLocaleString('en-US', { timeZone: timezone }));

  const year = localTime.getFullYear();
  const month = String(localTime.getMonth() + 1).padStart(2, '0');
  const day = String(localTime.getDate()).padStart(2, '0');
  const hours = String(localTime.getHours()).padStart(2, '0');
  const minutes = String(localTime.getMinutes()).padStart(2, '0');
  const seconds = String(localTime.getSeconds()).padStart(2, '0');

  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

function getLocalDateForLog(now: Date = new Date()): string {
  const principal = getPrincipal();
  const timezone = principal.timezone || 'UTC';
  const localTime = new Date(now.toLocaleString('en-US', { timeZone: timezone }));

  const year = localTime.getFullYear();
  const month = String(localTime.getMonth() + 1).padStart(2, '0');
  const day = String(localTime.getDate()).padStart(2, '0');
  const hours = String(localTime.getHours()).padStart(2, '0');
  const minutes = String(localTime.getMinutes()).padStart(2, '0');
  const seconds = String(localTime.getSeconds()).padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} (${timezone})`;
}

/**
 * Insert `content` at the END of the section whose heading starts with
 * `section` (case-insensitive, hashes stripped — so "Ideal State" matches
 * "## Ideal State (The IDEAL in ...)"). A section ends at the next heading of
 * the same or higher level, or at a standalone `---` divider, whichever comes
 * first. Returns null when the section is not found so the caller can fail
 * closed rather than silently appending to the wrong place.
 */
export function insertIntoSection(fileContent: string, section: string, content: string): string | null {
  const bounds = sectionBounds(fileContent, section);
  if (bounds === null) return null;
  const { lines, startIdx, endIdx } = bounds;

  // Back up over trailing blank lines so the insert sits flush with the last
  // content line, then re-open one blank line of separation.
  let insertAt = endIdx;
  while (insertAt > startIdx + 1 && lines[insertAt - 1].trim() === '') insertAt--;

  const needsTrailingBlank = lines[insertAt] !== undefined && lines[insertAt].trim() !== '';
  const block = ['', ...content.split('\n'), ...(needsTrailingBlank ? [''] : [])];
  lines.splice(insertAt, 0, ...block);
  return lines.join('\n');
}

/**
 * The line span of the section `insertIntoSection` would write into: the
 * heading line, and the index of the first line after the section (next
 * heading of the same or higher level, a `---` divider, or an AUTOMATED
 * region's BEGIN marker). Headings inside a region never match.
 */
function sectionBounds(fileContent: string, section: string): { lines: string[]; startIdx: number; endIdx: number } | null {
  const lines = fileContent.split('\n');
  const wanted = section.replace(/^#+\s*/, '').trim().toLowerCase();
  // Lines inside a machine-owned AUTOMATED region: never a --section match, and
  // a hand insert lands above the region's BEGIN marker, never inside or below it.
  const regions = parseRegions(fileContent).regions;
  const inRegion = (i: number) => regions.some((r) => i >= r.beginLine && i <= r.endLine);

  let startIdx = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    if (inRegion(i)) continue;
    const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (m && m[2].trim().toLowerCase().startsWith(wanted)) {
      startIdx = i;
      level = m[1].length;
      break;
    }
  }
  if (startIdx === -1) return null;

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (regions.some((r) => r.beginLine === i)) { endIdx = i; break; }
    if (inRegion(i)) continue;
    const m = lines[i].match(/^(#{1,6})\s+/);
    if (m && m[1].length <= level) { endIdx = i; break; }
    if (lines[i].trim() === '---') { endIdx = i; break; }
  }
  return { lines, startIdx, endIdx };
}

export type ReplaceResult =
  | { kind: 'replaced'; next: string }
  | { kind: 'section-missing' }
  | { kind: 'not-found' }
  | { kind: 'ambiguous'; count: number };

/**
 * Replace the one occurrence of `oldText` with `newText`, inside the body of
 * `section` when given (the heading line itself is not searched), else
 * anywhere in the file. Text inside a machine-owned AUTOMATED region is never
 * matched: `--region` owns those bytes. Zero matches or more than one match
 * replace nothing, so a correction never lands on the wrong line.
 * public issue #2855, @Patrickraveaux
 */
export function replaceInText(fileContent: string, oldText: string, newText: string, section?: string): ReplaceResult {
  if (oldText === '') return { kind: 'not-found' };
  const lineStart = (lines: string[], idx: number) => lines.slice(0, idx).reduce((n, l) => n + l.length + 1, 0);
  let from = 0;
  let to = fileContent.length;
  if (section) {
    const b = sectionBounds(fileContent, section);
    if (b === null) return { kind: 'section-missing' };
    from = lineStart(b.lines, b.startIdx + 1);
    to = Math.min(fileContent.length, lineStart(b.lines, b.endIdx));
  }
  const allLines = fileContent.split('\n');
  const regionSpans = parseRegions(fileContent).regions.map((r) => [lineStart(allLines, r.beginLine), lineStart(allLines, r.endLine + 1)] as const);
  const hits: number[] = [];
  for (let i = fileContent.indexOf(oldText, from); i !== -1 && i + oldText.length <= to; i = fileContent.indexOf(oldText, i + 1)) {
    if (!regionSpans.some(([s, e]) => i < e && i + oldText.length > s)) hits.push(i);
  }
  if (hits.length === 0) return { kind: 'not-found' };
  if (hits.length > 1) return { kind: 'ambiguous', count: hits.length };
  const at = hits[0];
  return { kind: 'replaced', next: fileContent.slice(0, at) + newText + fileContent.slice(at + oldText.length) };
}

/**
 * Copy `sourceFile` into `backupsDir` as `<prefix><stamp>.md` and prune that
 * prefix to the `keep` newest. Prefixes never overlap: hand edits use
 * `TELOS-`, region writes use `TELOS.region-`, so neither prune can remove
 * the other's backups. Git keeps durable history. Pruning bounds the local backups
 * between syncs. Returns the backup's file name.
 */
export function takeBackup(backupsDir: string, sourceFile: string, prefix: string, stamp: string, keep = 3): string {
  invariant(prefix.length > 0 && !prefix.includes('/'), `backup prefix must be a bare file-name prefix, got "${prefix}"`);
  invariant(keep >= 1, 'backup window must keep at least one backup');
  mkdirSync(backupsDir, { recursive: true });
  let name = `${prefix}${stamp}.md`;
  for (let n = 2; existsSync(join(backupsDir, name)); n++) name = `${prefix}${stamp}-${n}.md`;
  copyFileSync(sourceFile, join(backupsDir, name));
  const stale = readdirSync(backupsDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.md'))
    .sort()
    .slice(0, -keep);
  invariant(!stale.includes(name), `prune would remove the backup just taken: ${name}`);
  for (const f of stale) rmSync(join(backupsDir, f));
  return name;
}

/**
 * Put `entry` right after the "## Future Changes" line of updates.md (newest
 * first), or append when the marker is absent. Creates the changelog on a
 * fresh install (#1452). Throws on I/O failure; callers decide how to report.
 */
function prependUpdateEntry(telosDir: string, entry: string, lockOpts?: TelosLockOptions): 'inserted' | 'appended' {
  const updatesFile = resolveUpdatesFile(telosDir);
  return withTelosLock(updatesFile, (lock) => prependUpdateEntryLocked(updatesFile, entry, lock), lockOpts);
}

function prependUpdateEntryLocked(updatesFile: string, entry: string, lock: TelosLockHandle): 'inserted' | 'appended' {
  invariant(lock.held(), 'updates.md lock is held for the changelog write');
  if (!existsSync(updatesFile)) {
    writeFileSync(updatesFile, '# TELOS Updates\n\nChangelog of TELOS file updates, newest first.\n', 'utf-8');
  }
  const updatesContent = readFileSync(updatesFile, 'utf-8');
  const futureChangesMarker = '## Future Changes';
  const insertPosition = updatesContent.indexOf(futureChangesMarker);
  if (insertPosition !== -1) {
    const beforeMarker = updatesContent.substring(0, insertPosition + futureChangesMarker.length);
    const afterMarker = updatesContent.substring(insertPosition + futureChangesMarker.length);
    const nextLineBreak = afterMarker.indexOf('\n');
    const headerSection = afterMarker.substring(0, nextLineBreak + 1);
    const changesList = afterMarker.substring(nextLineBreak + 1);
    const next = beforeMarker + headerSection + entry + changesList;
    invariant(next.length === updatesContent.length + entry.length && next.includes(entry), 'updates.md insert would drop existing changelog bytes');
    writeFileSync(updatesFile, next, 'utf-8');
    return 'inserted';
  }
  const next = updatesContent.trimEnd() + '\n' + entry;
  invariant(next.startsWith(updatesContent.trimEnd()) && next.endsWith(entry), 'updates.md append would drop existing changelog bytes');
  writeFileSync(updatesFile, next, 'utf-8');
  return 'appended';
}

/** Prefix region-write backups carry; distinct from the hand-edit `TELOS-` prefix. */
export const REGION_BACKUP_PREFIX = 'TELOS.region-';

export interface RegionWriteOptions {
  telosDir: string;
  which: RegionWhich;
  body: string;
  description: string;
  /** Clock for the stamp, the backup name and the log line. Defaults to now. */
  now?: Date;
  /** Wait and staleness bounds for the shared TELOS lock. */
  lock?: TelosLockOptions;
}

/**
 * Whether the updates.md line for a landed region write was written. When it
 * was not (updates.md stayed locked past the wait, or an I/O error), the region
 * write still stands; `entry` is the exact line that is missing so the caller
 * can report it and the operator can add it by hand.
 */
export type RegionChangelog = { logged: true } | { logged: false; error: string; entry: string };

export interface RegionWriteResult {
  written: boolean;
  /** contentHash of the requested body. */
  hash: string;
  /** Backup file name under Backups/, present only when written. */
  backup?: string;
  /** The changelog outcome, present only when written. */
  changelog?: RegionChangelog;
}

/**
 * Rewrite only the `which` AUTOMATED region of TELOS.md. Skips everything
 * (no write, no backup, no log line) when the body's content hash is
 * unchanged. Never touches the frontmatter or any H2 `<!-- updated -->`
 * marker, so TelosFreshness and the Interview-due verdict do not move.
 * Throws RegionError on a bad body or malformed fences, and when TELOS.md
 * changed on disk while this write was being prepared; nothing is written then.
 * Once the region has landed, a changelog line that cannot be written never
 * turns into a throw: it comes back as `changelog: { logged: false, ... }`.
 */
export function writeRegion(opts: RegionWriteOptions): RegionWriteResult {
  const file = join(opts.telosDir, 'TELOS.md');
  if (!existsSync(file)) throw new RegionError(`TELOS.md not found in ${opts.telosDir}`);
  let result: RegionWriteResult;
  try {
    // One shared lock across the read, the plan and the rename: no other TELOS
    // writer (the Pulse editor, a stamp, an entry add) can land in between.
    result = withTelosLock(file, (lock) => writeRegionLocked(opts, file, lock), opts.lock);
  } catch (err) {
    if (err instanceof TelosLockTimeout) throw new RegionError(`${err.message} (region ${opts.which})`);
    throw err;
  }
  if (!result.written) return result;
  const now = opts.now ?? new Date();
  const line = `\n- ${getLocalDateForLog(now)} · TELOS.md AUTOMATED ${opts.which} region rewritten (${opts.description.replace(/\s+/g, ' ').trim()}); backup \`Backups/${result.backup}\`\n`;
  return { ...result, changelog: logLandedWrite(opts.telosDir, line, opts.lock) };
}

/**
 * Write the changelog line for a write that already landed. It runs after the
 * TELOS.md lock is released (holding TELOS.md while waiting on updates.md
 * would let two writers deadlock each other). It is not retried here: the lock
 * wait is already a bounded retry, and a longer loop would only stall the
 * scheduled render. A busy lock or an I/O error is returned, never thrown, so
 * the landed write is not reported as a failed one. An InvariantViolation, or
 * any error that is not one of those, still throws.
 */
function logLandedWrite(telosDir: string, entry: string, lockOpts: TelosLockOptions | undefined): RegionChangelog {
  try {
    prependUpdateEntry(telosDir, entry, lockOpts);
    return { logged: true };
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
    const ioError = err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string';
    if (err instanceof TelosLockTimeout || ioError) return { logged: false, error: (err as Error).message, entry };
    throw err;
  }
}

function writeRegionLocked(opts: RegionWriteOptions, file: string, lock: TelosLockHandle): RegionWriteResult {
  const now = opts.now ?? new Date();
  const raw = readFileSync(file, 'utf-8');
  const plan = planRegionWrite(raw, opts.which, opts.body, now);
  if (!plan.changed) return { written: false, hash: plan.hash };

  // Invariants before any byte is written: only the region moved, and the
  // region now holds exactly the requested content.
  invariant(exciseRegions(plan.next, opts.which) === exciseRegions(raw, opts.which), `region write for ${opts.which} would change bytes outside the region`);
  const markersBefore = raw.match(/<!--\s*updated:[^>]*-->/g) ?? [];
  const markersAfter = plan.next.match(/<!--\s*updated:[^>]*-->/g) ?? [];
  invariant(JSON.stringify(markersBefore) === JSON.stringify(markersAfter), 'region write would change a TelosFreshness updated marker');

  const backup = takeBackup(join(opts.telosDir, 'Backups'), file, REGION_BACKUP_PREFIX, `${getLocalTimestamp(now)}-${String(now.getMilliseconds()).padStart(3, '0')}`);

  // Refuse to overwrite a hand edit that landed while this write was planned.
  if (readFileSync(file, 'utf-8') !== raw) {
    throw new RegionError('TELOS.md changed on disk during the region write; nothing written, retry');
  }
  const tmp = join(dirname(file), `.${basename(file)}.region-${process.pid}-${now.getTime()}.tmp`);
  writeFileSync(tmp, plan.next, { encoding: 'utf-8', flag: 'wx' });
  invariant(lock.held(), 'TELOS.md lock was lost before the region write could replace the file');
  renameSync(tmp, file);
  return { written: true, hash: plan.hash, backup };
}

// ── ids and links (LIFEOS/DOCUMENTATION/Telos/TelosLinks.md) ──────────────────

const LINKS_BACKUP_PREFIX = 'TELOS.links-';
const LINK_FLAGS = ['--freeze-ids', '--links', '--links-file'];

/** Which TELOS kind a --section heading names ("GOALS", "Goals (GN)", "Projects"), or null for a section with no items. */
function kindOfSection(section?: string): Kind | null {
  if (!section) return null;
  const key = section.replace(/\s*\(.*\)\s*$/, '').trim().toLowerCase().replace(/ies$/, 'y').replace(/s$/, '');
  return PARAGRAPH_KINDS.find((k) => KINDS[k].section === key) ?? null;
}

export interface LinksWriteResult { written: boolean; errors: string[]; detail: string; backup?: string; changelog?: RegionChangelog }

/**
 * Write item ids or links into TELOS.md: only annotation lines change, under the shared lock, with a backup and a
 * changelog line. `transform` returns the next text, or errors and nothing is written. A link is the principal's
 * statement about their life, so a headless caller (a scheduled or self-started job) is refused.
 */
export function writeLinks(opts: { telosDir: string; description: string; transform: (raw: string) => { next: string; errors: string[]; detail: string }; lock?: TelosLockOptions; now?: Date; channel?: string }): LinksWriteResult {
  if ((opts.channel ?? process.env.LIFEOS_NOTIFICATION_CHANNEL) === 'headless') {
    return { written: false, errors: ['ids and links change only when the principal asks; a scheduled job may report, never write them'], detail: '' };
  }
  const file = join(opts.telosDir, 'TELOS.md');
  if (!existsSync(file)) return { written: false, errors: [`TELOS.md not found in ${opts.telosDir}`], detail: '' };
  const now = opts.now ?? new Date();
  const result = withTelosLock(file, (lock): LinksWriteResult => {
    const raw = readFileSync(file, 'utf-8');
    const plan = opts.transform(raw);
    if (plan.errors.length) return { written: false, errors: plan.errors, detail: plan.detail };
    if (plan.next === raw) return { written: false, errors: [], detail: plan.detail };
    invariant(stripAnnotations(plan.next) === stripAnnotations(raw), 'an id or link write would change bytes outside annotation lines');
    const markers = (s: string) => JSON.stringify(s.match(/<!--\s*updated:[^>]*-->/g) ?? []);
    invariant(markers(plan.next) === markers(raw), 'an id or link write would change a TelosFreshness updated marker');
    const backup = takeBackup(join(opts.telosDir, 'Backups'), file, LINKS_BACKUP_PREFIX, `${getLocalTimestamp(now)}-${String(now.getMilliseconds()).padStart(3, '0')}`);
    if (readFileSync(file, 'utf-8') !== raw) return { written: false, errors: ['TELOS.md changed on disk during the write; nothing written, retry'], detail: plan.detail };
    const tmp = join(dirname(file), `.${basename(file)}.links-${process.pid}-${now.getTime()}.tmp`);
    writeFileSync(tmp, plan.next, { encoding: 'utf-8', flag: 'wx' });
    invariant(lock.held(), 'TELOS.md lock was lost before the id or link write could replace the file');
    renameSync(tmp, file);
    return { written: true, errors: [], detail: plan.detail, backup };
  }, opts.lock);
  if (!result.written) return result;
  const line = `\n- ${getLocalDateForLog(now)} · TELOS.md ${opts.description.replace(/\s+/g, ' ').trim()} (${result.detail}); backup \`Backups/${result.backup}\`\n`;
  return { ...result, changelog: logLandedWrite(opts.telosDir, line, opts.lock) };
}

/**
 * `update-telos TELOS.md --freeze-ids ["<description>"]`            write an id under every item that has none
 * `update-telos TELOS.md --links <ID> "<link text>" ["<description>"]`  set one item's links ("solves: P7; helps: M0", "none", "" clears)
 * `update-telos TELOS.md --links-file <json> ["<description>"]`      set many at once from {"G0": "solves: P7", …}
 * Exit 0 written or unchanged, 1 refused (the errors say why), 2 landed but the changelog line did not.
 */
export function linksCli(argv: string[], env: { telosDir?: string; lock?: TelosLockOptions; channel?: string } = {}): number {
  const args = [...argv];
  const flag = (f: string, n: number): string[] | undefined => {
    const i = args.indexOf(f);
    if (i === -1) return undefined;
    return args.splice(i, n + 1).slice(1);
  };
  const modes = LINK_FLAGS.filter((f) => args.includes(f));
  if (modes.length !== 1 || args.filter((a) => a === modes[0]).length !== 1) { console.error(`❌ give exactly one of ${LINK_FLAGS.join(', ')}, once`); return 1; }
  const freeze = flag('--freeze-ids', 0);
  const one = flag('--links', 2);
  const many = flag('--links-file', 1);
  const [filename, description] = args;
  if (filename !== 'TELOS.md') { console.error('❌ ids and links live in TELOS.md'); return 1; }
  let transform: (raw: string) => { next: string; errors: string[]; detail: string };
  let what: string;
  if (freeze) {
    what = 'item ids written';
    transform = (raw) => {
      const f = freezeText(raw);
      const skipped = f.skipped.length ? `; left alone, fix by hand: ${f.skipped.join(' ')}` : '';
      return { next: f.next, errors: [], detail: (f.written.length ? f.written.join(' ') : 'every item already had one') + skipped };
    };
  } else {
    let byId: Record<string, string>;
    if (one) {
      if (one.length < 2 || one[1] === undefined) { console.error('❌ --links needs an id and the link text'); return 1; }
      byId = { [one[0]]: one[1] };
    } else {
      if (!many?.[0] || !existsSync(many[0])) { console.error('❌ --links-file needs an existing JSON file'); return 1; }
      try { byId = JSON.parse(readFileSync(many[0], 'utf-8')); } catch (e) { console.error(`❌ cannot read ${many[0]}: ${(e as Error).message}`); return 1; }
      if (!byId || typeof byId !== 'object' || Array.isArray(byId) || Object.values(byId).some((v) => typeof v !== 'string')) {
        console.error('❌ --links-file must hold one object of id to link text, like {"G0": "solves: P7"}'); return 1;
      }
    }
    what = 'links set';
    transform = (raw) => { const r = applyLinks(raw, byId); return { ...r, detail: Object.keys(byId).join(' ') }; };
  }
  try {
    const r = writeLinks({ telosDir: env.telosDir ?? TELOS_DIR, description: description ?? what, transform, lock: env.lock, channel: env.channel });
    if (r.errors.length) { for (const e of r.errors) console.error(`❌ ${e}`); console.error('   Nothing written.'); return 1; }
    console.log(r.written ? `✅ TELOS.md ${what}: ${r.detail} (backup Backups/${r.backup})` : `✅ TELOS.md unchanged: ${r.detail || 'nothing to write'}`);
    if (r.changelog && !r.changelog.logged) {
      console.error(`❌ The write above landed, but its updates.md line was NOT written: ${r.changelog.error}`);
      return EXIT_CHANGELOG_NOT_LOGGED;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof TelosLockTimeout)) throw error;
    console.error(`❌ ${error.message}`);
    return 1;
  }
}

/** Exit code when the region write landed but its updates.md line did not. */
export const EXIT_CHANGELOG_NOT_LOGGED = 2;

/**
 * `update-telos TELOS.md --region current|ideal --body-file <f> ["<change-description>"]`
 *
 * Exit 0: written (and logged) or unchanged. Exit 1: nothing written (bad
 * arguments, bad body, busy TELOS.md). Exit 2: the region write LANDED but the
 * updates.md line did not; stderr carries the reason and the exact line.
 * `env` exists for tests; the CLI uses the real TELOS folder and lock defaults.
 */
export function regionCli(argv: string[], env: { telosDir?: string; lock?: TelosLockOptions } = {}): number {
  const args = [...argv];
  const take = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const which = take('--region');
  const bodyFile = take('--body-file');
  const [filename, description] = args;
  if (filename !== 'TELOS.md') {
    console.error('❌ --region writes only TELOS.md');
    return 1;
  }
  if (!which || !(REGION_WHICH as readonly string[]).includes(which)) {
    console.error(`❌ --region needs one of: ${REGION_WHICH.join(', ')}`);
    return 1;
  }
  if (!bodyFile || !existsSync(bodyFile)) {
    console.error('❌ --region needs --body-file <existing file>');
    return 1;
  }
  try {
    const result = writeRegion({
      telosDir: env.telosDir ?? TELOS_DIR,
      which: which as RegionWhich,
      body: readFileSync(bodyFile, 'utf-8'),
      description: description ?? `refresh AUTOMATED ${which} region`,
      lock: env.lock,
    });
    console.log(result.written
      ? `✅ TELOS.md AUTOMATED ${which} region rewritten (backup Backups/${result.backup})`
      : `✅ TELOS.md AUTOMATED ${which} region unchanged (content ${result.hash.slice(0, 12)}); nothing written`);
    if (result.changelog && !result.changelog.logged) {
      console.error(`❌ The region write above landed, but its updates.md line was NOT written: ${result.changelog.error}`);
      console.error(`   Add this line under "## Future Changes" in updates.md by hand:\n${result.changelog.entry.trim()}`);
      return EXIT_CHANGELOG_NOT_LOGGED;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof RegionError)) throw error;
    console.error(`❌ ${error.message}`);
    return 1;
  }
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--region')) {
    process.exit(regionCli(args));
  }
  if (LINK_FLAGS.some((f) => args.includes(f))) {
    process.exit(linksCli(args));
  }

  const sectionFlag = args.indexOf('--section');
  let section: string | undefined;
  if (sectionFlag !== -1) {
    section = args[sectionFlag + 1];
    if (!section) {
      console.error('❌ --section requires a heading name');
      process.exit(1);
    }
    args.splice(sectionFlag, 2);
  }

  // --replace "<old text>": <content> replaces that one existing match instead of being added (public issue #2855, @Patrickraveaux).
  const replaceFlag = args.indexOf('--replace');
  let oldText: string | undefined;
  if (replaceFlag !== -1) {
    oldText = args[replaceFlag + 1];
    if (!oldText) {
      console.error('❌ --replace requires the exact existing text to replace');
      process.exit(1);
    }
    args.splice(replaceFlag, 2);
  }

  if (args.length < 3) {
    console.error('❌ Usage: update-telos <file> "<content>" "<change-description>" [--section "<heading>"] [--replace "<existing text>"]');
    console.error('\nExample: update-telos BOOKS.md "- New Book Title" "Added favorite book"');
    console.error('\nValid files:', VALID_FILES.join(', '));
    process.exit(1);
  }

  const [requestedFilename, content, requestedDescription] = args;

  // Validate filename
  if (!VALID_FILES.includes(requestedFilename)) {
    console.error(`❌ Invalid file: ${requestedFilename}`);
    console.error(`Valid files: ${VALID_FILES.join(', ')}`);
    process.exit(1);
  }

  // Split names are aliases for TELOS.md sections (public issue #2291).
  const routed = routeSplitFile(TELOS_DIR, requestedFilename, section);
  const filename = routed.filename;
  const createSection = routed.createSection;
  const changeDescription = routed.aliasOf ? `${requestedDescription} (via ${routed.aliasOf} alias)` : requestedDescription;
  if (routed.aliasOf) {
    if (section) console.error(`ℹ️  ${routed.aliasOf} is a TELOS.md section; ignoring --section "${section}"`);
    console.log(`ℹ️  ${routed.aliasOf} has no split file here; writing to TELOS.md section "${routed.section}"`);
  }
  section = routed.section;

  const targetFile = join(TELOS_DIR, filename);
  const timestamp = getLocalTimestamp();
  // Default name; addEntry reports the real one (same-second writes get a suffix).
  let backupFilename = filename.replace('.md', `-${timestamp}.md`);

  if (oldText !== undefined) {
    let kind: ReturnType<typeof replaceEntry>;
    try {
      kind = replaceEntry({ telosDir: TELOS_DIR, filename, oldText, newText: content, section, timestamp, onBackup: (name) => { backupFilename = name; } });
    } catch (error) {
      console.error(`❌ ${error instanceof TelosLockTimeout ? error.message : `Failed to update file: ${error}`}`);
      process.exit(1);
    }
    const scope = section ? `section "${section}" of ${filename}` : filename;
    if (kind === 'target-missing') { console.error(`❌ ${filename} does not exist. Nothing written.`); process.exit(1); }
    if (kind === 'section-missing') { console.error(`❌ Section not found in ${filename}: "${section}". Nothing written.`); process.exit(1); }
    if (kind === 'refused') { console.error('❌ A scheduled job may not rewrite an id or link line. Nothing written.'); process.exit(1); }
    if (kind === 'not-found') { console.error(`❌ The text to replace was not found in ${scope} (outside AUTOMATED regions). Nothing written.`); process.exit(1); }
    if (kind === 'ambiguous') { console.error(`❌ The text to replace matches more than once in ${scope}; give a longer, unique passage or --section. Nothing written.`); process.exit(1); }
    console.log(`✅ Backup created: ${backupFilename}`);
    console.log(`✅ Replaced in: ${scope}`);
    logChange(filename, changeDescription, backupFilename, section, 'Content Replacement');
    return;
  }

  let outcome: EntryAddResult;
  try {
    outcome = addEntry({ telosDir: TELOS_DIR, filename, content, section, createSection, timestamp, onBackup: (name) => { backupFilename = name; } });
  } catch (error) {
    if (error instanceof TelosLockTimeout) {
      console.error(`❌ ${error.message}`);
      process.exit(1);
    }
    console.error(`❌ Failed to update file: ${error}`);
    process.exit(1);
  }
  if (outcome.kind === 'target-missing') {
    console.error(`❌ ${filename} does not exist and there is no TELOS.md to route it to. Nothing written.`);
    console.error('   Run the TELOS setup (skills/Telos/Setup.md) to scaffold TELOS.md first.');
    process.exit(1);
  }
  if (outcome.created) console.log(`✅ Created starter file: ${filename}`);
  console.log(`✅ Backup created: ${backupFilename}`);
  if (outcome.kind === 'section-missing') {
    console.error(`❌ Section not found in ${filename}: "${section}"`);
    console.error('   Nothing written. Backup remains at Backups/' + backupFilename);
    process.exit(1);
  }
  console.log(section ? `✅ Updated: ${filename} (inside section "${section}")` : `✅ Updated: ${filename}`);
  logChange(filename, changeDescription, backupFilename, section);
}

export interface EntryAddOptions {
  telosDir: string;
  filename: string;
  content: string;
  /** Insert inside this H2 section instead of at the end. */
  section?: string;
  /** When `section` is missing, append a new `## <createSection>` section instead of failing. */
  createSection?: string;
  /** Backup stamp. */
  timestamp: string;
  lock?: TelosLockOptions;
  /** Receives the backup's actual file name (takeBackup may add a collision suffix). */
  onBackup?: (backupFilename: string) => void;
}

export interface EntryAddResult {
  kind: 'written' | 'section-missing' | 'target-missing';
  /** True when the file did not exist and a starter was created. */
  created: boolean;
}

/**
 * Add one entry to a TELOS file. The starter creation, the backup, the read
 * and the write all run under the shared TELOS lock, so a concurrent writer
 * can never land between the read and the write and lose its change. Throws
 * TelosLockTimeout, writing nothing, when the lock stays busy.
 */
export function addEntry(opts: EntryAddOptions): EntryAddResult {
  const targetFile = join(opts.telosDir, opts.filename);
  mkdirSync(opts.telosDir, { recursive: true });
  // A split name (GOALS.md ...) is never auto-created as a starter: that re-splits the
  // unified TELOS.md. The caller routes it to TELOS.md first; reaching here means
  // there is no TELOS.md to route to either (public issue #2291).
  if (LEGACY_FILE_TO_SECTION[opts.filename] && !existsSync(targetFile)) return { kind: 'target-missing', created: false };
  return withTelosLock(targetFile, (lock) => {
    // A valid file that isn't scaffolded yet is created as a minimal starter
    // instead of hard-failing — the scaffold ships only a subset of VALID_FILES,
    // and this tool is the sole sanctioned write path (public issue #1452).
    const created = !existsSync(targetFile);
    if (created) writeFileSync(targetFile, `# ${opts.filename.replace('.md', '')}\n`, { encoding: 'utf-8', flag: 'wx' });

    const backupName = takeBackup(join(opts.telosDir, 'Backups'), targetFile, opts.filename.replace('.md', '-'), opts.timestamp);
    opts.onBackup?.(backupName);

    // TELOS templates end with a `---` + italic-commentary footer; new entries
    // belong in the content list ABOVE that footer, not after it (public issue
    // #1452). Files without the footer shape keep the plain EOF append.
    const currentContent = readFileSync(targetFile, 'utf-8');
    let updatedContent: string;
    if (opts.section) {
      let sectioned = insertIntoSection(currentContent, opts.section, opts.content);
      if (sectioned === null && opts.createSection) sectioned = appendSection(currentContent, opts.createSection, opts.content);
      if (sectioned === null) return { kind: 'section-missing', created };
      // A section whose items carry written ids gives the new item the next one (TelosLinks.md § Permanent ids). Only that
      // section is touched, a file with no written ids there is left exactly as the entry was passed, and a scheduled job
      // never writes an id.
      const kind = opts.filename === 'TELOS.md' ? kindOfSection(opts.section) : null;
      const g = kind ? parseTelos(sectioned) : null;
      updatedContent = kind && g && process.env.LIFEOS_NOTIFICATION_CHANNEL !== 'headless' && g.items.some((it) => it.kind === kind && it.explicit)
        ? freezeText(sectioned, { kinds: [kind] }).next
        : sectioned;
    } else {
      const footerIdx = currentContent.lastIndexOf('\n---\n');
      const footer = footerIdx === -1 ? '' : currentContent.slice(footerIdx);
      if (footerIdx !== -1 && /\n---\n\s*\*[\s\S]*\*\s*$/.test(footer)) {
        const body = currentContent.slice(0, footerIdx).trimEnd();
        updatedContent = body + '\n' + opts.content + '\n' + footer.replace(/^\n/, '\n');
      } else {
        updatedContent = currentContent.trimEnd() + '\n' + opts.content + '\n';
      }
    }
    invariant(stripAnnotations(updatedContent).includes(stripAnnotations(opts.content)), `entry add to ${opts.filename} carries the new entry`);
    invariant(lock.held(), `${opts.filename} lock was lost before the entry write`);
    writeFileSync(targetFile, updatedContent, 'utf-8');
    return { kind: 'written', created };
  }, opts.lock);
}

export interface EntryReplaceOptions {
  telosDir: string;
  filename: string;
  oldText: string;
  newText: string;
  /** Search only inside this section. */
  section?: string;
  /** Backup stamp. */
  timestamp: string;
  lock?: TelosLockOptions;
  onBackup?: (backupFilename: string) => void;
}

/**
 * Replace one existing line or phrase in a TELOS file (the `--replace` mode),
 * under the shared TELOS lock, with the same backup as an entry add. Nothing
 * is written and no backup is taken unless exactly one match is found.
 * public issue #2855, @Patrickraveaux
 */
export function replaceEntry(opts: EntryReplaceOptions): ReplaceResult['kind'] | 'target-missing' | 'refused' {
  const targetFile = join(opts.telosDir, opts.filename);
  // Ids and links are the principal's statement; a scheduled job may not rewrite an annotation line through --replace.
  const touchesAnnotation = (s: string) => s.split('\n').some(isAnnotationLine);
  if (process.env.LIFEOS_NOTIFICATION_CHANNEL === 'headless' && (touchesAnnotation(opts.oldText) || touchesAnnotation(opts.newText))) return 'refused';
  if (!existsSync(targetFile)) return 'target-missing';
  return withTelosLock(targetFile, (lock) => {
    const currentContent = readFileSync(targetFile, 'utf-8');
    const r = replaceInText(currentContent, opts.oldText, opts.newText, opts.section);
    if (r.kind !== 'replaced') return r.kind;
    invariant(r.next.length === currentContent.length - opts.oldText.length + opts.newText.length, `replace in ${opts.filename} changes only the matched text`);
    const backupName = takeBackup(join(opts.telosDir, 'Backups'), targetFile, opts.filename.replace('.md', '-'), opts.timestamp);
    opts.onBackup?.(backupName);
    invariant(lock.held(), `${opts.filename} lock was lost before the replace write`);
    writeFileSync(targetFile, r.next, 'utf-8');
    return 'replaced';
  }, opts.lock);
}

// Step 3: Update updates.md with change log
function logChange(filename: string, changeDescription: string, backupFilename: string, section?: string, changeType = 'Content Addition') {
  try {
    const logTimestamp = getLocalDateForLog();
    const logEntry = `
## ${logTimestamp}

- **File Modified**: ${filename}${section ? ` (section: ${section})` : ''}
- **Change Type**: ${changeType}
- **Description**: ${changeDescription}
- **Backup Location**: \`Backups/${backupFilename}\`

`;

    const where = prependUpdateEntry(TELOS_DIR, logEntry);
    console.log(where === 'inserted' ? `✅ Change logged in updates.md` : `✅ Change logged in updates.md (appended)`);
  } catch (error) {
    console.error(`❌ Failed to update updates.md: ${error}`);
    process.exit(1);
  }

  console.log('\n🎯 TELOS update complete!');
  console.log(`   File: ${filename}`);
  console.log(`   Backup: Backups/${backupFilename}`);
  console.log(`   Change: ${changeDescription}`);
}

if (import.meta.main) main();
